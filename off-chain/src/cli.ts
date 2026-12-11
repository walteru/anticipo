import { deserializeAddress } from "@meshsdk/core";

import { Anticipo } from "./anticipo.js";
import { bundledBlueprint, hasBundledBlueprint } from "./contract.js";
import {
  DEMO_TERMS,
  deployedScripts,
  type Deployment,
  deploymentParams,
  openAnticipo,
} from "./deployment.js";
import { balanceOf, fund, Journey, openSession, type Role, ROLES, send, type Session } from "./journey.js";
import { measureOutputs } from "./min-ada.js";
import {
  chainName,
  type ChainEnv,
  createProvider,
  createSettingsFromEnv,
  deploymentPath,
  loadDeployment,
  loadEnv,
  safeMessage,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { launchSettings, settingsRefFor } from "./settings.js";

// Command line for Anticipo: deploy it, run the journey of a claim right, and
// pause purchases. Commands that send print the chain first and refuse
// mainnet. The blueprint must have been bundled (`just -f off-chain/Justfile
// cli <command>` does it).

const USAGE = `Commands:
  status                     the bundled scripts, the environment and the deployment
  min-ada                    least ada per output (read-only)
  accounts                   the issuer's, seller's and buyer's addresses and balances
  deploy                     launch Settings and register the claim right; safe to repeat
  fund                       send the seller and the buyer what the demo needs
  demo [minutes]             create, claim, list, buy and claim again (default: 10 minutes)
  create <ada> <minutes>     the issuer funds a flow for the seller
  claim <right> <role>       collect what is released; the role holding the right
  list <right> <ada>         the seller puts the right up for sale
  cancel <right>             the seller withdraws the listing
  buy <right>                the buyer buys the right
  pause | unpause            stop or resume purchases`;

async function printStatus(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log("Build the on-chain component first:  just -f ../on-chain/Justfile build");
    return;
  }

  console.log("Bundled on-chain blueprint:");
  for (const validator of bundledBlueprint?.validators ?? []) {
    console.log(`  ${validator.title}: ${validator.compiledCode.length} hex chars`);
  }
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }

  console.log(`Chain: ${chainName(env.env)}`);
  const deployment = loadDeployment(env.env);
  if (deployment === null) {
    console.log("Environment ready. Nothing deployed yet; run the deploy command.");
    return;
  }
  for (const [name, value] of Object.entries(deployment.scripts)) console.log(`  ${name}: ${value}`);
  const { settings } = await createSettingsFromEnv({
    env: env.env,
    deployment: deployment.settings,
  });
  const state = await settings.read();
  console.log(`Settings: pause_protocol = ${state.paused}`);
  if (state.pending) {
    const at = new Date(state.pending.applyAfter).toISOString();
    console.log(`  pending: pause_protocol = ${state.pending.paused} (apply after ${at})`);
  }
}

function requireEnv(): ChainEnv {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(`Missing required configuration: ${env.missing.join(", ")}. See .env.example.`);
  }
  return env.env;
}

/** The environment, for a command that sends transactions. */
function requireSendingEnv(): ChainEnv {
  const env = requireEnv();
  if (env.network === "mainnet") {
    throw new Error("This command line does not send transactions on mainnet.");
  }
  console.log(`Chain: ${chainName(env)}`);
  return env;
}

function requireDeployment(env: ChainEnv): Deployment {
  const deployment = loadDeployment(env);
  if (deployment === null) {
    throw new Error(`Nothing deployed (${deploymentPath(env)} is missing). Run the deploy command.`);
  }
  return deployment;
}

async function openJourney(): Promise<{ session: Session; journey: Journey }> {
  const env = requireSendingEnv();
  const deployment = requireDeployment(env);
  const session = await openSession(env);
  return { session, journey: new Journey(session, deployment) };
}

