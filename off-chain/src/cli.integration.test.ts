import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import type { Deployment } from "./deployment.js";

// The documented commands, as they will run on Preprod, against a local devnet:
// a fresh wallet with a single UTxO deploys Anticipo and runs the demo. What
// the scripts refuse is tested in ./anticipo.integration.test.ts.

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

(canRun ? describe : describe.skip)("Anticipo's command line on a Yaci devnet", () => {
  it("deploys once and runs the demo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anticipo-"));
    const brewed = MeshWallet.brew();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      // The project's own setting: the devnet must win over it.
      CARDANO_NETWORK: "preprod",
      YACI_ADMIN_URL: process.env.YACI_ADMIN_URL ?? "http://localhost:10000",
      MNEMONIC: Array.isArray(brewed) ? brewed.join(" ") : brewed,
      DEPLOYMENTS_DIR: dir,
    };
    const cli = async (extra: NodeJS.ProcessEnv, ...args: string[]): Promise<string> => {
      const { stdout } = await promisify(execFile)("npx", ["tsx", "src/cli.ts", ...args], {
        env: { ...env, ...extra },
      });
      console.log(stdout);
      return stdout;
    };
    const recorded = (): Deployment =>
      JSON.parse(readFileSync(join(dir, "devnet.json"), "utf-8")) as Deployment;

    expect(await cli({}, "deploy")).toContain("Chain: devnet");
    const deployment = recorded();
    expect(deployment.feeLovelace).toBe(1_500_000);
    expect(deployment.claimWindowMs).toBe(60 * 60 * 1000);
    // `npm test` runs this file first, so a fresh devnet has no credential yet.
    const fresh = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";
    if (fresh) expect(deployment.registration).toMatch(/^[0-9a-f]{64}$/);

    // Again: nothing new is launched.
    await cli({}, "deploy");
    expect(recorded()).toEqual(deployment);

    // Interrupted after submitting Settings: the same instance is picked up.
    const { registration: _, ...interrupted } = deployment;
    writeFileSync(join(dir, "devnet.json"), JSON.stringify(interrupted));
    await cli({}, "deploy");
    expect(recorded()).toEqual({ ...deployment, registration: "already registered" });

    const demo = await cli({}, "demo", "3");
    const rightName = /claim right ([0-9a-f]{64})/.exec(demo)?.[1];
    expect(rightName).toBeDefined();
    const rightUnit = deployment.scripts.rightPolicy + rightName;

    const provider = new YaciProvider(indexerUrl);
    const lovelaceAt = async (address: string): Promise<bigint[]> =>
      (await provider.fetchAddressUTxOs(address)).map((u) =>
        BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
      );
    // One sale: the fee is all the treasury has, and no right is left on sale.
    expect(await lovelaceAt(deployment.scripts.treasuryAddress)).toEqual([1_500_000n]);
    expect(await provider.fetchAddressUTxOs(deployment.scripts.saleAddress)).toEqual([]);

    // Another deployment finds the claim right's credential registered.
    const second = { DEPLOYMENTS_DIR: mkdtempSync(join(tmpdir(), "anticipo-")) };
    expect(await cli(second, "deploy")).toContain("already registered");

    const accounts = await cli({}, "accounts");
    const buyer = /^buyer +(\S+)/m.exec(accounts)?.[1];
    expect(buyer).toBeDefined();
    expect(await provider.fetchAddressUTxOs(buyer!, rightUnit)).toHaveLength(1);
    // The buyer paid 15 ada of its 35 and collected most of a 20 ada flow.
    const total = (await lovelaceAt(buyer!)).reduce((sum, x) => sum + x, 0n);
    expect(total).toBeGreaterThan(30_000_000n);
  }, 900_000);

  it("refuses mainnet and bad arguments before sending", async () => {
    const run = async (args: string[], extra: NodeJS.ProcessEnv): Promise<string> =>
      promisify(execFile)("npx", ["tsx", "src/cli.ts", ...args], {
        env: { ...process.env, MNEMONIC: "x", ...extra },
      }).then(
        () => "",
        (err: { stderr: string }) => err.stderr,
      );
    expect(await run(["deploy"], { CARDANO_NETWORK: "mainnet" })).toContain("mainnet");
    expect(await run(["list", "right"], {})).toContain("Commands:");
    expect(await run(["create", "abc", "1"], {})).toContain("Not an ada amount");
  }, 60_000);
});
