#!/usr/bin/env node
import { resolve } from "node:path";
import { LunchMoneyClientAdapter } from "./api.js";
import { loadConfig } from "./config.js";
import { loadState, saveState } from "./state.js";
import { syncAll } from "./sync.js";

function usage(): never {
  console.log(`Usage: lmshare [--config PATH] [--state PATH] [--full]

Copies Shared-tagged transactions from private Lunch Money budgets into Family.
Normal runs use the saved update cursor; --full performs a complete audit.`);
  process.exit(0);
}

function argumentsFrom(argv: string[]) {
  let config = "config.json";
  let state = ".lmshare-state.json";
  let full = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") usage();
    if (argument === "--full") {
      full = true;
      continue;
    }
    if (argument === "--config" || argument === "--state") {
      const value = argv[index + 1];
      if (!value) throw new Error(`${argument} needs a path`);
      if (argument === "--config") config = value;
      else state = value;
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${argument}`);
  }
  return { config: resolve(config), state: resolve(state), full };
}

async function main() {
  const options = argumentsFrom(process.argv.slice(2));
  const config = await loadConfig(options.config);
  const state = await loadState(options.state);
  const family = new LunchMoneyClientAdapter(config.familyToken);
  const sources = config.sources.map((source) => ({
    config: source,
    api: new LunchMoneyClientAdapter(source.token),
  }));
  const result = await syncAll(family, sources, state, {
    full: options.full,
    sharedTag: config.sharedTag,
  });
  await saveState(options.state, result.state);
  const { created, updated, deleted, unchanged } = result.stats;
  console.log(`Done: ${created} created, ${updated} updated, ${deleted} deleted, ${unchanged} unchanged.`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`lmshare: ${message}`);
  process.exitCode = 1;
});
