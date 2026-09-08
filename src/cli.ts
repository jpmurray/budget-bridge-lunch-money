#!/usr/bin/env node

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LunchMoneyClientAdapter } from "./api.js";
import { loadConfig } from "./config.js";
import { loadEnvironment } from "./env.js";
import { acquireStateLock } from "./lock.js";
import { loadState, saveState } from "./state.js";
import { syncAll } from "./sync.js";
import type {
  Config,
  LunchMoneyApi,
  SourceConfig,
  SyncOperation,
  SyncOptions,
  SyncState,
  SyncStats,
} from "./types.js";

export interface CliOptions {
  config: string;
  state: string;
  full: boolean;
  dryRun: boolean;
  verbose: boolean;
  help: boolean;
}

export const HELP = `Usage: lmbridge [options]

Copies Shared-tagged transactions from private Lunch Money budgets into Family.
Normal runs use the saved update cursor; --full performs a complete audit.

Options:
  --config PATH  Read configuration from PATH (default: config.json)
  --state PATH   Read and write sync state at PATH (default: .lmbridge-state.json)
  --full         Reconcile all source transactions, including permanent deletes
  --dry-run, -n  Print planned operations without changing Family or state
  --verbose, -v  Print operation details (real runs only)
  --help, -h     Show this help
`;

/** Parse command-line arguments without doing I/O or terminating the process. */
export function parseArguments(argv: string[]): CliOptions {
  let config = "config.json";
  let state = ".lmbridge-state.json";
  let full = false;
  let dryRun = false;
  let verbose = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    switch (argument) {
      case "--help":
      case "-h":
        help = true;
        break;
      case "--full":
        full = true;
        break;
      case "--dry-run":
      case "-n":
        dryRun = true;
        break;
      case "--verbose":
      case "-v":
        verbose = true;
        break;
      case "--config":
      case "--state": {
        const value = argv[index + 1];
        if (!value || value.startsWith("-")) throw new Error(`${argument} needs a path`);
        if (argument === "--config") config = value;
        else state = value;
        index += 1;
        break;
      }
      default:
        throw new Error(`Unknown argument: ${argument}`);
    }
  }

  return { config: resolve(config), state: resolve(state), full, dryRun, verbose, help };
}

function displayValue(value: unknown): string {
  return (
    String(value)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Terminal output must strip control characters.
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 300)
  );
}

function quoted(value: unknown): string {
  return JSON.stringify(displayValue(value));
}

/** Render one operation without exposing credentials or noisy object dumps. */
export function formatOperation(operation: SyncOperation): string {
  const source = displayValue(operation.source);
  if (operation.kind === "create-category") {
    return `${source} ${operation.kind} category=${quoted(operation.category)}`;
  }

  const fields: string[] = [`externalId=${quoted(operation.externalId)}`];
  if (operation.familyId !== undefined) fields.push(`familyId=${displayValue(operation.familyId)}`);
  if (operation.date !== undefined) fields.push(`date=${quoted(operation.date)}`);
  if (operation.payee !== undefined) fields.push(`payee=${quoted(operation.payee)}`);
  if (operation.amount !== undefined) fields.push(`amount=${quoted(operation.amount)}`);
  return `${source} ${operation.kind} ${fields.join(" ")}`;
}

export function formatSummary(stats: SyncStats, dryRun = false): string {
  const prefix = dryRun ? "Dry run" : "Done";
  return (
    `${prefix}: ${stats.created} created, ${stats.adopted} adopted, ${stats.updated} updated, ` +
    `${stats.deleted} deleted, ${stats.unchanged} unchanged, ${stats.categories} categories.`
  );
}

type SyncRunner = (
  family: LunchMoneyApi,
  sources: Array<{ config: SourceConfig; api: LunchMoneyApi }>,
  state: SyncState,
  options: SyncOptions,
) => ReturnType<typeof syncAll>;

export interface CliDependencies {
  loadConfig: (path: string) => Promise<Config>;
  loadState: (path: string) => Promise<SyncState>;
  saveState: (path: string, state: SyncState) => Promise<void>;
  acquireStateLock: (path: string) => Promise<() => Promise<void>>;
  createApi: (token: string) => LunchMoneyApi;
  syncAll: SyncRunner;
}

const dependencies: CliDependencies = {
  loadConfig: async (path) => loadConfig(path, await loadEnvironment(join(dirname(path), ".env"))),
  loadState,
  saveState,
  acquireStateLock,
  createApi: (token) => new LunchMoneyClientAdapter(token),
  syncAll,
};

/** Execute the CLI. Dependencies are injectable so this orchestration is deterministic in tests. */
export async function runCli(
  argv: string[] = process.argv.slice(2),
  injected: Partial<CliDependencies> = {},
): Promise<void> {
  const options = parseArguments(argv);
  if (options.help) {
    console.log(HELP);
    return;
  }

  const deps = { ...dependencies, ...injected };
  const config = await deps.loadConfig(options.config);
  const releaseStateLock = options.dryRun ? undefined : await deps.acquireStateLock(options.state);
  try {
    const state = await deps.loadState(options.state);
    const family = deps.createApi(config.familyToken);
    const sources = config.sources.map((source) => ({
      config: source,
      api: deps.createApi(source.token),
    }));
    const syncOptions: SyncOptions = {
      full: options.full,
      dryRun: options.dryRun,
      sharedTag: config.sharedTag,
      onOperation: (operation) => {
        if (options.dryRun) console.log(`PLAN ${formatOperation(operation)}`);
        else if (options.verbose) console.log(formatOperation(operation));
      },
    };

    if (!options.dryRun) {
      // saveState writes a temporary file and renames it, so every checkpoint is atomic.
      syncOptions.onCheckpoint = (checkpoint) => deps.saveState(options.state, checkpoint);
    }

    const result = await deps.syncAll(family, sources, state, syncOptions);
    if (!options.dryRun) await deps.saveState(options.state, result.state);
    console.log(formatSummary(result.stats, options.dryRun));
  } finally {
    await releaseStateLock?.();
  }
}

export function conciseError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/((?:token|api[-_ ]?key)\s*[:=]\s*["']?)[^\s,"'}]+/gi, "$1[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && resolve(entry) === resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  runCli().catch((error: unknown) => {
    console.error(`lmbridge: ${conciseError(error)}`);
    process.exitCode = 1;
  });
}
