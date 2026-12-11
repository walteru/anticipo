import { type BuiltTx, type MeshWallet, output, TxBuilder } from "@meshsdk/core";
import type { NetworkInput } from "@meshsdk/core";

import type { Anticipo, Flow } from "./anticipo.js";
import { type Deployment, openAnticipo } from "./deployment.js";
import {
  type ChainEnv,
  type ChainProvider,
  createProvider,
  createWallet,
  resolveNetwork,
  waitForTx,
  waitUntil,
} from "./node.js";
import { chainTime } from "./settings.js";

// Anticipo's whole journey from the command line, with one mnemonic playing
// every part: each role is an account derived from it. Every step prints its
// transaction once it is on chain, so an interrupted run can be picked up from
// the last one printed with the single-step commands in ./cli.ts.

export const ROLES = ["issuer", "seller", "buyer"] as const;
export type Role = (typeof ROLES)[number];

const ADA = 1_000_000n;
const MINUTE_MS = 60_000;

/** Ada each role needs for the demo, as the UTxOs it gets (one for collateral). */
const FUNDING: Record<Exclude<Role, "issuer">, bigint[]> = {
  seller: [10n * ADA, 5n * ADA],
  buyer: [30n * ADA, 5n * ADA],
};

const DEMO_FLOW = 20n * ADA;
const DEMO_PRICE = 15n * ADA;

/** Time left to sell between a flow's end and the last valid purchase. */
const SALE_MARGIN_MS = 30 * MINUTE_MS;

export type Account = { role: Role; wallet: MeshWallet; address: string };

export type Session = {
  provider: ChainProvider;
  network: NetworkInput;
  networkId: 0 | 1;
  accounts: Record<Role, Account>;
};

export async function openSession(env: ChainEnv): Promise<Session> {
  const provider = createProvider(env.provider);
  const account = async (role: Role): Promise<Account> => {
    const wallet = await createWallet(env, provider, ROLES.indexOf(role));
    return { role, wallet, address: await wallet.getChangeAddress() };
  };
  return {
    provider,
    network: await resolveNetwork(env, provider),
    networkId: env.networkId,
    accounts: {
      issuer: await account("issuer"),
      seller: await account("seller"),
      buyer: await account("buyer"),
    },
  };
}

export async function balanceOf(provider: ChainProvider, address: string): Promise<bigint> {
  return (await provider.fetchAddressUTxOs(address)).reduce(
    (sum, utxo) =>
      sum +
      BigInt(utxo.output.amount.find((asset) => asset.unit === "lovelace")?.quantity ?? "0"),
    0n,
  );
}

/**
 * Sign, submit, wait until it is on chain, and print it. `beforeSubmit` can
 * record what must survive a failure from then on.
 */
export async function send(
  session: Session,
  role: Role,
  step: string,
  built: BuiltTx,
  beforeSubmit?: () => void,
): Promise<string> {
  await built.sign();
  beforeSubmit?.();
  console.log(`${step}: submitting ${built.txHash}`);
  await built.submit();
  console.log(`${step}: submitted ${built.txHash}`);
  await waitForTx(session.provider, built.txHash, session.accounts[role].address);
  console.log(`${step}: confirmed`);
  return built.txHash;
}

/** Send the seller and the buyer what the demo needs, unless they have it. */
export async function fund(session: Session): Promise<void> {
  const { provider, accounts, network } = session;
  const parts = [];
  for (const role of ["seller", "buyer"] as const) {
    const needed = FUNDING[role].reduce((sum, amount) => sum + amount, 0n);
    if ((await balanceOf(provider, accounts[role].address)) >= needed) continue;
    for (const lovelace of FUNDING[role]) {
      parts.push(output({ address: accounts[role].address, value: { lovelace } }));
    }
  }
  if (parts.length === 0) {
    console.log("fund: the seller and the buyer already have enough");
    return;
  }
  const builder = new TxBuilder({ network, provider });
  const built = await builder.build(parts, { payer: accounts.issuer.wallet });
  await send(session, "issuer", "fund", built);
}

