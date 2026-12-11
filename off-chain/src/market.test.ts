import { mConStr0, mConStr1, serializeData, type UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { Anticipo, type Flow, type ListedRight } from "./anticipo.js";
import { hasBundledBlueprint } from "./contract.js";
import { checkListing, claimableAt } from "./market.js";

const ADA = 1_000_000n;
const START = 1_000_000;
const END = 1_100_000;
const RECOVERY = 2_000_000;
const PARAMS = { feeLovelace: 1_500_000n, claimWindowMs: 200_000 };
const RIGHT = "cd".repeat(32);

function flow(balance: bigint, overrides: Partial<Flow["datum"]> = {}): Flow {
  return {
    utxo: {} as UTxO,
    rightName: RIGHT,
    balance,
    datum: {
      beneficiary: { kind: "script", hash: "aa".repeat(28) },
      locker: { kind: "key", hash: "bb".repeat(28) },
      vesting: [
        { policyId: "", assetName: "", total: 100n * ADA },
        { policyId: "aa".repeat(28), assetName: RIGHT, total: 0n },
      ],
      startTime: START,
      endTime: END,
      recoveryTime: RECOVERY,
      ...overrides,
    },
  };
}

const listed: ListedRight = {
  utxo: {} as UTxO,
  listing: {
    sellerAddress: "",
    rightName: RIGHT,
    price: 48n * ADA,
    minBalance: 60n * ADA,
    endTime: END,
    recoveryTime: RECOVERY,
  },
};

describe("claimableAt", () => {
  it("follows the schedule", () => {
    expect(claimableAt(flow(100n * ADA), START)).toBe(0n);
    // 40 of the 100 s have passed.
    expect(claimableAt(flow(100n * ADA), START + 40_000)).toBe(40n * ADA);
    // 30 ada of those 40 were collected already.
    expect(claimableAt(flow(70n * ADA), START + 40_000)).toBe(10n * ADA);
  });

  it("leaves the minimum of an output until the end, then everything", () => {
    expect(claimableAt(flow(5n * ADA), END - 1_000)).toBe(3n * ADA);
    expect(claimableAt(flow(2n * ADA), END - 1_000)).toBe(0n);
    expect(claimableAt(flow(2n * ADA), END)).toBe(2n * ADA);
  });
});

describe("checkListing", () => {
  const now = { now: START, paused: false };

  it("accepts a listing its flow backs", () => {
    const backing = flow(60n * ADA);
    expect(checkListing(listed, [backing], PARAMS, now)).toEqual({ ok: true, backing });
  });

  it("refuses what the sale script would refuse", () => {
    const problem = (
      flows: Flow[],
      state: { now: number; paused: boolean } = now,
      terms: Partial<ListedRight["listing"]> = {},
      params = PARAMS,
    ): string | undefined => {
      const check = checkListing(
        { ...listed, listing: { ...listed.listing, ...terms } },
        flows,
        params,
        state,
      );
      return check.ok ? undefined : check.problem;
    };
    const good = flow(60n * ADA);
    expect(problem([])).toBe("unbacked");
    expect(problem([flow(60n * ADA - 1n)])).toBe("unbacked");
    expect(problem([flow(60n * ADA, { endTime: END + 1 })])).toBe("unbacked");
    expect(problem([flow(60n * ADA, { recoveryTime: RECOVERY + 1 })])).toBe("unbacked");
    expect(problem([{ ...good, rightName: "ef".repeat(32) }])).toBe("unbacked");
    expect(problem([good], now, { minBalance: 0n })).toBe("unbacked");
    expect(problem([good], now, {}, { ...PARAMS, claimWindowMs: 900_001 })).toBe("unbacked");
    expect(problem([good], now, { price: 1_500_000n })).toBe("bad-price");
    expect(problem([good], { now: 1_799_000, paused: false })).toBe("too-late");
    expect(problem([good], { now: 1_798_999, paused: false })).toBeUndefined();
    expect(problem([good], { now: START, paused: true })).toBe("paused");
  });
});

(hasBundledBlueprint() ? describe : describe.skip)("fetchListings", () => {
  it("skips what anyone may have left at the sale address", async () => {
    let utxos: UTxO[] = [];
    const anticipo = new Anticipo({
      provider: { fetchAddressUTxOs: async () => utxos } as never,
      wallet: undefined as never,
      network: "preprod",
      networkId: 0,
      params: { ...PARAMS, treasuryKeyHash: "dd".repeat(28) },
      settings: { policyId: "ee".repeat(28), tokenName: "00", address: "" },
    });
    const none = mConStr1([]);
    const datum = (credential: object): string =>
      serializeData(mConStr0([mConStr0([credential as never, none]), RIGHT, 48, 60, END, RECOVERY]));
    const utxo = (plutusData: string | undefined, unit: string): UTxO => ({
      input: { txHash: "ab".repeat(32), outputIndex: 0 },
      output: {
        address: anticipo.saleAddress,
        amount: [
          { unit: "lovelace", quantity: "2500000" },
          { unit, quantity: "1" },
        ],
        plutusData,
      },
    });
    const key = datum(mConStr0(["cc".repeat(28)]));
    const script = datum(mConStr1(["cc".repeat(28)]));
    utxos = [
      utxo(undefined, anticipo.rightUnit(RIGHT)),
      utxo(serializeData(mConStr0([])), anticipo.rightUnit(RIGHT)),
      utxo(key, anticipo.rightUnit("ef".repeat(32))),
      utxo(script, anticipo.rightUnit(RIGHT)),
      utxo(key, anticipo.rightUnit(RIGHT)),
    ];
    const listings = await anticipo.fetchListings();
    expect(listings.map((l) => l.utxo)).toEqual([utxos[4]]);
    expect(listings[0]?.listing.price).toBe(48n);
    expect(await anticipo.findListing(RIGHT)).toEqual(listings[0]);
  });
});
