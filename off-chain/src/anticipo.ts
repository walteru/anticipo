import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  guard,
  mConStr0,
  mConStr1,
  mint,
  type NetworkInput,
  output,
  type OutputPart,
  type PartEntry,
  type PayerSnapshot,
  type PlutusScript,
  pubKeyAddress,
  referenceInput,
  resolveScriptHash,
  serializeAddressObj,
  spend,
  TxBuilder,
  type TxWallet,
  type Utxo,
  type UTxO,
  validity,
} from "@meshsdk/core";
import {
  addressToData,
  claimParts,
  lockParts,
  nftNameFromRef,
  registerWithdrawalScript,
  type VestingDatum,
  vestingScript,
  vestingScriptAddress,
} from "@contracts-library/meshjs";

import {
  bundledBlueprint,
  findSettingsUtxo,
  findValidator,
  type ProtocolProvider,
  type SettingsRef,
} from "./contract.js";

// Anticipo: sell the right to collect a pre-funded, time-released payment.
//
// A flow is a contracts-library linear vesting UTxO, used unmodified, whose
// beneficiary is Anticipo's claim-right script. Whoever holds the flow's
// claim-right NFT collects. This module builds the transactions; the rules
// they must satisfy live on-chain (../../on-chain/lib/anticipo/rules.ak).
// Purchases also read the contracts-library Settings instance named in
// `AnticipoInput.settings`: while its `pause_protocol` is true the sale script
// refuses every purchase. Claims and cancellations never read it.
//
// Like ./contract.ts, this module has no Node-only dependencies.

const LANGUAGE_VERSION = "V3" as const;

// Every output must hold a minimum of ada that grows with its size. These
// deposits leave a margin over the minimum `just min-ada` measures.

/** Ada sent along with a claim-right NFT so its output can exist. */
export const RIGHT_OUTPUT_LOVELACE = 2_000_000n;

/** Ada that carries the right in a listing; `buy` returns it to the seller. */
export const LISTING_DEPOSIT_LOVELACE = 2_500_000n;

/**
 * Least ada a flow output holds. The library's default (1.5 ada) is below the
 * ledger's minimum for Anticipo's datum, which would block late partial claims.
 */
export const FLOW_MIN_LOVELACE = 2_000_000n;

/** Least a sale leaves the seller after the fee; enough for an output of its own. */
export const MIN_PROCEEDS_LOVELACE = 1_000_000n;

/**
 * How long a purchase stays valid: it needs an upper bound on-chain, and time
 * to be signed by hand and reach a block on a public network.
 */
export const PURCHASE_TTL_MS = 300_000;

export type AnticipoProvider = ProtocolProvider;

/** The deployment-wide terms baked into the sale script. */
export type AnticipoParams = {
  /** Payment key hash that receives the fee of every sale. */
  treasuryKeyHash: string;
  /** Flat fee per sale, in lovelace, taken out of the price. */
  feeLovelace: bigint;
  /** Least time (ms) a buyer keeps to claim before a flow's recovery time. */
  claimWindowMs: number;
};

export type AnticipoInput = {
  provider: AnticipoProvider;
  network: NetworkInput;
  /** 0 for test networks, 1 for mainnet. */
  networkId: 0 | 1;
  /** The wallet that pays, gets the change, and signs. */
  wallet: TxWallet;
  params: AnticipoParams;
  /** The Settings instance whose `pause_protocol` stops purchases. */
  settings: SettingsRef;
};

/** A flow as read from the chain. */
export type Flow = {
  utxo: UTxO;
  datum: VestingDatum;
  /** Hex name of the claim-right NFT this flow pays to. */
  rightName: string;
  /** Lovelace the flow still holds. */
  balance: bigint;
};

/** The terms a seller states when listing a right. Mirrors the on-chain `Listing`. */
export type Listing = {
  sellerAddress: string;
  rightName: string;
  price: bigint;
  minBalance: bigint;
  endTime: number;
  recoveryTime: number;
};

export type ListedRight = { utxo: UTxO; listing: Listing };

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  bytes?: string;
  int?: number | bigint;
  list?: PlutusJson[];
};

