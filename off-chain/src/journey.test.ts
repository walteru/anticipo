import type { BuiltTx } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { send, type Session } from "./journey.js";

describe("send", () => {
  it("records a transaction before it leaves, so a failure cannot lose it", async () => {
    const order: string[] = [];
    const built = {
      txHash: "ab",
      sign: async () => void order.push("sign"),
      submit: async () => {
        order.push("submit");
        throw new Error("connection lost");
      },
    } as unknown as BuiltTx;
    await expect(
      send({} as Session, "issuer", "settings", built, () => order.push("record")),
    ).rejects.toThrow("connection lost");
    expect(order).toEqual(["sign", "record", "submit"]);
  });
});
