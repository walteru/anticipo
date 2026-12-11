import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  deserializeAddress,
  MeshWallet,
  type NetworkInput,
  output,
  type UTxO,
  validity,
  YaciProvider,
} from "@meshsdk/core";
import {
  claimParts,
  lockParts,
  type VestingDatum,
  vestingDatumToData,
} from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  Anticipo,
  type AnticipoParams,
  type Flow,
  FLOW_MIN_LOVELACE,
} from "./anticipo.js";
import { hasBundledBlueprint } from "./contract.js";
import { measureOutputs } from "./min-ada.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";

// End-to-end test of Anticipo against a real local devnet (Yaci DevKit): an
// issuer funds a flow for Beto, Beto collects part of it and sells the claim
// right to Carla, and Carla collects the rest. Along the way it tries the
// attacks the design has to stop. An operator pauses purchases through the
// contracts-library Settings instance the sale script reads: the purchase is
// refused while paused and the same one goes through once unpaused; paused
// again, the holder can still collect and withdraw a listing. It runs only when
// a devnet is up (INDEXER_URL) and the blueprint is bundled.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// Under CARDANO_INIT_REQUIRE_DEVNET a live devnet must not end in a silent
// skip: a missing blueprint fails instead.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";
if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Anticipo on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

const ADA = 1_000_000n;
const FLOW_TOTAL = 100n * ADA;
const PRICE = 48n * ADA;
const FEE = 1_500_000n;
const FLOW_DURATION_MS = 180_000;
const RECOVERY_DELAY_MS = 600_000;
const CLAIM_WINDOW_MS = 120_000;
/** Validity of a Settings proposal: Yaci makes a block every second. */
const PROPOSE_TTL_MS = 20_000;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 60): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(1000);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

type Party = { wallet: MeshWallet; address: string; anticipo: Anticipo };

