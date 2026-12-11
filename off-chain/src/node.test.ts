import { afterEach, describe, expect, it, vi } from "vitest";

import { loadEnv, safeMessage } from "./node.js";

afterEach(() => vi.unstubAllEnvs());

describe("safeMessage", () => {
  it("shows the cause of an error and hides the API key", () => {
    vi.stubEnv("DEMETER_API_KEY", "dmtr_secret");
    const err = new Error("refused", { cause: { url: "https://dmtr_secret.example" } });
    const text = safeMessage(err);
    expect(text).toContain("refused");
    expect(text).toContain("example");
    expect(text).not.toContain("dmtr_secret");
  });
});

describe("loadEnv", () => {
  it("prefers a local devnet over the public network", () => {
    vi.stubEnv("CARDANO_NETWORK", "preprod");
    vi.stubEnv("MNEMONIC", "a b c");
    vi.stubEnv("INDEXER_URL", "http://localhost:8080/api/v1/");
    const devnet = loadEnv([]);
    expect(devnet.ok && devnet.env.provider.kind).toBe("yaci");
  });

  it("asks for a provider key on a public network", () => {
    vi.stubEnv("CARDANO_NETWORK", "preprod");
    vi.stubEnv("MNEMONIC", "a b c");
    vi.stubEnv("INDEXER_URL", "");
    vi.stubEnv("DEMETER_API_KEY", "");
    const result = loadEnv([]);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.missing.join()).toContain("DEMETER_API_KEY");
  });
});
