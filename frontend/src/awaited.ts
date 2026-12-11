/**
 * A claim right whose purchase the chain has confirmed, which the buyer's wallet
 * may not show yet: wallets can take minutes to catch up with the chain. Only a
 * confirmed purchase starts a wait; an uncertain one keeps the activity bar's notice.
 */
export type AwaitedRight = { rightName: string; address: string; since: number };

/** After this long, stop waiting and show the wallet as it is. */
export const AWAIT_MS = 10 * 60_000;

/** The right still to wait for, if any: the same account, not shown yet, not for too long. */
export function stillAwaited(
  awaited: AwaitedRight | undefined,
  wallet: { address: string; rights: string[] } | undefined,
  now: number,
): AwaitedRight | undefined {
  if (awaited === undefined || wallet === undefined) return undefined;
  if (wallet.address !== awaited.address) return undefined;
  if (wallet.rights.includes(awaited.rightName)) return undefined;
  if (now - awaited.since > AWAIT_MS) return undefined;
  return awaited;
}