function field(json: PlutusJson, index: number): PlutusJson {
  const value = json.fields?.[index];
  if (value === undefined) throw new Error(`Datum has no field ${index}`);
  return value;
}

function lovelaceOf(utxo: UTxO): bigint {
  const ada = utxo.output.amount.find((a) => a.unit === "lovelace");
  return BigInt(ada?.quantity ?? "0");
}

function credentialFrom(json: PlutusJson): VestingDatum["beneficiary"] {
  const hash = field(json, 0).bytes ?? "";
  return Number(json.constructor) === 0 ? { kind: "key", hash } : { kind: "script", hash };
}

/** Decode a contracts-library `VestingDatum` from a UTxO's inline datum. */
export function decodeVestingDatum(plutusData: string): VestingDatum {
  const json = deserializeDatum<PlutusJson>(plutusData);
  return {
    beneficiary: credentialFrom(field(json, 0)),
    locker: credentialFrom(field(json, 1)),
    vesting: (field(json, 2).list ?? []).map((asset) => ({
      policyId: field(asset, 0).bytes ?? "",
      assetName: field(asset, 1).bytes ?? "",
      total: BigInt(field(asset, 2).int ?? 0),
    })),
    startTime: Number(field(json, 3).int),
    endTime: Number(field(json, 4).int),
    recoveryTime: Number(field(json, 5).int),
  };
}

function listingToData(listing: Listing): Data {
  return mConStr0([
    addressToData(listing.sellerAddress),
    listing.rightName,
    listing.price,
    listing.minBalance,
    listing.endTime,
    listing.recoveryTime,
  ]);
}

export class Anticipo {
  private readonly provider: AnticipoProvider;
  private readonly wallet: TxWallet;
  private readonly networkId: 0 | 1;
  private readonly params: AnticipoParams;
  private readonly settings: SettingsRef;
  private readonly builder: TxBuilder;

  /** The claim-right script: NFT policy and vesting beneficiary at once. */
  readonly rightScript: PlutusScript;
  /** Policy id of every claim right; also the beneficiary hash of every flow. */
  readonly rightPolicy: string;
  readonly saleScript: PlutusScript;
  readonly saleAddress: string;
  /** Address of the contracts-library vesting script, where flows live. */
  readonly vestingAddress: string;
  /**
   * Where fees go: the plain key address of the treasury key, without a stake
   * part. It is the address the sale script expects.
   */
  readonly treasuryAddress: string;

