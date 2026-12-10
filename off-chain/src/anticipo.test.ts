import { describe, expect, it } from "vitest";

import { Anticipo, type AnticipoParams } from "./anticipo.js";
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
});
