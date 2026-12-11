const LOVELACE = 1_000_000n;

/** Lovelace as ada, with as many decimals as it needs: 1500000n is "1.5". */
export function formatAda(lovelace: bigint): string {
  const sign = lovelace < 0n ? "-" : "";
  const value = lovelace < 0n ? -lovelace : lovelace;
  const whole = (value / LOVELACE).toLocaleString("en-US");
  const decimals = (value % LOVELACE).toString().padStart(6, "0").replace(/0+$/, "");
  return sign + (decimals === "" ? whole : `${whole}.${decimals}`);
}

/** Ada to two decimals, rounded down, for amounts that keep changing. */
export function formatAdaShort(lovelace: bigint): string {
  return formatAda(lovelace - (lovelace % 10_000n));
}

/** An amount typed in ada as lovelace, or null if it is not one. */
export function parseAda(text: string): bigint | null {
  const match = /^(\d{1,11})(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (match === null) return null;
  return BigInt(match[1]!) * LOVELACE + BigInt((match[2] ?? "").padEnd(6, "0"));
}

export function formatDate(time: number): string {
  return new Date(time).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** How far `time` is from `now`, roughly: "in 3 days", "5 minutes ago". */
export function formatDistance(time: number, now: number): string {
  const units = [
    ["day", 86_400_000],
    ["hour", 3_600_000],
    ["minute", 60_000],
  ] as const;
  const distance = Math.abs(time - now);
  const [name, size] = units.find(([, ms]) => distance >= ms) ?? ["minute", 60_000];
  const count = Math.floor(distance / size);
  const amount = count === 0 ? "under a minute" : `${count} ${name}${count === 1 ? "" : "s"}`;
  return time >= now ? `in ${amount}` : `${amount} ago`;
}

export function shorten(text: string, head = 12, tail = 6): string {
  return text.length <= head + tail + 1 ? text : `${text.slice(0, head)}…${text.slice(-tail)}`;
}
