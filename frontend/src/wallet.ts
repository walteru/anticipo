import { type Cip30WalletApi, deserializeAddress, toUtxo, type Utxo } from "@meshsdk/core";

import { provider } from "./chain.js";

// Browser wallets, through CIP-30's `window.cardano`.

type InstalledWallet = {
  name: string;
  icon: string;
  apiVersion: string;
  enable(): Promise<Cip30WalletApi>;
};

export type WalletOption = { id: string; name: string; icon: string };

function installed(): Record<string, InstalledWallet> {
  return (window as { cardano?: Record<string, InstalledWallet> }).cardano ?? {};
}

export function walletOptions(): WalletOption[] {
  return Object.entries(installed())
    .filter(([, wallet]) => typeof wallet?.enable === "function" && wallet.apiVersion !== undefined)
    .map(([id, { name, icon }]) => ({ id, name, icon }));
}

/**
 * Ask a wallet for access. It must be on a test network. The api returned
 * leaves out UTxOs that carry a reference script: spending one costs more, and
 * whoever put it there wants it to stay.
 */
export async function enableWallet(id: string): Promise<Cip30WalletApi> {
  const wallet = installed()[id];
  if (wallet === undefined) throw new Error("That wallet is not installed in this browser.");
  const api = await wallet.enable();
  if ((await api.getNetworkId()) !== 0) {
    throw new Error("The wallet is on mainnet. Switch it to Preprod and connect again.");
  }
  return {
    getNetworkId: () => api.getNetworkId(),
    getChangeAddress: () => api.getChangeAddress(),
    getUtxos: async () =>
      ((await api.getUtxos()) ?? []).filter((utxo) => toUtxo(utxo).script === undefined),
    signTx: (tx, partialSign) => api.signTx(tx, partialSign),
    ...(api.getCollateral && {
      getCollateral: (params: { amount: string }) => api.getCollateral!(params),
    }),
    ...(api.experimental && { experimental: api.experimental }),
  };
}

/** What the page shows of a connected wallet. */
export type WalletView = {
  address: string;
  keyHash: string;
  lovelace: bigint;
  /** Names of the claim rights it holds. */
  rights: string[];
};

export function viewWallet(
  snapshot: { changeAddress: string; utxos: readonly Utxo[] },
  rightPolicy: string,
): WalletView {
  const rights = new Set<string>();
  let lovelace = 0n;
  for (const { value } of snapshot.utxos) {
    lovelace += value.lovelace ?? 0n;
    for (const unit of Object.keys(value)) {
      if (unit.startsWith(rightPolicy)) rights.add(unit.slice(rightPolicy.length));
    }
  }
  return {
    address: snapshot.changeAddress,
    keyHash: keyHashOf(snapshot.changeAddress) ?? "",
    lovelace,
    rights: [...rights],
  };
}

/** The payment key hash of a test network address, or null if it has none. */
export function keyHashOf(address: string): string | null {
  if (!address.startsWith("addr_test1")) return null;
  try {
    const { pubKeyHash } = deserializeAddress(address);
    return pubKeyHash === "" ? null : pubKeyHash;
  } catch {
    return null;
  }
}

/**
 * Whether the chain this page reads knows the wallet's funds. CIP-30 does not
 * tell Preview from Preprod; a wallet on the wrong one has UTxOs that do not
 * exist here.
 */
export async function isOnThisNetwork(utxos: readonly Utxo[]): Promise<boolean> {
  if (utxos.length === 0) return true;
  // A few, because the newest may not be indexed yet.
  for (const { txHash } of utxos.slice(0, 3)) {
    try {
      if ((await provider.fetchUTxOs(txHash)).length > 0) return true;
    } catch {
      // Not found.
    }
  }
  return false;
}