  constructor(input: AnticipoInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.networkId = input.networkId;
    this.params = input.params;
    this.settings = input.settings;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });

    const blueprint = bundledBlueprint;
    if (blueprint === null) {
      throw new Error("No blueprint was bundled into this build. Run `just build` first.");
    }
    const vesting = vestingScript();
    const vestingHash = resolveScriptHash(vesting.code, vesting.version);
    this.vestingAddress = vestingScriptAddress(input.networkId);

    this.rightScript = {
      code: applyParamsToScript(findValidator(blueprint, "claim_right.mint"), [vestingHash]),
      version: LANGUAGE_VERSION,
    };
    this.rightPolicy = resolveScriptHash(this.rightScript.code, LANGUAGE_VERSION);

    this.saleScript = {
      code: applyParamsToScript(findValidator(blueprint, "sale.spend"), [
        this.rightPolicy,
        vestingHash,
        input.params.treasuryKeyHash,
        input.params.feeLovelace,
        input.params.claimWindowMs,
        input.settings.policyId,
        input.settings.tokenName,
      ]),
      version: LANGUAGE_VERSION,
    };
    this.saleAddress = this.builder.scriptAddress(this.saleScript);
    this.treasuryAddress = serializeAddressObj(
      pubKeyAddress(input.params.treasuryKeyHash),
      input.networkId,
    );
  }

  /** The full asset unit of a claim right. */
  rightUnit(rightName: string): string {
    return this.rightPolicy + rightName;
  }

  rightPart(address: string, rightName: string): OutputPart {
    return output({
      address,
      value: { lovelace: RIGHT_OUTPUT_LOVELACE, [this.rightUnit(rightName)]: 1n },
      label: "right",
    });
  }

  flowParts(datum: VestingDatum): PartEntry[] {
    return lockParts({
      datum,
      networkId: this.networkId,
      minUtxoLovelace: FLOW_MIN_LOVELACE,
    });
  }

  listingPart(listing: Listing): OutputPart {
    return output({
      address: this.saleAddress,
      value: {
        lovelace: LISTING_DEPOSIT_LOVELACE,
        [this.rightUnit(listing.rightName)]: 1n,
      },
      datum: { type: "inline", data: listingToData(listing) },
      label: "listing",
    });
  }

  /**
   * Register the claim-right script's stake credential. Needed once per
   * network before the first claim: withdraw-0 only runs for a registered
   * credential. The deposit is not refundable (the script refuses to
   * deregister, so nobody can break claims by deregistering it).
   */
  register = async (): Promise<BuiltTx> =>
    this.builder.build([registerWithdrawalScript(this.rightScript)], { payer: this.wallet });

  /**
   * Create a flow: lock `lovelace` in the vesting script, released linearly
   * between `startTime` and `endTime`, and mint its claim right to
   * `holderAddress`. After `recoveryTime` the payer may take back whatever was
   * not claimed. Times are POSIX ms.
   */
  createFlow = async (terms: {
    holderAddress: string;
    lovelace: bigint;
    startTime: number;
    endTime: number;
    recoveryTime: number;
  }): Promise<{ built: BuiltTx; rightName: string }> => {
    if (terms.lovelace < FLOW_MIN_LOVELACE) {
      throw new Error(`A flow must lock at least ${FLOW_MIN_LOVELACE} lovelace.`);
    }
    const { utxos, changeAddress } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    // Naming the right after a spent output makes it unique.
    const rightName = nftNameFromRef({ txHash: seed.txHash, outputIndex: seed.outputIndex });

    const datum: VestingDatum = {
      beneficiary: { kind: "script", hash: this.rightPolicy },
      locker: { kind: "key", hash: deserializeAddress(changeAddress).pubKeyHash },
      // The zero-total entry names the right without locking anything: the
      // library's datum has no free field to hold it.
      vesting: [
        { policyId: "", assetName: "", total: terms.lovelace },
        { policyId: this.rightPolicy, assetName: rightName, total: 0n },
      ],
      startTime: terms.startTime,
      endTime: terms.endTime,
      recoveryTime: terms.recoveryTime,
    };

    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: this.rightScript,
          redeemer: { data: mConStr0([mConStr0([seed.txHash, seed.outputIndex])]) },
          assets: { [rightName]: 1n },
        }),
        this.flowParts(datum),
        this.rightPart(terms.holderAddress, rightName),
      ],
      { payer: this.wallet },
    );
    return { built, rightName };
  };

  /** Every live flow that pays to `rightName`. Normally there is exactly one. */
  findFlows = async (rightName: string): Promise<Flow[]> =>
    (await this.fetchFlows()).filter((flow) => flow.rightName === rightName);

  /** Every live flow. */
  fetchFlows = async (): Promise<Flow[]> => {
    const utxos = await this.provider.fetchAddressUTxOs(this.vestingAddress);
    const flows: Flow[] = [];
    for (const utxo of utxos) {
      if (utxo.output.plutusData === undefined) continue;
      let datum: VestingDatum;
      try {
        datum = decodeVestingDatum(utxo.output.plutusData);
      } catch {
        continue; // someone else's UTxO with another datum shape
      }
      const tag = datum.vesting[1];
      if (
        datum.beneficiary.kind === "script" &&
        datum.beneficiary.hash === this.rightPolicy &&
        datum.vesting.length === 2 &&
        tag?.policyId === this.rightPolicy &&
        // The rest of the shape the on-chain rules demand; anyone can leave a
        // malformed look-alike at the vesting address.
        tag.total === 0n &&
        datum.vesting[0]?.policyId === "" &&
        datum.vesting[0].assetName === "" &&
        datum.startTime < datum.endTime &&
        datum.endTime < datum.recoveryTime
      ) {
        flows.push({ utxo, datum, rightName: tag.assetName, balance: lovelaceOf(utxo) });
      }
    }
    return flows;
  };

  /** The wallet's UTxO holding `rightName`, which a claim must spend. */
  private findRightInWallet = async (rightName: string): Promise<Utxo> => {
    const { utxos } = await this.builder.readPayer(this.wallet);
    const unit = this.rightUnit(rightName);
    const holding = utxos.find((u) => (u.value[unit] ?? 0n) > 0n);
    if (holding === undefined) {
      throw new Error("This wallet does not hold the claim right of that flow.");
    }
    return holding;
  };

  /**
   * The parts of a claim from `flow` at `validFrom` (POSIX ms, the on-chain
   * "now"), authorized by the claim right held in `rightUtxo`.
   */
  claimPartsFor(flow: Flow, rightUtxo: Utxo, validFrom: number): PartEntry[] {
    return [
      claimParts({
        vestingUtxo: flow.utxo,
        datum: flow.datum,
        validFrom,
        minUtxoLovelace: FLOW_MIN_LOVELACE,
        authorizer: { scriptCbor: this.rightScript.code },
      }),
      // The authorizer wants the right in a spent input; it returns as change.
      spend.pubKey({ utxo: rightUtxo, label: "right" }),
    ];
  }

  /** Collect what `flow` has released by `validFrom`. Needs its claim right. */
  claim = async (flow: Flow, validFrom: number): Promise<BuiltTx> => {
    const rightUtxo = await this.findRightInWallet(flow.rightName);
    return this.builder.build(this.claimPartsFor(flow, rightUtxo, validFrom), {
      payer: this.wallet,
    });
  };

  /**
   * List the claim right of `flow` for `price` lovelace. The listing states
   * the flow's current balance and dates; a purchase checks them on-chain.
   */
  list = async (flow: Flow, price: bigint): Promise<BuiltTx> => {
    const minPrice = this.params.feeLovelace + MIN_PROCEEDS_LOVELACE;
    if (price < minPrice) {
      throw new Error(`The price must be at least ${minPrice} lovelace.`);
    }
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const listing: Listing = {
      sellerAddress: changeAddress,
      rightName: flow.rightName,
      price,
      minBalance: flow.balance,
      endTime: flow.datum.endTime,
      recoveryTime: flow.datum.recoveryTime,
    };
    return this.builder.build([this.listingPart(listing)], { payer: this.wallet });
  };

  /** The listing UTxO of `rightName`, if it is for sale. */
  findListing = async (rightName: string): Promise<ListedRight | undefined> =>
    (await this.fetchListings()).find(({ listing }) => listing.rightName === rightName);

  /**
   * Every well-formed listing. Being listed promises nothing: see
   * `checkListing` in ./market.ts for whether a purchase would succeed.
   */
  fetchListings = async (): Promise<ListedRight[]> => {
    const utxos = await this.provider.fetchAddressUTxOs(this.saleAddress);
    return utxos.flatMap((utxo) => {
      if (utxo.output.plutusData === undefined) return [];
      try {
        const listing = this.decodeListing(utxo.output.plutusData);
        const unit = this.rightUnit(listing.rightName);
        const holdsRight = utxo.output.amount.some((a) => a.unit === unit && a.quantity === "1");
        return holdsRight ? [{ utxo, listing }] : [];
      } catch {
        return []; // anyone can leave a malformed UTxO at the sale address
      }
    });
  };

  private decodeListing(plutusData: string): Listing {
    const json = deserializeDatum<PlutusJson>(plutusData);
    return {
      sellerAddress: this.addressFromData(field(json, 0)),
      rightName: field(json, 1).bytes ?? "",
      price: BigInt(field(json, 2).int ?? 0),
      minBalance: BigInt(field(json, 3).int ?? 0),
      endTime: Number(field(json, 4).int),
      recoveryTime: Number(field(json, 5).int),
    };
  }

  /**
   * The parts of a purchase of `listed`, backed by `backing`, valid until
   * `validUntil` (POSIX ms). `backing` and `settingsUtxo` are read as
   * reference inputs: the sale script checks the flow against the listing and
   * refuses the purchase while Settings is paused. Neither is spent. The right
   * goes to `buyerAddress`, whose key must sign: the sale script only accepts
   * a delivery to a signer.
   */
  buyPartsFor(
    listed: ListedRight,
    backing: UTxO,
    settingsUtxo: UTxO,
    validUntil: number,
    buyerAddress: string,
  ): PartEntry[] {
    const { listing, utxo } = listed;
    return [
      spend.plutus({
        utxo,
        script: this.saleScript,
        redeemer: { data: mConStr0([]) },
        label: "listing",
      }),
      referenceInput({ utxo: backing, label: "backing" }),
      referenceInput({ utxo: settingsUtxo, label: "settings" }),
      output({
        address: listing.sellerAddress,
        value: { lovelace: listing.price - this.params.feeLovelace + lovelaceOf(utxo) },
        label: "seller",
      }),
      output({
        address: this.treasuryAddress,
        value: { lovelace: this.params.feeLovelace },
        label: "treasury",
      }),
      this.rightPart(buyerAddress, listing.rightName),
      guard.pubKey({ address: buyerAddress }),
      validity({ until: validUntil }),
    ];
  }

  /** The UTxO of the Settings instance purchases read. Throws if it is not on chain. */
  findSettings = async (): Promise<UTxO> => {
    const utxo = await findSettingsUtxo(this.provider, this.settings);
    if (utxo === undefined) {
      throw new Error("The Settings instance is not on chain; launch it before selling.");
    }
    return utxo;
  };

  /**
   * Until when a purchase made `now` can be valid: `PURCHASE_TTL_MS`, or less
   * if the sale script's own limit, the claim window before the flow's
   * recovery time, comes first. Throws once that limit has passed.
   */
  purchaseDeadline(listing: Listing, now: number): number {
    // The limit itself is excluded, and validity is counted in whole seconds.
    const last = listing.recoveryTime - this.params.claimWindowMs - 1000;
    if (last <= now) throw new Error("It is too late to buy this right.");
    return Math.min(now + PURCHASE_TTL_MS, last);
  }

  /** Buy a listed right. The wallet pays the price and receives the right. */
  buy = async (listed: ListedRight, backing: UTxO, now: number): Promise<BuiltTx> => {
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    return this.builder.build(
      this.buyPartsFor(
        listed,
        backing,
        await this.findSettings(),
        this.purchaseDeadline(listed.listing, now),
        changeAddress,
      ),
      { payer: this.wallet },
    );
  };

  /** Withdraw a listing. Only the seller's signature allows it. */
  cancelListing = async (listed: ListedRight): Promise<BuiltTx> =>
    this.builder.build(this.cancelPartsFor(listed), { payer: this.wallet });

  /** The parts that withdraw `listed`: the spend, then the seller's required signature. */
  cancelPartsFor(listed: ListedRight): PartEntry[] {
    return [
      spend.plutus({
        utxo: listed.utxo,
        script: this.saleScript,
        redeemer: { data: mConStr1([]) },
        label: "listing",
      }),
      guard.pubKey({ address: listed.listing.sellerAddress }),
    ];
  }

  /** The wallet's change address and spendable UTxOs, as the builder sees them. */
  readWallet = async (): Promise<PayerSnapshot> => this.builder.readPayer(this.wallet);

  /** Build arbitrary parts with this instance's builder and wallet. */
  buildParts = async (parts: PartEntry[]): Promise<BuiltTx> =>
    this.builder.build(parts, { payer: this.wallet });

  /**
   * Rebuild a key address from its on-chain `Address` data. The sale script
   * compares whole addresses, so the stake part must survive the round trip.
   */
  private addressFromData(json: PlutusJson): string {
    if (Number(field(json, 0).constructor) !== 0) {
      throw new Error("The seller is not a key address");
    }
    const paymentKeyHash = field(field(json, 0), 0).bytes ?? "";
    const stake = field(json, 1);
    if (Number(stake.constructor) !== 0) {
      return serializeAddressObj(pubKeyAddress(paymentKeyHash), this.networkId);
    }
    // Some(Inline(credential)) is Constr0 [Constr0 [credential]].
    const credential = field(field(stake, 0), 0);
    return serializeAddressObj(
      pubKeyAddress(
        paymentKeyHash,
        field(credential, 0).bytes ?? "",
        Number(credential.constructor) === 1,
      ),
      this.networkId,
    );
  }
}
