import { checkListing, claimableAt, type Flow, type ListedRight } from "anticipo-off-chain";
import { useEffect, useState } from "react";

import { ActivityBar } from "./ActivityBar.js";
import { type AwaitedRight, stillAwaited } from "./awaited.js";
import { config, type Market } from "./chain.js";
import { FundForm } from "./FundForm.js";
import { formatAda, formatAdaShort, shorten } from "./format.js";
import { PROBLEM_TEXT, SellForm, Ticket } from "./Ticket.js";
import { type AnticipoState, useAnticipo } from "./useAnticipo.js";
import { keyHashOf, walletOptions } from "./wallet.js";

const FEE = BigInt(config.deployment.feeLovelace);

/** The chain's time as it goes by between two readings of it. */
function useNow(market: AnticipoState["market"]): number {
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return market === undefined ? clock : market.now + Math.max(0, clock - market.readAt);
}

function idOf({ utxo }: { utxo: ListedRight["utxo"] }): string {
  return `${utxo.input.txHash}#${utxo.input.outputIndex}`;
}

export default function App() {
  const state = useAnticipo();
  const { market, wallet, problem, warning, busy, send } = state;
  const now = useNow(market);
  const [bought, setBought] = useState<AwaitedRight>();

  const isMine = ({ listing }: ListedRight): boolean =>
    wallet !== undefined && keyHashOf(listing.sellerAddress) === wallet.keyHash;

  const check = (listed: ListedRight, at: Market = market!, time: number = now) =>
    checkListing(
      listed,
      at.flows,
      { feeLovelace: FEE, claimWindowMs: config.deployment.claimWindowMs },
      { now: time, paused: at.paused },
    );

  const mine = market?.listings.filter(isMine) ?? [];
  // A listing nothing backs is of no use to a buyer; its seller still sees it.
  const offers = (market?.listings ?? [])
    .filter((listed) => !isMine(listed))
    .map((listed) => ({ listed, result: check(listed) }))
    .filter(({ result }) => result.backing !== undefined);
  const held = (market?.flows ?? []).filter((flow) => wallet?.rights.includes(flow.rightName));
  const awaited = stillAwaited(bought, wallet, Date.now());
  // Once there is nothing to wait for, stop for good: not again on switching back to the account.
  useEffect(() => {
    if (bought !== undefined && awaited === undefined) setBought(undefined);
  }, [bought, awaited]);

  const buy = (wanted: ListedRight): void => {
    const buyer = wallet?.address;
    const confirmed = (): void => {
      if (buyer !== undefined) {
        setBought({ rightName: wanted.listing.rightName, address: buyer, since: Date.now() });
      }
    };
    void send("Buy the claim right", async (anticipo, current) => {
      const listed = current.listings.find((other) => idOf(other) === idOf(wanted));
      if (listed === undefined) throw new Error("This right is no longer for sale.");
      const result = check(listed, current, current.now);
      if (!result.ok) throw new Error(PROBLEM_TEXT[result.problem]);
      return anticipo.buy(listed, result.backing.utxo, current.now);
    }, confirmed);
  };

  const claim = (wanted: Flow): void => {
    void send("Collect", async (anticipo, current) => {
      const flow = current.flows.find((other) => idOf(other) === idOf(wanted));
      if (flow === undefined) throw new Error("This payment just changed. Check it and try again.");
      return anticipo.claim(flow, current.now);
    });
  };

  const list = (wanted: Flow, price: bigint): void => {
    void send("Put the right up for sale", async (anticipo, current) => {
      const flow = current.flows.find((other) => idOf(other) === idOf(wanted));
      if (flow === undefined) throw new Error("This payment just changed. Check it and try again.");
      return anticipo.list(flow, price);
    });
  };

  const withdraw = (listed: ListedRight): void => {
    void send("Withdraw from sale", (anticipo) => anticipo.cancelListing(listed));
  };

  return (
    <>
      <header className="top">
        <div className="brand">
          <strong>Anticipo</strong>
          <span className="network">{config.deployment.network}</span>
        </div>
        <WalletBox state={state} />
      </header>

      <main>
        <section className="hero">
          <h1>Your future payment, paid today.</h1>
          <p>
            Some rewards unlock over months. Anticipo turns each one into a claim right you can
            sell. The buyer pays you now and collects the rest as it unlocks.
          </p>
        </section>

        {problem !== undefined && (
          <p className="notice bad" role="alert">
            {problem}{" "}
            <button type="button" className="link" onClick={() => void state.refresh()}>
              Retry
            </button>
          </p>
        )}
        {warning !== undefined && (
          <p className="notice" role="alert">
            {warning}
          </p>
        )}
        {market?.paused && (
          <p className="notice">
            Purchases are paused. Collecting and withdrawing from sale still work.
          </p>
        )}

        {wallet !== undefined && (
          <section aria-labelledby="yours">
            <h2 id="yours">Your claim rights</h2>
            {awaited !== undefined && (
              <p className="notice" role="status">
                Your purchase is confirmed. Waiting for your wallet to show the claim right: wallets
                can take a few minutes to catch up, and this page checks again every 30 seconds.
              </p>
            )}
            {awaited === undefined && held.length + mine.length === 0 && (
              <p className="empty">
                This wallet holds none yet. Buy one below, or fund a payment to your own address to
                try it.
              </p>
            )}
            <div className="tickets">
              {held.map((flow) => {
                const ready = claimableAt(flow, now);
                return (
                  <Ticket key={idOf(flow)} flow={flow} now={now}>
                    <button
                      type="button"
                      className="primary"
                      disabled={busy || ready === 0n}
                      onClick={() => claim(flow)}
                    >
                      {ready === 0n ? "Nothing to collect yet" : `Collect ${formatAdaShort(ready)} ada`}
                    </button>
                    <SellForm
                      fee={FEE}
                      ready={ready}
                      tooLate={
                        now >= flow.datum.recoveryTime - config.deployment.claimWindowMs ||
                        flow.datum.endTime > flow.datum.recoveryTime - config.deployment.claimWindowMs
                      }
                      busy={busy}
                      onSell={(price) => list(flow, price)}
                    />
                  </Ticket>
                );
              })}
              {mine.map((listed) => {
                const result = check(listed);
                return (
                  <Ticket
                    key={idOf(listed)}
                    flow={result.backing}
                    now={now}
                    price={listed.listing.price}
                    badge="For sale"
                  >
                    {!result.ok && <p className="hint">{PROBLEM_TEXT[result.problem]}</p>}
                    <p className="hint">
                      You get {formatAda(listed.listing.price - FEE)} ada when it sells, plus your
                      deposit. It cannot be collected while it is for sale.
                    </p>
                    <button type="button" disabled={busy} onClick={() => withdraw(listed)}>
                      Withdraw from sale
                    </button>
                  </Ticket>
                );
              })}
            </div>
          </section>
        )}

        <section aria-labelledby="market">
          <h2 id="market">For sale</h2>
          {market === undefined ? (
            problem === undefined && <p className="empty">Reading the chain…</p>
          ) : offers.length === 0 ? (
            <p className="empty">No claim rights for sale right now.</p>
          ) : (
            <div className="tickets">
              {offers.map(({ listed, result }) => (
                <Ticket
                  key={idOf(listed)}
                  flow={result.backing}
                  now={now}
                  price={listed.listing.price}
                  guaranteed={listed.listing.minBalance}
                >
                  {result.ok ? (
                    <button
                      type="button"
                      className="primary"
                      disabled={busy || wallet === undefined}
                      onClick={() => buy(listed)}
                    >
                      {wallet === undefined
                        ? "Connect a wallet to buy"
                        : `Buy for ${formatAda(listed.listing.price)} ada`}
                    </button>
                  ) : (
                    <p className="hint">{PROBLEM_TEXT[result.problem]}</p>
                  )}
                </Ticket>
              ))}
            </div>
          )}
        </section>

        {wallet !== undefined && (
          <section aria-labelledby="fund">
            <h2 id="fund">Fund a payment</h2>
            <p className="lead">
              For programs that pay over time. Lock ada once; whoever you choose receives the claim
              right. There is no fee.
            </p>
            <FundForm
              ownAddress={wallet.address}
              busy={busy}
              onFund={(terms) =>
                send("Fund a payment", async (anticipo, current) => {
                  const endTime = current.now + terms.durationMs;
                  const { built } = await anticipo.createFlow({
                    holderAddress: terms.holder,
                    lovelace: terms.lovelace,
                    startTime: current.now,
                    endTime,
                    recoveryTime: endTime + terms.graceMs,
                  });
                  return built;
                })
              }
            />
          </section>
        )}
      </main>

      <footer>
        Test network only. Built on IOG's contracts-library, which is not audited.{" "}
        <a href="https://github.com/walteru/anticipo">Source</a>
      </footer>

      <ActivityBar activity={state.activity} onDismiss={state.dismiss} />
    </>
  );
}

