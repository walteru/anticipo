import {
  minCoin,
  type OutputPart,
  type PartEntry,
  pubKeyAddress,
  serializeAddressObj,
  toUtxo,
  type UTxO,
} from "@meshsdk/core";
import type { VestingDatum } from "@contracts-library/meshjs";

import { Anticipo, type AnticipoParams, FLOW_MIN_LOVELACE, type Listing, MIN_PROCEEDS_LOVELACE } from "./anticipo.js";
import { settingsRefFor } from "./settings.js";

// Measures the least ada the ledger accepts in each output Anticipo creates,
// against what Anticipo puts there. The outputs come from the same code that
// builds the real transactions.

/** One output: the ledger's minimum and what Anticipo sends, in lovelace. */
export type OutputMinimum = { output: string; minimum: bigint; amount: bigint };

const HASH = "ab".repeat(28);
const RIGHT_NAME = "cd".repeat(32);
/** A million ada: larger amounts take more bytes, hence more minimum ada. */
const LARGE_AMOUNT = 1_000_000_000_000n;
const START = 1_797_000_000_000;
/** With `LARGE_AMOUNT`, one ms before the end leaves 1 ada to release. */
const LARGE_DURATION = 1_000_000;

/** The outputs among `parts`, which nest and may hold falsy entries. */
export function outputsOf(parts: PartEntry[]): OutputPart[] {
  return (parts as unknown[]).flat(5).filter(
    (part): part is OutputPart =>
      typeof part === "object" && part !== null && "kind" in part && part.kind === "output",
  );
}

/** Measure every output at the network's `coinsPerUtxoSize`. Needs a bundled blueprint. */
export function measureOutputs(coinsPerUtxoSize: number, feeLovelace: bigint): OutputMinimum[] {
  const params: AnticipoParams = { treasuryKeyHash: HASH, feeLovelace, claimWindowMs: 0 };
  const anticipo = new Anticipo({
    // Building parts touches neither the chain nor the wallet.
    provider: undefined as never,
    wallet: undefined as never,
    network: "preprod",
    networkId: 0,
    params,
    settings: settingsRefFor(
      { seedUtxo: { txHash: "00".repeat(32), outputIndex: 0 }, authKeyHash: HASH, applyDelay: 0 },
      0,
    ),
  });

  // With a stake part: the longest address a key wallet has.
  const address = serializeAddressObj(pubKeyAddress(HASH, HASH), 0);
  const datum = (total: bigint): VestingDatum => ({
    beneficiary: { kind: "script", hash: anticipo.rightPolicy },
    locker: { kind: "key", hash: HASH },
    vesting: [
      { policyId: "", assetName: "", total },
      { policyId: anticipo.rightPolicy, assetName: RIGHT_NAME, total: 0n },
    ],
    startTime: START,
    endTime: START + LARGE_DURATION,
    recoveryTime: START + 2 * LARGE_DURATION,
  });
  const listing = (price: bigint): Listing => ({
    sellerAddress: address,
    rightName: RIGHT_NAME,
    price,
    minBalance: LARGE_AMOUNT,
    endTime: START + 1,
    recoveryTime: START + 2,
  });

  const measure = (name: string, part: OutputPart): OutputMinimum => ({
    output: name,
    minimum: minCoin(part, { coinsPerUtxoSize }),
    amount: BigInt(part.output.amount.coin ?? 0),
  });

  const listingOutput = anticipo.listingPart(listing(LARGE_AMOUNT));
  const listingUtxo: UTxO = {
    input: { txHash: "00".repeat(32), outputIndex: 0 },
    output: {
      address: anticipo.saleAddress,
      amount: [
        { unit: "lovelace", quantity: String(listingOutput.output.amount.coin) },
        { unit: anticipo.rightUnit(RIGHT_NAME), quantity: "1" },
      ],
    },
  };
  const purchase = outputsOf(
    anticipo.buyPartsFor(
      { utxo: listingUtxo, listing: listing(feeLovelace + MIN_PROCEEDS_LOVELACE) },
      listingUtxo,
      listingUtxo,
      START,
      address,
    ),
  );
  const bought = (label: string): OutputPart => {
    const part = purchase.find((p) => p.label === label);
    if (part === undefined) throw new Error(`The purchase has no "${label}" output`);
    return part;
  };

  const largeFlow: UTxO = {
    input: { txHash: "00".repeat(32), outputIndex: 1 },
    output: {
      address: anticipo.vestingAddress,
      amount: [{ unit: "lovelace", quantity: String(LARGE_AMOUNT) }],
    },
  };
  const [remainder] = outputsOf(
    anticipo.claimPartsFor(
      { utxo: largeFlow, datum: datum(LARGE_AMOUNT), rightName: RIGHT_NAME, balance: LARGE_AMOUNT },
      toUtxo({
        input: { txHash: "00".repeat(32), outputIndex: 2 },
        output: { address, amount: [{ unit: "lovelace", quantity: "2000000" }] },
      }),
      START + LARGE_DURATION - 1,
    ),
  );

  return [
    measure("flow (smallest)", outputsOf(anticipo.flowParts(datum(FLOW_MIN_LOVELACE)))[0]!),
    measure("flow after a claim (1M ada flow)", remainder!),
    measure("listing", listingOutput),
    measure("claim right", bought("right")),
    measure("seller (lowest price)", bought("seller")),
    measure("treasury fee", bought("treasury")),
  ];
}
