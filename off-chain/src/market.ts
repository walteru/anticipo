import { requiredRemainder } from "@contracts-library/meshjs";

import {
  type AnticipoParams,
  type Flow,
  FLOW_MIN_LOVELACE,
  type ListedRight,
} from "./anticipo.js";

// What a screen shows about flows and listings, computed from chain data.

/** Lovelace a claim at `now` (POSIX ms) would collect from `flow`. */
export function claimableAt(flow: Flow, now: number): bigint {
  const [ada] = requiredRemainder(flow.datum, now);
  if (ada === undefined) return flow.balance;
  // A partial claim leaves an output behind, and an output needs a minimum.
  const stays = ada.total > FLOW_MIN_LOVELACE ? ada.total : FLOW_MIN_LOVELACE;
  return flow.balance > stays ? flow.balance - stays : 0n;
}

/** What stops a listing from being bought; the sale script would refuse it. */
export type ListingProblem =
  /** Purchases are paused in Settings. */
  | "paused"
  /** No live flow holds what the listing promises. */
  | "unbacked"
  /** The claim window before the flow's recovery time has started. */
  | "too-late"
  /** The price does not cover the fee. */
  | "bad-price";

export type ListingCheck =
  | { ok: true; backing: Flow }
  | { ok: false; problem: ListingProblem; backing?: Flow };

/** Whether `listed` can be bought at `now`: the purchase rules of ../../spec/anticipo.md. */
export function checkListing(
  { listing }: ListedRight,
  flows: readonly Flow[],
  params: Pick<AnticipoParams, "feeLovelace" | "claimWindowMs">,
  state: { now: number; paused: boolean },
): ListingCheck {
  const latest = listing.recoveryTime - params.claimWindowMs;
  const backing = flows.find(
    ({ rightName, balance, datum }) =>
      rightName === listing.rightName &&
      datum.endTime === listing.endTime &&
      datum.recoveryTime === listing.recoveryTime &&
      balance >= listing.minBalance,
  );
  if (backing === undefined || listing.minBalance <= 0n || listing.endTime > latest) {
    return { ok: false, problem: "unbacked" };
  }
  if (listing.price <= params.feeLovelace) return { ok: false, problem: "bad-price", backing };
  // One second short of the limit, as `Anticipo.purchaseDeadline`.
  if (state.now >= latest - 1000) return { ok: false, problem: "too-late", backing };
  if (state.paused) return { ok: false, problem: "paused", backing };
  return { ok: true, backing };
}
