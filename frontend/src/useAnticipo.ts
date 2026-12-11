import type { BuiltTx, Cip30WalletApi } from "@meshsdk/core";
import type { Anticipo } from "anticipo-off-chain";
import { useCallback, useEffect, useRef, useState } from "react";

import { config, describeError, type Market, openFor, readMarket, waitForConfirmation } from "./chain.js";
import { mayHaveBeenSent } from "./submission.js";
import { enableWallet, isOnThisNetwork, viewWallet, type WalletView } from "./wallet.js";

const REFRESH_MS = 30_000;
/** Wallets and indexers may take a little longer than the block to catch up. */
const CATCH_UP_MS = 6_000;

const WRONG_NETWORK = `This wallet's funds were not found here. Check that it is on ${config.deployment.network}.`;

/** The transaction in progress, or how the last one ended. */
export type Activity = {
  label: string;
  step: "building" | "signing" | "confirming" | "done" | "slow" | "failed";
  txHash?: string;
  error?: string;
};

/** Builds a transaction from what the chain says when the user asks for it. */
export type Build = (anticipo: Anticipo, market: Market) => Promise<BuiltTx>;

export type AnticipoState = {
  market: (Market & { readAt: number }) | undefined;
  wallet: WalletView | undefined;
  /** What keeps the page from showing current data. */
  problem: string | undefined;
  /** Something about the wallet to know before using it. */
  warning: string | undefined;
  activity: Activity | undefined;
  busy: boolean;
  connecting: boolean;
  connect: (id: string) => Promise<void>;
  disconnect: () => void;
  refresh: () => Promise<void>;
  /**
   * Build, sign, submit and wait for one transaction. Resolves to whether it may have been
   * sent; `onConfirmed` runs only once the chain shows it.
   */
  send: (label: string, build: Build, onConfirmed?: () => void) => Promise<boolean>;
  dismiss: () => void;
};

export function useAnticipo(): AnticipoState {
  const [api, setApi] = useState<Cip30WalletApi>();
  const [market, setMarket] = useState<AnticipoState["market"]>();
  const [wallet, setWallet] = useState<WalletView>();
  const [problem, setProblem] = useState<string>();
  const [warning, setWarning] = useState<string>();
  const [activity, setActivity] = useState<Activity>();
  const [connecting, setConnecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  // Only the latest refresh may update the page.
  const latest = useRef(0);

  const refresh = useCallback(async (): Promise<void> => {
    const turn = ++latest.current;
    try {
      const anticipo = await openFor(api);
      const [nextMarket, snapshot] = await Promise.all([
        readMarket(anticipo),
        api === undefined ? undefined : anticipo.readWallet(),
      ]);
      if (turn !== latest.current) return;
      setMarket({ ...nextMarket, readAt: Date.now() });
      setWallet(snapshot && viewWallet(snapshot, anticipo.rightPolicy));
      setProblem(undefined);
    } catch (error) {
      if (turn === latest.current) setProblem(describeError(error));
    }
  }, [api]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    const onFocus = (): void => void refresh(); // the wallet's account may have changed
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  const connect = async (id: string): Promise<void> => {
    setConnecting(true);
    setWarning(undefined);
    try {
      const enabled = await enableWallet(id);
      const { utxos } = await (await openFor(enabled)).readWallet();
      if (!(await isOnThisNetwork(utxos))) {
        setWarning(WRONG_NETWORK);
      }
      setApi(enabled);
    } catch (error) {
      setWarning(describeError(error));
    } finally {
      setConnecting(false);
    }
  };

  const disconnect = (): void => {
    latest.current++;
    setApi(undefined);
    setWallet(undefined);
    setWarning(undefined);
  };

  const send = async (label: string, build: Build, onConfirmed?: () => void): Promise<boolean> => {
    if (sending.current || api === undefined || wallet === undefined) return false;
    sending.current = true;
    setBusy(true);
    let txHash: string | undefined;
    const show = (step: Activity["step"], error?: string): void =>
      setActivity({ label, step, txHash, error });
    try {
      show("building");
      const anticipo = await openFor(api);
      const { changeAddress, utxos } = await anticipo.readWallet();
      if (changeAddress !== wallet.address) {
        throw new Error("The wallet's account changed. Check the page and try again.");
      }
      // Preview and Preprod share addresses, so the same account may be on the other one now.
      if (!(await isOnThisNetwork(utxos))) throw new Error(WRONG_NETWORK);
      const built = await build(anticipo, await readMarket(anticipo));
      show("signing");
      await built.sign();
      try {
        await built.submit();
      } catch (error) {
        if (!mayHaveBeenSent(error)) throw error;
        console.warn(error);
      }
      txHash = built.txHash;
      show("confirming");
      const confirmed = await waitForConfirmation(txHash);
      show(confirmed ? "done" : "slow");
      if (confirmed) onConfirmed?.();
      setTimeout(() => void refresh(), CATCH_UP_MS);
      return true;
    } catch (error) {
      console.error(error);
      show("failed", describeError(error));
      return false;
    } finally {
      sending.current = false;
      setBusy(false);
      void refresh();
    }
  };

  return {
    market,
    wallet,
    problem,
    warning,
    activity,
    busy,
    connecting,
    connect,
    disconnect,
    refresh,
    send,
    dismiss: () => setActivity(undefined),
  };
}
