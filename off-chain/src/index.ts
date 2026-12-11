// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { Anticipo, ProtocolSettings } from "anticipo-off-chain";
//
// Node-only helpers (reading the blueprint from disk, building a wallet from
// environment variables, persisting the Settings deployment) live behind the
// "anticipo-off-chain/node" subpath so they never reach a browser
// bundle.
export * from "./anticipo.js";
export * from "./contract.js";
export * from "./deployment.js";
export * from "./market.js";
export * from "./network.js";
export * from "./settings.js";
