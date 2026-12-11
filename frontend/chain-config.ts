// How the local server reaches the chain, from environment variables. The
// browser only ever sees `kind` and `path`: the server forwards requests under
// `path` to `target`, adding the headers, so API keys stay out of the bundle.

export type ChainKind = "devnet" | "demeter" | "blockfrost" | "koios";

export type ChainConfig = {
  kind: ChainKind;
  /** The network of the deployment to use, as its file is named. */
  network: string;
  /** Where the browser sends its requests. */
  path: string;
  /** Where they go: an origin, and the path that replaces `path`. */
  target: string;
  targetPath: string;
  headers: Record<string, string>;
  /** Values that must never be printed. */
  secrets: string[];
};

export type Env = Record<string, string | undefined>;

export function chainConfig(env: Env): ChainConfig {
  const read = (name: string): string => (env[name] ?? "").trim();
  const network = read("CARDANO_NETWORK") || "preview";

  const indexer = read("INDEXER_URL");
  if (indexer !== "") {
    const url = new URL(indexer);
    return {
      kind: "devnet",
      network: "devnet",
      path: "/chain",
      target: url.origin,
      targetPath: url.pathname.replace(/\/$/, ""),
      headers: {},
      secrets: [],
    };
  }

  if (network !== "preprod" && network !== "preview") {
    throw new Error(`CARDANO_NETWORK must be preprod or preview, not "${network}".`);
  }
  const demeter = read("DEMETER_API_KEY");
  const blockfrost = read("BLOCKFROST_PROJECT_ID");
  const koios = read("KOIOS_TOKEN");
  const secrets = [demeter, blockfrost, koios].filter((secret) => secret !== "");
  const kind =
    read("CHAIN_PROVIDER") || (demeter ? "demeter" : blockfrost ? "blockfrost" : "koios");

  switch (kind) {
    case "demeter":
      if (!demeter) throw new Error("CHAIN_PROVIDER=demeter needs DEMETER_API_KEY.");
      return {
        kind,
        network,
        path: "/chain",
        target: `https://${demeter}.cardano-${network}.blockfrost-m1.demeter.run`,
        targetPath: "/api/v0",
        headers: {},
        secrets,
      };
    case "blockfrost":
      if (!blockfrost) throw new Error("CHAIN_PROVIDER=blockfrost needs BLOCKFROST_PROJECT_ID.");
      return {
        kind,
        network,
        path: "/chain",
        target: `https://cardano-${network}.blockfrost.io`,
        targetPath: "/api/v0",
        headers: { project_id: blockfrost },
        secrets,
      };
    case "koios":
      return {
        kind,
        network,
        path: "/koios",
        target: `https://${network}.koios.rest`,
        targetPath: "/api/v1",
        // Mesh's Koios client sends "Bearer undefined" of its own.
        headers: koios ? { authorization: `Bearer ${koios}` } : { authorization: "" },
        secrets,
      };
    default:
      throw new Error(`CHAIN_PROVIDER must be demeter, blockfrost or koios, not "${kind}".`);
  }
}

/** `text` without any secret value in it. */
export function redact(text: string, secrets: readonly string[]): string {
  return secrets.reduce((clean, secret) => clean.replaceAll(secret, "<redacted>"), text);
}
