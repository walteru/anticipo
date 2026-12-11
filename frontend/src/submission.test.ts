import { TxPlanError } from "@meshsdk/core";
import { expect, it } from "vitest";

import { mayHaveBeenSent } from "./submission.js";

it("takes nothing but a rejection as proof that a transaction was not sent", () => {
  expect(mayHaveBeenSent(new TxPlanError("REJECTED", "rejected", { details: {} }))).toBe(false);
  for (const reason of ["refused", "rateLimited", "unauthorized", "unavailable", "unknown"] as const) {
    const failed = new TxPlanError("SUBMIT_FAILED", "failed", { details: { reason } });
    expect(mayHaveBeenSent(failed), reason).toBe(true);
  }
  expect(mayHaveBeenSent(new Error("connection lost"))).toBe(true);
});
