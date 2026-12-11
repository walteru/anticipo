import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { createLogger, loadEnv, type Logger, type ProxyOptions } from "vite";
import { defineConfig } from "vitest/config";

import { chainConfig, type ChainConfig, type Env, redact } from "./chain-config.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const offChain = resolve(here, "../off-chain");
const modules = (path: string): string => resolve(here, "node_modules", path);

/** The environment, then this component's files, the off-chain's and the shared ../.env. */
function readEnv(mode: string): Env {
  const env: Env = {};
  for (const dir of [here, offChain, resolve(here, "..")]) {
    for (const [name, value] of Object.entries(loadEnv(mode, dir, ""))) {
      if (value.trim() !== "") env[name] ??= value;
    }
  }
  return env;
}

function readDeployment(chain: ChainConfig, env: Env): unknown {
  const dir = resolve(offChain, env.DEPLOYMENTS_DIR ?? "deployments");
  const path = resolve(dir, `${chain.network}.json`);
  if (!existsSync(path)) {
    throw new Error(
      `Anticipo is not deployed on ${chain.network}: there is no ${path}. ` +
        "Run `just -f off-chain/Justfile deploy` first.",
    );
  }
  return JSON.parse(readFileSync(path, "utf-8"));
}

function proxyFor(chain: ChainConfig): Record<string, ProxyOptions> {
  return {
    [chain.path]: {
      target: chain.target,
      changeOrigin: true,
      rewrite: (path) => chain.targetPath + path.slice(chain.path.length),
      configure: (proxy) => {
        proxy.on("proxyReq", (request) => {
          for (const [name, value] of Object.entries(chain.headers)) {
            if (value === "") request.removeHeader(name);
            else request.setHeader(name, value);
          }
        });
      },
    },
  };
}

/** Vite logs failed requests with their target, whose hostname may carry a key. */
function quietLogger(secrets: readonly string[]): Logger {
  const logger = createLogger();
  const { error, warn } = logger;
  logger.error = (message) => error(redact(message, secrets));
  logger.warn = (message, options) => warn(redact(message, secrets), options);
  return logger;
}

export default defineConfig(({ command, mode }) => {
  if (mode === "test") return {};
  const env = readEnv(mode);
  // A devnet is for serving against; what gets built is for a public network.
  if (command === "build") delete env.INDEXER_URL;
  const chain = chainConfig(env);
  const proxy = proxyFor(chain);
  return {
    plugins: [react()],
    customLogger: quietLogger(chain.secrets),
    define: {
      global: "globalThis",
      __APP_CONFIG__: JSON.stringify({
        kind: chain.kind,
        path: chain.path,
        deployment: readDeployment(chain, env),
      }),
    },
    resolve: {
      // The linked off-chain library must use this component's copy.
      dedupe: ["@meshsdk/core"],
      // Mesh imports Node's built-in modules.
      alias: [
        { find: /^buffer\/?$/, replacement: modules("buffer/index.js") },
        { find: /^crypto$/, replacement: modules("crypto-browserify/index.js") },
        { find: /^events$/, replacement: modules("events/events.js") },
        { find: /^stream$/, replacement: modules("stream-browserify/index.js") },
        { find: /^util$/, replacement: modules("util/util.js") },
      ],
    },
    server: { proxy, fs: { allow: [here, resolve(offChain, "dist"), resolve(offChain, "node_modules")] } },
    preview: { proxy },
    // Mesh and its script evaluator are large; the app loads them after the shell.
    build: { target: "es2022", chunkSizeWarningLimit: 4000 },
  };
});