/** Launch Settings and derive the rest of the deployment from it. */
async function launch(env: ChainEnv, session: Session): Promise<Deployment> {
  const { provider, network, networkId, accounts } = session;
  const { wallet, address } = accounts.issuer;
  if (await topupOnDevnet(provider, address, "200")) {
    console.log(`Funded ${address} from the devnet faucet.`);
    await waitForFunds(session);
  }
  const { built, deployment: settings } = await launchSettings({ provider, wallet, network });
  const terms = {
    treasuryKeyHash: deserializeAddress(address).pubKeyHash,
    ...DEMO_TERMS,
  };
  const ref = settingsRefFor(settings, networkId);
  const anticipo = new Anticipo({
    provider,
    network,
    networkId,
    wallet,
    params: deploymentParams(terms),
    settings: ref,
  });
  const deployment: Deployment = {
    network: chainName(env),
    settings,
    settingsTx: built.txHash,
    ...terms,
    scripts: deployedScripts(anticipo, ref),
  };
  // Recorded before it is submitted: losing it would lose the instance.
  await send(session, "issuer", "settings", built, () => saveDeployment(env, deployment));
  return deployment;
}

async function waitForFunds(session: Session): Promise<void> {
  const { provider, accounts } = session;
  for (let i = 0; i < 60; i++) {
    if ((await balanceOf(provider, accounts.issuer.address)) > 0n) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("The devnet faucet did not fund the issuer in time");
}

/** The ledger's refusal to register a credential twice. */
const ALREADY_REGISTERED = /StakeKeyRegistered/;

/**
 * Register the claim right's stake credential. The credential does not depend
 * on the deployment's terms, so another deployment may have done it already.
 */
async function register(session: Session, anticipo: Anticipo): Promise<string> {
  try {
    return await send(session, "issuer", "register", await anticipo.register());
  } catch (err) {
    if (!ALREADY_REGISTERED.test(safeMessage(err))) throw err;
    console.log("register: the credential was already registered");
    return "already registered";
  }
}

async function deploy(): Promise<void> {
  const env = requireSendingEnv();
  const session = await openSession(env);
  const { provider, network, networkId, accounts } = session;

  let deployment = loadDeployment(env);
  if (deployment === null) {
    deployment = await launch(env, session);
  } else {
    console.log(`Already launched; see ${deploymentPath(env)}.`);
    try {
      await waitForTx(provider, deployment.settingsTx);
    } catch (err) {
      throw new Error(
        `Settings (${deployment.settingsTx}) is not on chain. If an explorer does not show it ` +
          `either, delete ${deploymentPath(env)} and deploy again.`,
        { cause: err },
      );
    }
  }

  if (deployment.registration === undefined) {
    const anticipo = openAnticipo(deployment, {
      provider,
      network,
      networkId,
      wallet: accounts.issuer.wallet,
    });
    deployment = { ...deployment, registration: await register(session, anticipo) };
    saveDeployment(env, deployment);
  }

  console.log(`Deployed; recorded in ${deploymentPath(env)}:`);
  for (const [name, value] of Object.entries(deployment.scripts)) console.log(`  ${name}: ${value}`);
}

async function printAccounts(): Promise<void> {
  const { provider, accounts } = await openSession(requireEnv());
  for (const role of ROLES) {
    const { address } = accounts[role];
    const lovelace = await balanceOf(provider, address);
    console.log(`${role.padEnd(7)} ${address}  ${Number(lovelace) / 1e6} ada`);
  }
}

async function setPaused(paused: boolean): Promise<void> {
  const env = requireSendingEnv();
  const { settings, provider, wallet } = await createSettingsFromEnv({
    env,
    deployment: requireDeployment(env).settings,
  });
  const address = await wallet.getChangeAddress();

  // The settings validator rejects a proposal that doesn't change the value.
  const state = await settings.read();
  if (state.paused === paused && state.pending === null) {
    console.log(`Already pause_protocol = ${paused}; nothing to do.`);
    return;
  }

  let applyAfter: number;
  if (state.pending?.paused === paused) {
    applyAfter = state.pending.applyAfter;
    console.log(`pause_protocol = ${paused} is already proposed; applying it.`);
  } else {
    const proposal = await settings.proposePaused(paused);
    await proposal.built.sign();
    await proposal.built.submit();
    const proposeTx = proposal.built.txHash;
    console.log(`Proposed pause_protocol = ${paused}.`);
    console.log(`  tx: ${proposeTx}`);
    await waitForTx(provider, proposeTx, address);
    applyAfter = proposal.applyAfter;
  }

  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply it…`);
  await waitUntil(provider, applyAfter);

  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  const applyTx = apply.txHash;
  await waitForTx(provider, applyTx, address);
  console.log(`Applied: pause_protocol = ${paused}.`);
  console.log(`  tx: ${applyTx}`);
}

/** Print each output's minimum on the connected network. Sends nothing. */
async function printMinAda(): Promise<void> {
  const env = requireEnv();
  const { coinsPerUtxoSize, epoch } = await createProvider(env.provider).fetchProtocolParameters();
  const source = chainName(env);
  console.log(
    `${source}: ${coinsPerUtxoSize} lovelace per byte, epoch ${epoch} (${new Date().toISOString()})`,
  );
  console.table(
    measureOutputs(coinsPerUtxoSize, BigInt(DEMO_TERMS.feeLovelace)).map(
      ({ output, minimum, amount }) => ({
        output,
        minimum: Number(minimum),
        amount: Number(amount),
        margin: Number(amount - minimum),
      }),
    ),
  );
}

/** The argument at `index`, or the usage error. */
function required(args: string[], index: number): string {
  const value = args[index];
  if (value === undefined) throw new Error(USAGE);
  return value;
}

/** A positive number of minutes. */
function minutesFrom(text: string): number {
  const minutes = Number(text);
  if (!Number.isFinite(minutes) || minutes <= 0) throw new Error(`Not a duration: ${text}`);
  return minutes;
}

/** An ada amount, such as "2.5", in lovelace. */
function lovelaceFrom(text: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(text);
  if (match === null) throw new Error(`Not an ada amount: ${text}`);
  return BigInt(match[1]! + (match[2] ?? "").padEnd(6, "0"));
}

function roleFrom(text: string): Role {
  const role = ROLES.find((r) => r === text);
  if (role === undefined) throw new Error(`Not a role: ${text} (${ROLES.join(", ")})`);
  return role;
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      return printStatus();
    case "min-ada":
      return printMinAda();
    case "accounts":
      return printAccounts();
    case "deploy":
      return deploy();
    case "fund":
      return fund(await openSession(requireSendingEnv()));
    case "demo": {
      const minutes = minutesFrom(args[0] ?? "10");
      const { session, journey } = await openJourney();
      await fund(session);
      return journey.demo(minutes);
    }
    case "create": {
      const lovelace = lovelaceFrom(required(args, 0));
      const minutes = minutesFrom(required(args, 1));
      await (await openJourney()).journey.create(lovelace, minutes);
      return;
    }
    case "claim": {
      const right = required(args, 0);
      const role = roleFrom(required(args, 1));
      await (await openJourney()).journey.claim(role, right);
      return;
    }
    case "list": {
      const right = required(args, 0);
      const price = lovelaceFrom(required(args, 1));
      await (await openJourney()).journey.list(right, price);
      return;
    }
    case "cancel": {
      const right = required(args, 0);
      await (await openJourney()).journey.cancel(right);
      return;
    }
    case "buy": {
      const right = required(args, 0);
      await (await openJourney()).journey.buy(right);
      return;
    }
    case "pause":
      return setPaused(true);
    case "unpause":
      return setPaused(false);
    default:
      throw new Error(`Unknown command "${command}".\n${USAGE}`);
  }
}

main().catch((err) => {
  console.error(safeMessage(err));
  process.exit(1);
});
