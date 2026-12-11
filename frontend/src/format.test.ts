import { describe, expect, it } from "vitest";

import { formatAda, formatAdaShort, formatDistance, parseAda } from "./format.js";

describe("ada amounts", () => {
  it("are shown exactly", () => {
    expect(formatAda(1_500_000n)).toBe("1.5");
    expect(formatAda(1_234_000_001n)).toBe("1,234.000001");
    expect(formatAda(0n)).toBe("0");
    expect(formatAdaShort(1_239_999n)).toBe("1.23");
  });

  it("are read exactly, or not at all", () => {
    expect(parseAda("48")).toBe(48_000_000n);
    expect(parseAda(" 0.1 ")).toBe(100_000n);
    expect(parseAda("1.000001")).toBe(1_000_001n);
    for (const bad of ["", "-1", "1,5", "1.0000001", "1e3", "ada", "."]) {
      expect(parseAda(bad), bad).toBeNull();
    }
  });
});

it("tells how far a time is", () => {
  expect(formatDistance(3 * 86_400_000, 0)).toBe("in 3 days");
  expect(formatDistance(0, 60_000)).toBe("1 minute ago");
  expect(formatDistance(59_000, 0)).toBe("in under a minute");
});
