import { describe, expect, it } from "vitest";

import { chainConfig, redact } from "./chain-config.js";

const preprod = { CARDANO_NETWORK: "preprod" };

describe("chainConfig", () => {
  it("needs no key", () => {
    expect(chainConfig(preprod)).toMatchObject({
      kind: "koios",
      target: "https://preprod.koios.rest",
      targetPath: "/api/v1",
      headers: { authorization: "" },
    });
  });

  it("picks the provider whose key is set, and CHAIN_PROVIDER over that", () => {
    const keys = { ...preprod, DEMETER_API_KEY: "dmtr_key", BLOCKFROST_PROJECT_ID: "preprodKey" };
    expect(chainConfig(keys)).toMatchObject({
      kind: "demeter",
      target: "https://dmtr_key.cardano-preprod.blockfrost-m1.demeter.run",
    });
    expect(chainConfig({ ...keys, CHAIN_PROVIDER: "blockfrost" })).toMatchObject({
      target: "https://cardano-preprod.blockfrost.io",
      headers: { project_id: "preprodKey" },
    });
    expect(chainConfig({ ...keys, CHAIN_PROVIDER: "koios" }).kind).toBe("koios");
  });

  it("lets a running devnet win", () => {
    expect(
      chainConfig({
        ...preprod,
        DEMETER_API_KEY: "dmtr_key",
        INDEXER_URL: "http://localhost:8080/api/v1/",
      }),
    ).toMatchObject({
      kind: "devnet",
      network: "devnet",
      target: "http://localhost:8080",
      targetPath: "/api/v1",
    });
  });

  it("refuses what it cannot use", () => {
    expect(() => chainConfig({ CARDANO_NETWORK: "mainnet" })).toThrow(/preprod or preview/);
    expect(() => chainConfig({ ...preprod, CHAIN_PROVIDER: "demeter" })).toThrow(/DEMETER_API_KEY/);
    expect(() => chainConfig({ ...preprod, CHAIN_PROVIDER: "other" })).toThrow(/not "other"/);
  });

  it("keeps keys out of what is printed", () => {
    const { secrets, target } = chainConfig({ ...preprod, DEMETER_API_KEY: "dmtr_key" });
    expect(redact(`ENOTFOUND ${target}`, secrets)).not.toContain("dmtr_key");
  });
});
