import { Anticipo, type AnticipoInput, type AnticipoParams } from "./anticipo.js";
import type { SettingsRef } from "./contract.js";
import { type SettingsDeployment, settingsRefFor } from "./settings.js";

// A deployment of Anticipo on one network: the terms its sale script is bound
// to, and what they resolve to. It holds public chain data only, so it is
// committed. Like ./contract.ts, this module has no Node-only dependencies.

export type Deployment = {
  /** "preview", "preprod", or "devnet". */
  network: string;
  settings: SettingsDeployment;
  settingsTx: string;
  treasuryKeyHash: string;
  feeLovelace: number;
  claimWindowMs: number;
  /**
   * The transaction that registered the claim-right credential, or
   * "already registered". Absent until then.
   */
  registration?: string;
  /** Derived from the above and the compiled scripts; see `assertMatches`. */
  scripts: DeployedScripts;
};

export type DeployedScripts = {
  rightPolicy: string;
  saleAddress: string;
  vestingAddress: string;
  settingsPolicy: string;
  settingsAddress: string;
  treasuryAddress: string;
};

/** The terms of the Preprod demo deployment. */
export const DEMO_TERMS = {
  feeLovelace: 1_500_000,
  claimWindowMs: 3_600_000, // one hour
} as const;

export function deploymentParams(
  deployment: Pick<Deployment, "treasuryKeyHash" | "feeLovelace" | "claimWindowMs">,
): AnticipoParams {
  return {
    treasuryKeyHash: deployment.treasuryKeyHash,
    feeLovelace: BigInt(deployment.feeLovelace),
    claimWindowMs: deployment.claimWindowMs,
  };
}

/** The scripts and addresses `anticipo` derives from its terms. */
export function deployedScripts(anticipo: Anticipo, settings: SettingsRef): DeployedScripts {
  return {
    rightPolicy: anticipo.rightPolicy,
    saleAddress: anticipo.saleAddress,
    vestingAddress: anticipo.vestingAddress,
    settingsPolicy: settings.policyId,
    settingsAddress: settings.address,
    treasuryAddress: anticipo.treasuryAddress,
  };
}

/**
 * Throws if the scripts in this build are not the deployed ones: a changed
 * validator or compiler moves every address, and funds sent there would not
 * meet the ones already on chain.
 */
export function assertMatches(deployment: Deployment, actual: DeployedScripts): void {
  for (const [name, value] of Object.entries(actual)) {
    const recorded = deployment.scripts[name as keyof DeployedScripts];
    if (recorded !== value) {
      throw new Error(
        `This build does not match the ${deployment.network} deployment: ` +
          `${name} is ${value}, recorded ${recorded}.`,
      );
    }
  }
}

/** Anticipo bound to `deployment`, for one wallet. Checks the build matches it. */
export function openAnticipo(
  deployment: Deployment,
  input: Omit<AnticipoInput, "params" | "settings">,
): Anticipo {
  const settings = settingsRefFor(deployment.settings, input.networkId);
  const anticipo = new Anticipo({ ...input, params: deploymentParams(deployment), settings });
  assertMatches(deployment, deployedScripts(anticipo, settings));
  return anticipo;
}
