import {
  BlockfrostProvider,
  type Cip30WalletApi,
  KoiosProvider,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";
import {
  type Anticipo,
  type Deployment,
  devnetNetwork,
  findSettingsUtxo,
  decodeSettings,
  type Flow,
  type ListedRight,
  openAnticipo,
  settingsRefFor,
} from "anticipo-off-chain";

export type AppConfig = {
  kind: "devnet" | "demeter" | "blockfrost" | "koios";
  /** Where the server forwards requests to the provider. */
  path: string;
  deployment: Deployment;
};

export const config: AppConfig = __APP_CONFIG__;

type Provider = BlockfrostProvider | KoiosProvider | YaciProvider;

/**
 * Mesh's Blockfrost and Koios providers answer a failed UTxO request with an
 * empty list, which would look like an empty market. So an empty answer is
 * asked for again in a way that reports failures.
 */
class StrictBlockfrost extends BlockfrostProvider {
  override async fetchAddressUTxOs(address: string, asset?: string) {
    const utxos = await super.fetchAddressUTxOs(address, asset);
    if (utxos.length > 0) return utxos;
    let again: unknown[];
    try {
      again = (await this.get(`addresses/${address}/utxos${asset ? `/${asset}` : ""}`)) as unknown[];
    } catch (error) {
      if (isNotFound(error)) return [];
      throw new Error("The provider did not answer. Try again in a moment.", { cause: error });
    }
    if (again.length > 0) throw new Error("The provider gave an incomplete answer. Try again.");
    return [];
  }
}

class StrictKoios extends KoiosProvider {
  override async fetchAddressUTxOs(address: string, asset?: string) {
    const utxos = await super.fetchAddressUTxOs(address);
    if (utxos.length === 0) {
      let again: { utxo_set: unknown[] }[];
      try {
        again = await this.post("address_info", { _addresses: [address] });
      } catch (error) {
        throw new Error("The provider did not answer. Try again in a moment.", { cause: error });
      }
      if (again.some((info) => info.utxo_set.length > 0)) {
        throw new Error("The provider gave an incomplete answer. Try again.");
      }
    }
    return asset === undefined
      ? utxos
      : utxos.filter((utxo) => utxo.output.amount.some(({ unit }) => unit === asset));
  }
}

function isNotFound(error: unknown): boolean {
  return /\b404\b|not.?found/i.test(errorText(error));
}

function createProvider(): Provider {
  const url = window.location.origin + config.path;
  switch (config.kind) {
    case "devnet":
      return new YaciProvider(url);
    case "koios":
      return new StrictKoios(url);
    default:
      return new StrictBlockfrost(url);
  }
}

export const provider: Provider = createProvider();

/** Stands in for a wallet until one is connected: enough to read the chain. */
const NO_WALLET: Cip30WalletApi = {
  getNetworkId: async () => 0,
  getChangeAddress: async () => {
    throw new Error("Connect a wallet first.");
  },
  getUtxos: async () => [],
  signTx: async () => {
    throw new Error("Connect a wallet first.");
  },
};

let network: Promise<NetworkInput> | undefined;

function readNetwork(): Promise<NetworkInput> {
  if (config.kind !== "devnet") return Promise.resolve(config.deployment.network as NetworkInput);
  network ??= devnetNetwork(provider).catch((error: unknown) => {
    network = undefined; // ask again next time
    throw error;
  });
  return network;
}

/** Anticipo as deployed, acting for `wallet`. */
export async function openFor(wallet: Cip30WalletApi = NO_WALLET): Promise<Anticipo> {
  return openAnticipo(config.deployment, {
    provider,
    network: await readNetwork(),
    networkId: 0,
    wallet,
  });
}

/** The chain's time, POSIX ms: scripts see this clock, not the computer's. */
export async function chainNow(): Promise<number> {
  return Number((await provider.fetchLatestBlock()).time) * 1000;
}

export type Market = {
  now: number;
  paused: boolean;
  flows: Flow[];
  listings: ListedRight[];
};

export async function readMarket(anticipo: Anticipo): Promise<Market> {
  const [now, settings, flows, listings] = await Promise.all([
    chainNow(),
    findSettingsUtxo(provider, settingsRefFor(config.deployment.settings, 0)),
    anticipo.fetchFlows(),
    anticipo.fetchListings(),
  ]);
  if (settings?.output.plutusData === undefined) {
    throw new Error("The provider did not return Anticipo's settings. Try again in a moment.");
  }
  return { now, paused: decodeSettings(settings.output.plutusData).state.paused, flows, listings };
}

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** Wait until a transaction is on chain. Returns false if that takes too long. */
export async function waitForConfirmation(txHash: string, timeoutMs = 300_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await provider.fetchUTxOs(txHash)).length > 0) return true;
    } catch {
      // Not indexed yet.
    }
    await pause(config.kind === "devnet" ? 1000 : 5000);
  }
  return false;
}

export function explorerUrl(txHash: string): string | undefined {
  const { network: name } = config.deployment;
  return name === "preprod" || name === "preview"
    ? `https://${name}.cardanoscan.io/transaction/${txHash}`
    : undefined;
}

/** Everything an error says, its causes included: Mesh keeps the ledger's reason there. */
function errorText(error: unknown): string {
  if (error instanceof Error) {
    return error.cause === undefined ? error.message : `${error.message} ${errorText(error.cause)}`;
  }
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    const { info, message } = error as { info?: unknown; message?: unknown };
    if (typeof info === "string") return info; // a CIP-30 error
    if (typeof message === "string") return message;
    return JSON.stringify(error, (_, v: unknown) => (typeof v === "bigint" ? String(v) : v));
  }
  return String(error);
}

/** An error in words for whoever is using the page. */
export function describeError(error: unknown): string {
  const text = errorText(error);
  if (/declin|reject|refused to sign|cancel(l)?ed|user (denied|abort)/i.test(text)) {
    if (/user|sign|wallet/i.test(text)) return "You declined it in the wallet. Nothing was sent.";
  }
  if (/BadInputsUTxO|unknown transaction input|All inputs are spent/i.test(text)) {
    return "Something this transaction needed was just spent. The page is refreshing; try again.";
  }
  if (/insufficient|not enough|INSUFFICIENT_FUNDS/i.test(text)) {
    return `The wallet does not have enough ada for this, including fees and deposits. (${clip(text)})`;
  }
  if (/collateral/i.test(text)) {
    return `The wallet needs collateral: set about 5 ada aside in its settings. (${clip(text)})`;
  }
  return clip(text);
}

function clip(text: string): string {
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}
