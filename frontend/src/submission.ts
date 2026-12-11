import { TxPlanError } from "@meshsdk/core";

/**
 * Whether a transaction whose `submit()` threw `error` may still reach the
 * chain: the provider may have taken it and failed to say so. Mesh is only
 * sure of the opposite when the error is `REJECTED`. Sending another in its
 * place could pay twice.
 */
export function mayHaveBeenSent(error: unknown): boolean {
  return !(error instanceof TxPlanError && error.code === "REJECTED");
}
