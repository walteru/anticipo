import { minCoin, pubKeyAddress, serializeAddressObj, toUtxo, type UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { Anticipo, type AnticipoParams, type Flow, FLOW_MIN_LOVELACE, MIN_PROCEEDS_LOVELACE, PURCHASE_TTL_MS } from "./anticipo.js";
import { measureOutputs, outputsOf } from "./min-ada.js";
import { hasBundledBlueprint, type SettingsRef } from "./contract.js";
import { settingsRefFor } from "./settings.js";

// Offline: script parameterisation and address derivation are pure, so these
// need no wallet or network. They run once the on-chain component is built
// (the npm "pretest" hook bundles the blueprint).

const PARAMS: AnticipoParams = {
  treasuryKeyHash: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
  feeLovelace: 1_500_000n,
  claimWindowMs: 120_000,
};

function settingsRef(outputIndex: number): SettingsRef {
  return settingsRefFor(
    {
      seedUtxo: {
        txHash: "0000000000000000000000000000000000000000000000000000000000000000",
        outputIndex,
      },
      authKeyHash: "00000000000000000000000000000000000000000000000000000000",
      applyDelay: 0,
    },
    0,
  );
}

function offline(settings: SettingsRef): Anticipo {
  return new Anticipo({
    // Pure derivation does not touch these; cast for the offline test.
    provider: undefined as never,
    wallet: undefined as never,
    network: "preprod",
    networkId: 0,
    params: PARAMS,
    settings,
  });
}

(hasBundledBlueprint() ? describe : describe.skip)("Anticipo off-chain", () => {
  it("binds the sale script to one Settings instance", () => {
    const first = offline(settingsRef(0));
    expect(offline(settingsRef(0)).saleAddress).toBe(first.saleAddress);
    expect(offline(settingsRef(1)).saleAddress).not.toBe(first.saleAddress);
  });

  it("keeps the claim right independent of Settings", () => {
    // Claims never read Settings, so a new Settings instance must not move flows.
    expect(offline(settingsRef(1)).rightPolicy).toBe(offline(settingsRef(0)).rightPolicy);
  });

  it("leaves a valid flow output when almost everything is released", () => {
    const anticipo = offline(settingsRef(0));
    const rightName = "cd".repeat(32);
    const utxo: UTxO = {
      input: { txHash: "ab".repeat(32), outputIndex: 0 },
      output: {
        address: anticipo.vestingAddress,
        amount: [{ unit: "lovelace", quantity: "4000000" }],
      },
    };
    const flow: Flow = {
      utxo,
      rightName,
      balance: 4_000_000n,
      datum: {
        beneficiary: { kind: "script", hash: anticipo.rightPolicy },
        locker: { kind: "key", hash: PARAMS.treasuryKeyHash },
        vesting: [
          { policyId: "", assetName: "", total: 4_000_000n },
          { policyId: anticipo.rightPolicy, assetName: rightName, total: 0n },
        ],
        startTime: 1_797_000_000_000,
        endTime: 1_797_000_100_000,
        recoveryTime: 1_797_000_200_000,
      },
    };
    // 90 % released: the schedule only needs 0.4 ada to stay.
    const parts = anticipo.claimPartsFor(flow, toUtxo({
      input: { txHash: "ef".repeat(32), outputIndex: 0 },
      output: {
        address: serializeAddressObj(pubKeyAddress(PARAMS.treasuryKeyHash), 0),
        amount: [
          { unit: "lovelace", quantity: "2000000" },
          { unit: anticipo.rightUnit(rightName), quantity: "1" },
        ],
      },
    }), 1_797_000_090_000);
    const [remainder] = outputsOf(parts);
    expect(remainder).toBeDefined();
    expect(BigInt(remainder!.output.amount.coin ?? 0)).toBeGreaterThanOrEqual(
      minCoin(remainder!, { coinsPerUtxoSize: 4310 }),
    );
  });

  it("puts enough ada in every output", () => {
    // 4310 lovelace per byte on preview, preprod and mainnet.
    for (const { output, minimum, amount } of measureOutputs(4310, PARAMS.feeLovelace)) {
      expect(amount, output).toBeGreaterThanOrEqual(minimum);
    }
  });

  it("refuses a price that leaves the seller too little and a flow below the minimum", async () => {
    const anticipo = offline(settingsRef(0));
    const lowest = PARAMS.feeLovelace + MIN_PROCEEDS_LOVELACE;
    await expect(anticipo.list({} as Flow, lowest - 1n)).rejects.toThrow(/at least 2500000/);
    // The lowest price passes the check and fails later, for lack of a wallet.
    await expect(anticipo.list({} as Flow, lowest)).rejects.not.toThrow(/at least/);
    await expect(
      anticipo.createFlow({
        holderAddress: "",
        lovelace: FLOW_MIN_LOVELACE - 1n,
        startTime: 0,
        endTime: 1,
        recoveryTime: 2,
      }),
    ).rejects.toThrow(/at least 2000000 lovelace/);
  });

  it("keeps a purchase within the sale script's limit", () => {
    const anticipo = offline(settingsRef(0));
    const listing = {
      sellerAddress: "",
      rightName: "",
      price: 0n,
      minBalance: 0n,
      endTime: 0,
      recoveryTime: 10_000_000,
    };
    const limit = 10_000_000 - PARAMS.claimWindowMs;
    expect(anticipo.purchaseDeadline(listing, 1_000_000)).toBe(1_000_000 + PURCHASE_TTL_MS);
    // Two minutes before the limit a purchase is still possible.
    expect(anticipo.purchaseDeadline(listing, limit - 120_000)).toBeLessThan(limit);
    expect(() => anticipo.purchaseDeadline(listing, limit)).toThrow(/too late/);
  });
});
