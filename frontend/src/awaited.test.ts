import { expect, it } from "vitest";

import { AWAIT_MS, type AwaitedRight, stillAwaited } from "./awaited.js";

const bought: AwaitedRight = { rightName: "4014f2fb", address: "addr_test1buyer", since: 0 };
const buyer = (rights: string[]) => ({ address: "addr_test1buyer", rights });

it("waits while the wallet lags behind the chain, and stops once it shows the right", () => {
  // The wallet keeps answering with what it held before the purchase.
  for (const at of [6_000, 30_000, 60_000, 180_000]) {
    expect(stillAwaited(bought, buyer([]), at), `at ${at} ms`).toBe(bought);
    expect(stillAwaited(bought, buyer(["another"]), at)).toBe(bought);
  }
  expect(stillAwaited(bought, buyer(["4014f2fb"]), 200_000)).toBeUndefined();
});

it("stops for good once the account changes, even after switching back", () => {
  // The page keeps what this returns, so a dropped wait is not restored.
  let state = stillAwaited(bought, buyer([]), 1_000);
  state = stillAwaited(state, { address: "addr_test1seller", rights: [] }, 2_000);
  expect(state).toBeUndefined();
  expect(stillAwaited(state, buyer([]), 3_000)).toBeUndefined();
});

it("does not wait for another account, a disconnected wallet or for ever", () => {
  expect(stillAwaited(bought, { address: "addr_test1seller", rights: [] }, 1_000)).toBeUndefined();
  expect(stillAwaited(bought, undefined, 1_000)).toBeUndefined();
  expect(stillAwaited(bought, buyer([]), AWAIT_MS)).toBe(bought);
  expect(stillAwaited(bought, buyer([]), AWAIT_MS + 1)).toBeUndefined();
  expect(stillAwaited(undefined, buyer([]), 1_000)).toBeUndefined();
});