async function poll<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`${what} did not show up on chain in time`);
}

/** The steps of a claim right's life, on one deployment. */
export class Journey {
  private readonly anticipo: Record<Role, Anticipo>;

  constructor(
    private readonly session: Session,
    private readonly deployment: Deployment,
  ) {
    const { provider, network, networkId, accounts } = session;
    const open = (role: Role): Anticipo =>
      openAnticipo(deployment, { provider, network, networkId, wallet: accounts[role].wallet });
    this.anticipo = { issuer: open("issuer"), seller: open("seller"), buyer: open("buyer") };
  }

  /** The issuer funds a flow for the seller. Returns the claim right's name. */
  async create(lovelace: bigint, minutes: number): Promise<{ rightName: string; endTime: number }> {
    const startTime = await chainTime(this.session.provider);
    const endTime = startTime + minutes * MINUTE_MS;
    const { built, rightName } = await this.anticipo.issuer.createFlow({
      holderAddress: this.session.accounts.seller.address,
      lovelace,
      startTime,
      endTime,
      recoveryTime: endTime + this.deployment.claimWindowMs + SALE_MARGIN_MS,
    });
    console.log(`create: claim right ${rightName}`);
    await send(this.session, "issuer", "create", built);
    return { rightName, endTime };
  }

  private async flow(rightName: string): Promise<Flow> {
    return poll(async () => (await this.anticipo.issuer.findFlows(rightName))[0], "the flow");
  }

  private async holds(role: Role, rightName: string): Promise<void> {
    const { provider, accounts } = this.session;
    const unit = this.anticipo[role].rightUnit(rightName);
    await poll(
      async () => (await provider.fetchAddressUTxOs(accounts[role].address, unit))[0],
      `the claim right in the ${role}'s wallet`,
    );
  }

  async claim(role: Role, rightName: string): Promise<string> {
    const { provider } = this.session;
    const flow = await this.flow(rightName);
    const built = await this.anticipo[role].claim(flow, await chainTime(provider));
    return send(this.session, role, "claim", built);
  }

  async list(rightName: string, price: bigint): Promise<string> {
    await this.holds("seller", rightName);
    const built = await this.anticipo.seller.list(await this.flow(rightName), price);
    return send(this.session, "seller", "list", built);
  }

  async cancel(rightName: string): Promise<string> {
    const listed = await this.listing(rightName);
    return send(this.session, "seller", "cancel", await this.anticipo.seller.cancelListing(listed));
  }

  async buy(rightName: string): Promise<string> {
    const { provider } = this.session;
    const listed = await this.listing(rightName);
    const { utxo } = await this.flow(rightName);
    const built = await this.anticipo.buyer.buy(listed, utxo, await chainTime(provider));
    return send(this.session, "buyer", "buy", built);
  }

  private async listing(rightName: string) {
    return poll(() => this.anticipo.buyer.findListing(rightName), "the listing");
  }

  /** Create, claim part, sell, and claim the rest after `minutes`. */
  async demo(minutes: number): Promise<void> {
    const { provider, accounts } = this.session;
    const { rightName, endTime } = await this.create(DEMO_FLOW, minutes);
    await this.holds("seller", rightName);
    // Enough for the first claim to collect something.
    await waitUntil(provider, (await chainTime(provider)) + (minutes * MINUTE_MS) / 10);
    const firstClaim = await this.claim("seller", rightName);
    await poll(async () => {
      const [flow] = await this.anticipo.issuer.findFlows(rightName);
      return flow?.utxo.input.txHash === firstClaim ? flow : undefined;
    }, "the flow after the first claim");
    await this.list(rightName, DEMO_PRICE);
    const sale = await this.buy(rightName);
    await this.holds("buyer", rightName);
    console.log(`Waiting until ${new Date(endTime).toISOString()}, the end of the flow...`);
    await waitUntil(provider, endTime, 1_200_000);
    await this.claim("buyer", rightName);
    console.log(`Done: ${accounts.buyer.address} bought the right in ${sale} and collected it all.`);
  }
}