(canRun ? describe : describe.skip)("Anticipo on a Yaci devnet", () => {
  it("sells a claim right and stops the attacks on it", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    const newWallet = async (): Promise<{ wallet: MeshWallet; address: string }> => {
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const wallet = new MeshWallet({
        networkId: 0,
        fetcher: provider,
        submitter: provider,
        key: { type: "mnemonic", words },
      });
      await wallet.init();
      return { wallet, address: await wallet.getChangeAddress() };
    };

    const fund = async (address: string): Promise<void> => {
      await provider.addressTopup(address, "10"); // usable as collateral
      await provider.addressTopup(address, "1000");
      await provider.addressTopup(address, "1000");
      await poll(
        () => provider.fetchAddressUTxOs(address),
        (utxos) => utxos.length >= 3,
      );
    };

    const balanceOf = async (address: string): Promise<bigint> =>
      (await provider.fetchAddressUTxOs(address)).reduce(
        (sum, u) =>
          sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
        0n,
      );

    const holds = async (address: string, unit: string): Promise<boolean> =>
      (await provider.fetchAddressUTxOs(address, unit)).length > 0;

    /** Sign with the party's wallet, submit, and wait until it is on chain. */
    const send = async (party: Party, built: BuiltTx): Promise<string> => {
      await built.sign();
      await built.submit();
      await waitForTx(provider, built.txHash, party.address);
      return built.txHash;
    };

    /**
     * A transaction that must not make it to the chain, and why: refused by
     * one of our scripts when the builder evaluates it, or by the ledger on
     * submission. Checking the reason keeps an unrelated build error from
     * passing as a stopped attack.
     */
    const REFUSED_BY = {
      claimRight: /withdrawal: script evaluation failed/,
      sale: /spend "listing": script evaluation failed/,
      ledger: /the ledger refused the transaction/,
    } as const;
    const expectRejected = async (
      by: keyof typeof REFUSED_BY,
      attempt: () => Promise<BuiltTx>,
    ): Promise<void> => {
      await expect(
        (async () => {
          const built = await attempt();
          await built.sign();
          await built.submit();
        })(),
      ).rejects.toThrow(REFUSED_BY[by]);
    };

    const treasury = await newWallet();
    const params: AnticipoParams = {
      treasuryKeyHash: deserializeAddress(treasury.address).pubKeyHash,
      feeLovelace: FEE,
      claimWindowMs: CLAIM_WINDOW_MS,
    };

    const network: NetworkInput = await resolveNetwork(
      { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: [] },
      provider,
    );

    // --- Every output Anticipo creates holds the ada this ledger asks for ---
    const { coinsPerUtxoSize } = await provider.fetchProtocolParameters();
    for (const { output: name, minimum, amount } of measureOutputs(coinsPerUtxoSize, FEE)) {
      console.log(`min-ada on Yaci (${coinsPerUtxoSize}/byte): ${name} ${minimum} <= ${amount}`);
      expect(amount, name).toBeGreaterThanOrEqual(minimum);
    }

    // --- The operator launches Settings, with purchases open ----------------
    const operator = await newWallet();
    await fund(operator.address);
    const launch = await launchSettings({ provider, wallet: operator.wallet, network, applyDelay: 0 });
    await launch.built.sign();
    await launch.built.submit();
    await waitForTx(provider, launch.built.txHash, operator.address);
    const settings = new ProtocolSettings({
      provider,
      wallet: operator.wallet,
      network,
      deployment: launch.deployment,
    });
    expect(await settings.read()).toEqual({ paused: false, pending: null });

    /** Propose `paused`, wait out the proposal, apply it, and check it is current. */
    const setPaused = async (paused: boolean): Promise<void> => {
      const proposal = await settings.proposePaused(paused, undefined, PROPOSE_TTL_MS);
      await proposal.built.sign();
      await proposal.built.submit();
      await waitForTx(provider, proposal.built.txHash, operator.address);
      // Proposed is not applied: purchases keep following the current value.
      expect((await settings.read()).paused).toBe(!paused);
      await waitUntil(provider, proposal.applyAfter);
      const applied = await settings.apply();
      await applied.sign();
      await applied.submit();
      await waitForTx(provider, applied.txHash, operator.address);
      expect(await settings.read()).toEqual({ paused, pending: null });
    };

    const newParty = async (): Promise<Party> => {
      const { wallet, address } = await newWallet();
      await fund(address);
      const anticipo = new Anticipo({
        provider,
        network,
        networkId: 0,
        wallet,
        params,
        settings: settings.ref,
      });
      return { wallet, address, anticipo };
    };

    const issuer = await newParty();
    const beto = await newParty();
    const carla = await newParty();

    const theFlow = async (party: Party, rightName: string, utxoTxHash?: string): Promise<Flow> => {
      const flows = await party.anticipo.findFlows(rightName);
      const flow =
        utxoTxHash === undefined ? flows[0] : flows.find((f) => f.utxo.input.txHash === utxoTxHash);
      expect(flow, "the flow should be on chain").toBeDefined();
      return flow!;
    };

    // --- Register the claim-right credential (once per network) -------------
    // The credential depends only on the vesting script, so a devnet reused
    // across runs already has it and refuses a second registration. A missing
    // registration would make the first claim below fail.
    try {
      await send(issuer, await issuer.anticipo.register());
    } catch {
      // already registered by an earlier run
    }

    // --- Create: 100 ada for Beto, released over FLOW_DURATION_MS ----------
    const startTime = await chainTime(provider);
    const endTime = startTime + FLOW_DURATION_MS;
    const recoveryTime = endTime + RECOVERY_DELAY_MS;
    const creation = await issuer.anticipo.createFlow({
      holderAddress: beto.address,
      lovelace: FLOW_TOTAL,
      startTime,
      endTime,
      recoveryTime,
    });
    const createTx = await send(issuer, creation.built);
    const { rightName } = creation;
    const rightUnit = issuer.anticipo.rightUnit(rightName);
    await poll(() => holds(beto.address, rightUnit), (held) => held);

    const created = await theFlow(beto, rightName, createTx);
    expect(created.balance).toBe(FLOW_TOTAL);

    // --- Attack: claim without the right -----------------------------------
    await waitUntil(provider, startTime + 30_000);
    const carlaPlainUtxo = (await carla.anticipo.readWallet()).utxos[0]!;
    await expectRejected("claimRight", async () =>
      carla.anticipo.buildParts(
        carla.anticipo.claimPartsFor(created, carlaPlainUtxo, await chainTime(provider)),
      ),
    );

    // --- Beto collects what was released so far ----------------------------
    const partialClaimTx = await send(
      beto,
      await beto.anticipo.claim(created, await chainTime(provider)),
    );
    const afterPartial = await theFlow(beto, rightName, partialClaimTx);
    expect(afterPartial.balance).toBeLessThan(FLOW_TOTAL);
    expect(afterPartial.balance).toBeGreaterThan(0n);

    // --- List, then withdraw the listing: only the seller can --------------
    await send(beto, await beto.anticipo.list(afterPartial, PRICE));
    const firstListing = (await poll(
      () => beto.anticipo.findListing(rightName),
      (l) => l !== undefined,
    ))!;
    // Without the seller's signature the script refuses. (With the required
    // signer declared, the ledger would refuse first for the missing witness.)
    await expectRejected("sale", async () =>
      carla.anticipo.buildParts(carla.anticipo.cancelPartsFor(firstListing).slice(0, 1)),
    );
    await send(beto, await beto.anticipo.cancelListing(firstListing));
    await poll(() => holds(beto.address, rightUnit), (held) => held);

    // --- List for sale ------------------------------------------------------
    await send(beto, await beto.anticipo.list(afterPartial, PRICE));
    const listed = (await poll(
      () => carla.anticipo.findListing(rightName),
      (l) => l !== undefined,
    ))!;
    expect(listed.listing.minBalance).toBe(afterPartial.balance);
    expect(listed.listing.sellerAddress).toBe(beto.address);

    // --- Attack: the seller claims while the right is listed ---------------
    const betoPlainUtxo = (await beto.anticipo.readWallet()).utxos[0]!;
    await expectRejected("claimRight", async () =>
      beto.anticipo.buildParts(
        beto.anticipo.claimPartsFor(afterPartial, betoPlainUtxo, await chainTime(provider)),
      ),
    );

    // --- Attack: a look-alike flow that pays the seller, not the right -----
    const cloneDatum: VestingDatum = {
      ...afterPartial.datum,
      beneficiary: { kind: "key", hash: deserializeAddress(beto.address).pubKeyHash },
      locker: { kind: "key", hash: deserializeAddress(beto.address).pubKeyHash },
    };
    const cloneTx = await send(
      beto,
      // Built by hand: the library's `lockParts` refuses an output that holds
      // less than the datum total, and an attacker would not use it anyway.
      await beto.anticipo.buildParts([
        output({
          address: beto.anticipo.vestingAddress,
          value: { lovelace: afterPartial.balance },
          datum: { type: "inline", data: vestingDatumToData(cloneDatum) },
        }),
      ]),
    );
    const clone: UTxO = (await provider.fetchUTxOs(cloneTx)).find(
      (u) => u.output.address === beto.anticipo.vestingAddress,
    )!;
    expect(clone, "the look-alike flow should be on chain").toBeDefined();
    await expectRejected("sale", async () =>
      carla.anticipo.buy(listed, clone, await chainTime(provider)),
    );

    // --- Attack: buy against a balance that was already collected ----------
    await expectRejected("ledger", async () =>
      carla.anticipo.buy(listed, created.utxo, await chainTime(provider)),
    );

    // --- Attack: buy and claim in one transaction ---------------------------
    // A second genuine flow paying the same right, so the purchase can
    // reference one flow while spending the other.
    const topUpDatum: VestingDatum = {
      ...afterPartial.datum,
      vesting: [
        { policyId: "", assetName: "", total: 5n * ADA },
        afterPartial.datum.vesting[1]!,
      ],
    };
    const topUpTx = await send(
      issuer,
      await issuer.anticipo.buildParts(lockParts({ datum: topUpDatum, networkId: 0 })),
    );
    const topUp = await theFlow(carla, rightName, topUpTx);
    // The claim-right script accepts this one (a single flow is spent and the
    // right is in a spent input, the listing), so only the sale script stands
    // in the way.
    await expectRejected("sale", async () => {
      const now = await chainTime(provider);
      const parts = [
        carla.anticipo.buyPartsFor(
          listed,
          afterPartial.utxo,
          await carla.anticipo.findSettings(),
          carla.anticipo.purchaseDeadline(listed.listing, now),
          carla.address,
        ),
        claimParts({
          vestingUtxo: topUp.utxo,
          datum: topUp.datum,
          validFrom: now,
          authorizer: { scriptCbor: carla.anticipo.rightScript.code },
        }),
      ]
        .flat(3)
        // A transaction holds one validity interval: merge the two below.
        .filter((part) => !(typeof part === "object" && part !== null && "kind" in part && part.kind === "validity"));
      return carla.anticipo.buildParts([
        ...parts,
        validity({ from: now, until: carla.anticipo.purchaseDeadline(listed.listing, now) }),
      ]);
    });

    // --- Attack: a purchase that hands the right to someone who did not sign
    // The seller is paid in full, but the right goes back to Beto. The last
    // two parts are the buyer's required signature and the validity interval;
    // dropping the signature leaves Beto's delivery unsigned.
    await expectRejected("sale", async () => {
      const parts = carla.anticipo.buyPartsFor(
        listed,
        afterPartial.utxo,
        await carla.anticipo.findSettings(),
        carla.anticipo.purchaseDeadline(listed.listing, await chainTime(provider)),
        beto.address,
      );
      return carla.anticipo.buildParts(parts.filter((_, i) => i !== parts.length - 2));
    });

    // --- The operator pauses purchases --------------------------------------
    await setPaused(true);

    // --- Attack: buy while paused ------------------------------------------
    // The same purchase goes through once unpaused, so the pause is what
    // refuses it here.
    await expectRejected("sale", async () =>
      carla.anticipo.buy(listed, afterPartial.utxo, await chainTime(provider)),
    );
    expect(await carla.anticipo.findListing(rightName)).toBeDefined();

    // --- The operator unpauses, and Carla buys that listing ----------------
    await setPaused(false);
    const betoBefore = await balanceOf(beto.address);
    const listingDeposit = BigInt(
      listed.utxo.output.amount.find((a) => a.unit === "lovelace")!.quantity,
    );
    await send(
      carla,
      await carla.anticipo.buy(listed, afterPartial.utxo, await chainTime(provider)),
    );
    await poll(() => holds(carla.address, rightUnit), (held) => held);
    expect(await holds(beto.address, rightUnit)).toBe(false);
    expect(await poll(() => balanceOf(beto.address), (b) => b > betoBefore)).toBe(
      betoBefore + PRICE - FEE + listingDeposit,
    );
    expect(
      await poll(() => balanceOf(carla.anticipo.treasuryAddress), (b) => b > 0n),
    ).toBe(FEE);

    // The backing was only read: it is still there, untouched.
    expect((await theFlow(carla, rightName, partialClaimTx)).balance).toBe(afterPartial.balance);

    // --- Attack: buy the same listing again --------------------------------
    await expectRejected("ledger", async () =>
      beto.anticipo.buy(listed, afterPartial.utxo, await chainTime(provider)),
    );

    // --- Beto lost the right: he can no longer collect ---------------------
    const betoUtxo = (await beto.anticipo.readWallet()).utxos[0]!;
    await expectRejected("claimRight", async () =>
      beto.anticipo.buildParts(
        beto.anticipo.claimPartsFor(afterPartial, betoUtxo, await chainTime(provider)),
      ),
    );

    // --- Paused again, the holder can still collect and withdraw a listing -
    await setPaused(true);
    const pausedClaimTx = await send(
      carla,
      await carla.anticipo.claim(afterPartial, await chainTime(provider)),
    );
    const afterPausedClaim = await theFlow(carla, rightName, pausedClaimTx);
    expect(afterPausedClaim.balance).toBeLessThan(afterPartial.balance);
    await send(carla, await carla.anticipo.list(afterPausedClaim, PRICE));
    const carlaListing = (await poll(
      () => carla.anticipo.findListing(rightName),
      (l) => l !== undefined,
    ))!;
    await send(carla, await carla.anticipo.cancelListing(carlaListing));
    await poll(() => holds(carla.address, rightUnit), (held) => held);

    // --- Carla collects the rest once the flow has fully released ----------
    // Settings is still paused: collecting never reads it.
    await waitUntil(provider, endTime);
    const carlaBefore = await balanceOf(carla.address);
    await send(carla, await carla.anticipo.claim(afterPausedClaim, await chainTime(provider)));
    const remaining = await carla.anticipo.findFlows(rightName);
    expect(remaining.some((f) => f.utxo.input.txHash === pausedClaimTx)).toBe(false);
    expect(await balanceOf(carla.address)).toBeGreaterThan(
      carlaBefore + afterPausedClaim.balance - ADA,
    );

    // --- A claim that leaves less than the ledger's minimum to release -----
    // 75 % of 4 ada is out, so the schedule only holds 1 ada: the claim has to
    // leave more than that for the flow's output to exist.
    const now = await chainTime(provider);
    const small = await issuer.anticipo.createFlow({
      holderAddress: carla.address,
      lovelace: 4n * ADA,
      startTime: now - 900_000,
      endTime: now + 300_000,
      recoveryTime: now + 900_000,
    });
    const smallTx = await send(issuer, small.built);
    await poll(() => holds(carla.address, carla.anticipo.rightUnit(small.rightName)), (held) => held);
    const smallFlow = await theFlow(carla, small.rightName, smallTx);
    const smallClaimTx = await send(
      carla,
      await carla.anticipo.claim(smallFlow, await chainTime(provider)),
    );
    expect((await theFlow(carla, small.rightName, smallClaimTx)).balance).toBe(FLOW_MIN_LOVELACE);
  }, 900_000);
});
