import { FLOW_MIN_LOVELACE } from "anticipo-off-chain";
import { type FormEvent, useId, useState } from "react";

import { formatAda, parseAda } from "./format.js";
import { keyHashOf } from "./wallet.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const UNITS = { minutes: MINUTE, hours: HOUR, days: DAY } as const;
type Unit = keyof typeof UNITS;

/** Longer than the claim window, so there is time left to sell the right. */
const GRACES = [
  ["2 hours", 2 * HOUR],
  ["1 day", DAY],
  ["1 week", 7 * DAY],
  ["30 days", 30 * DAY],
] as const;

const LONGEST = 10 * 365 * DAY;

export type FundTerms = { holder: string; lovelace: bigint; durationMs: number; graceMs: number };

export function FundForm({ ownAddress, busy, onFund }: {
  ownAddress: string;
  busy: boolean;
  onFund: (terms: FundTerms) => Promise<boolean>;
}) {
  const id = useId();
  const [amount, setAmount] = useState("");
  const [holder, setHolder] = useState("");
  const [length, setLength] = useState("10");
  const [unit, setUnit] = useState<Unit>("days");
  const [grace, setGrace] = useState<number>(DAY);
  const [error, setError] = useState<string>();

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const lovelace = parseAda(amount);
    const durationMs = /^\d{1,6}$/.test(length.trim()) ? Number(length) * UNITS[unit] : 0;
    if (lovelace === null || lovelace < FLOW_MIN_LOVELACE) {
      return setError(`The amount must be at least ${formatAda(FLOW_MIN_LOVELACE)} ada.`);
    }
    if (keyHashOf(holder.trim()) === null) {
      return setError("The recipient must be a test network wallet address (addr_test1…).");
    }
    if (durationMs <= 0 || durationMs > LONGEST) {
      return setError("Enter how long it takes to unlock, as a whole number, up to ten years.");
    }
    setError(undefined);
    const sent = await onFund({ holder: holder.trim(), lovelace, durationMs, graceMs: grace });
    if (sent) setAmount("");
  };

  return (
    <form className="fund" onSubmit={(event) => void submit(event)} noValidate>
      <label htmlFor={`${id}-amount`}>Amount (ada)</label>
      <input
        id={`${id}-amount`}
        inputMode="decimal"
        autoComplete="off"
        placeholder="100"
        value={amount}
        onChange={(event) => setAmount(event.target.value)}
      />

      <label htmlFor={`${id}-holder`}>Recipient's address</label>
      <div className="row">
        <input
          id={`${id}-holder`}
          autoComplete="off"
          spellCheck={false}
          placeholder="addr_test1…"
          value={holder}
          onChange={(event) => setHolder(event.target.value)}
        />
        <button type="button" onClick={() => setHolder(ownAddress)}>
          Use mine
        </button>
      </div>

      <label htmlFor={`${id}-length`}>Unlocks evenly over</label>
      <div className="row">
        <input
          id={`${id}-length`}
          inputMode="numeric"
          autoComplete="off"
          value={length}
          onChange={(event) => setLength(event.target.value)}
        />
        <select
          aria-label="Unit of time"
          value={unit}
          onChange={(event) => setUnit(event.target.value as Unit)}
        >
          {Object.keys(UNITS).map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
      </div>

      <label htmlFor={`${id}-grace`}>Time to collect after that</label>
      <select
        id={`${id}-grace`}
        value={grace}
        onChange={(event) => setGrace(Number(event.target.value))}
      >
        {GRACES.map(([name, ms]) => (
          <option key={name} value={ms}>
            {name}
          </option>
        ))}
      </select>
      <p className="hint">
        After that, you may recover whatever was not collected.
      </p>

      {error !== undefined && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <button type="submit" className="primary" disabled={busy}>
        Fund it
      </button>
    </form>
  );
}
