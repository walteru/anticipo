import {
  claimableAt,
  type Flow,
  type ListingProblem,
  MIN_PROCEEDS_LOVELACE,
} from "anticipo-off-chain";
import { type ReactNode, useId, useState } from "react";

import { formatAda, formatAdaShort, formatDate, formatDistance, parseAda, shorten } from "./format.js";

export const PROBLEM_TEXT: Record<ListingProblem, string> = {
  paused: "Purchases are paused for now.",
  unbacked: "The payment behind this listing no longer holds what it promises.",
  "too-late": "It is too late to buy this right.",
  "bad-price": "The price does not cover the fee.",
};

/** A claim right, drawn as the ticket it is: what it pays above, what it takes below. */
export function Ticket(props: {
  flow: Flow | undefined;
  now: number;
  price?: bigint;
  /** What the sale guarantees can be collected once the payment ends. */
  guaranteed?: bigint;
  badge?: string;
  children: ReactNode;
}) {
  const { flow, now, price, guaranteed, badge, children } = props;
  return (
    <article className="ticket">
      <div className="face">
        {badge !== undefined && <span className="badge">{badge}</span>}
        {flow === undefined ? (
          <p>No payment backs this right any more.</p>
        ) : (
          <Face flow={flow} now={now} price={price} guaranteed={guaranteed} />
        )}
      </div>
      <div className="stub">{children}</div>
    </article>
  );
}

function Face({ flow, now, price, guaranteed }: {
  flow: Flow;
  now: number;
  price?: bigint;
  guaranteed?: bigint;
}) {
  const { startTime, endTime, recoveryTime } = flow.datum;
  const elapsed = Math.min(1, Math.max(0, (now - startTime) / (endTime - startTime)));
  return (
    <>
      <div className="amounts">
        <p>
          <span>Still to collect</span>
          <b>{formatAdaShort(flow.balance)} ada</b>
        </p>
        {price !== undefined && (
          <p>
            <span>Price</span>
            <b>{formatAda(price)} ada</b>
          </p>
        )}
      </div>
      <div
        className="progress"
        role="progressbar"
        aria-label="Payment unlocked"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.floor(elapsed * 100)}
      >
        <div style={{ width: `${elapsed * 100}%` }} />
      </div>
      <dl>
        <dt>Available now (estimate)</dt>
        <dd>{formatAdaShort(claimableAt(flow, now))} ada</dd>
        <dt>Fully unlocked</dt>
        <dd title={formatDistance(endTime, now)}>{formatDate(endTime)}</dd>
        <dt>Collect before</dt>
        <dd title={formatDistance(recoveryTime, now)}>{formatDate(recoveryTime)}</dd>
        {guaranteed !== undefined && (
          <>
            <dt>Guaranteed</dt>
            <dd>
              {formatAda(guaranteed)} ada, from {formatDate(endTime)}
            </dd>
          </>
        )}
        <dt>Claim right</dt>
        <dd>
          <code title={flow.rightName}>{shorten(flow.rightName, 8, 6)}</code>
        </dd>
      </dl>
      {now >= recoveryTime && (
        <p className="hint">Past its date: whoever funded it may take back what is left.</p>
      )}
    </>
  );
}

export function SellForm({ fee, ready, tooLate, busy, onSell }: {
  fee: bigint;
  ready: bigint;
  tooLate: boolean;
  busy: boolean;
  onSell: (price: bigint) => void;
}) {
  const [text, setText] = useState("");
  const id = useId();
  const least = fee + MIN_PROCEEDS_LOVELACE;
  const price = parseAda(text);
  const valid = price !== null && price >= least;
  if (tooLate) return <p className="hint">Too close to its date to be sold.</p>;
  return (
    <form
      className="sell"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) onSell(price);
      }}
    >
      <label htmlFor={id}>Sell it for (ada)</label>
      <div className="row">
        <input
          id={id}
          inputMode="decimal"
          autoComplete="off"
          placeholder={`${formatAda(least)} or more`}
          value={text}
          aria-describedby={`${id}-hint`}
          aria-invalid={text !== "" && !valid}
          onChange={(event) => setText(event.target.value)}
        />
        <button type="submit" disabled={busy || !valid}>
          Put up for sale
        </button>
      </div>
      <p className="hint" id={`${id}-hint`}>
        {text !== "" && !valid
          ? `Enter an amount in ada, at least ${formatAda(least)}.`
          : valid
            ? `You get ${formatAda(price - fee)} ada; the fee is ${formatAda(fee)}.`
            : `The fee is ${formatAda(fee)} ada, only if it sells.`}
        {ready > 0n && " Collect what is available first, or it goes to the buyer."}
      </p>
    </form>
  );
}