function WalletBox({ state }: { state: AnticipoState }) {
  const { wallet, connecting, connect, disconnect, busy } = state;
  const [options, setOptions] = useState(walletOptions);
  // Extensions may add themselves after the page has loaded.
  useEffect(() => {
    const timer = setTimeout(() => setOptions(walletOptions()), 1000);
    return () => clearTimeout(timer);
  }, []);

  if (wallet !== undefined) {
    return (
      <div className="wallet">
        <span>
          <b>{formatAdaShort(wallet.lovelace)} ada</b>
          <small title={wallet.address}>{shorten(wallet.address)}</small>
        </span>
        <button type="button" disabled={busy} onClick={disconnect}>
          Disconnect
        </button>
      </div>
    );
  }
  if (options.length === 0) {
    return (
      <span className="wallet">
        <a href="https://www.lace.io" target="_blank" rel="noreferrer">
          Install a wallet
        </a>
      </span>
    );
  }
  return (
    <div className="wallet">
      {options.map(({ id, name, icon }) => (
        <button key={id} type="button" disabled={connecting} onClick={() => void connect(id)}>
          {icon !== "" && <img src={icon} alt="" width="18" height="18" />}
          {connecting ? "Connecting…" : `Connect ${name}`}
        </button>
      ))}
    </div>
  );
}
