import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { afterEach } from "node:test";
import { promisify } from "node:util";

import {
  conciseError,
  formatOperation,
  formatSummary,
  parseArguments,
  runCli,
} from "../src/cli.js";
import type { Config, LunchMoneyApi, SyncState, SyncStats } from "../src/types.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "lunchmoney-cli-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

test("parses paths and all switches", () => {
  assert.deepEqual(parseArguments([]), {
    config: resolve("config.json"),
    state: resolve(".lmbridge-state.json"),
    full: false,
    dryRun: false,
    verbose: false,
    help: false,
  });
  assert.deepEqual(
    parseArguments([
      "--config",
      "settings/config.json",
      "--state",
      "tmp/state.json",
      "--full",
      "-n",
      "-v",
      "-h",
    ]),
    {
      config: resolve("settings/config.json"),
      state: resolve("tmp/state.json"),
      full: true,
      dryRun: true,
      verbose: true,
      help: true,
    },
  );
});

test("rejects unknown switches and missing option paths", () => {
  assert.throws(() => parseArguments(["--wat"]), /Unknown argument: --wat/);
  assert.throws(() => parseArguments(["--config"]), /--config needs a path/);
  assert.throws(() => parseArguments(["--state", "--full"]), /--state needs a path/);
});

test("formats transaction and category operations without object dumps", () => {
  assert.equal(
    formatOperation({
      kind: "update",
      source: "partner1",
      externalId: "lmbridge:10:7",
      familyId: 42,
      date: "2026-01-02",
      payee: "Coffee\nShop",
      amount: "12.30",
    }),
    'partner1 update externalId="lmbridge:10:7" familyId=42 date="2026-01-02" payee="Coffee Shop" amount="12.30"',
  );
  assert.equal(
    formatOperation({ kind: "create-category", source: "partner2", category: "Bills > Rent" }),
    'partner2 create-category category="Bills > Rent"',
  );
});

test("dry-run prints operations and never checkpoints or saves state", async () => {
  const output: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    const state: SyncState = { version: 1, sources: {} };
    const config: Config = {
      familyToken: "family-secret",
      sharedTag: "Shared",
      sources: [{ name: "partner1", token: "source-secret", familyAccountId: 7 }],
    };
    let saves = 0;
    let callbackWasSet = true;
    const stats: SyncStats = {
      created: 1,
      adopted: 0,
      updated: 0,
      deleted: 0,
      unchanged: 0,
      categories: 0,
    };
    await runCli(["--dry-run"], {
      loadConfig: async () => config,
      loadState: async () => state,
      saveState: async () => {
        saves += 1;
      },
      acquireStateLock: async () => {
        throw new Error("dry-run must not acquire a state lock");
      },
      createApi: () => ({}) as LunchMoneyApi,
      syncAll: async (_family, _sources, _state, options) => {
        callbackWasSet = options.onCheckpoint !== undefined;
        options.onOperation?.({
          kind: "create",
          source: "partner1",
          externalId: "lmbridge:10:7",
          date: "2026-01-02",
          payee: "Shop",
          amount: 2,
        });
        return { state, stats };
      },
    });
    assert.equal(saves, 0);
    assert.equal(callbackWasSet, false);
    assert.match(output[0] ?? "", /^PLAN partner1 create /);
    assert.match(output.at(-1) ?? "", /^Dry run: 1 created/);
  } finally {
    console.log = originalLog;
  }
});

test("help does not load configuration or acquire a state lock", async () => {
  const output: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => output.push(args.join(" "));
  try {
    await runCli(["--help"], {
      loadConfig: async () => {
        throw new Error("help must not load config");
      },
      acquireStateLock: async () => {
        throw new Error("help must not acquire a state lock");
      },
    });
    assert.match(output[0] ?? "", /Usage: lmbridge/);
  } finally {
    console.log = originalLog;
  }
});

test("absolute custom config loads its adjacent dotenv file and ignores shell values", async () => {
  const directory = await temporaryDirectory();
  const configPath = join(directory, "custom", "config.json");
  await mkdir(join(directory, "custom"), { recursive: true });
  await writeFile(
    configPath,
    JSON.stringify({
      familyTokenEnv: "LM_TEST_FAMILY_TOKEN",
      sharedTagEnv: "LM_TEST_SHARED_TAG",
      sources: [
        {
          name: "partner1",
          tokenEnv: "LM_TEST_PARTNER_TOKEN",
          familyAccountIdEnv: "LM_TEST_PARTNER_ACCOUNT_ID",
        },
      ],
    }),
  );
  await writeFile(
    join(directory, "custom", ".env"),
    "LM_TEST_FAMILY_TOKEN=family-from-file\nLM_TEST_SHARED_TAG=Shared\n" +
      "LM_TEST_PARTNER_TOKEN=partner-from-file\nLM_TEST_PARTNER_ACCOUNT_ID=7\n",
  );

  const keys = [
    "LM_TEST_FAMILY_TOKEN",
    "LM_TEST_SHARED_TAG",
    "LM_TEST_PARTNER_TOKEN",
    "LM_TEST_PARTNER_ACCOUNT_ID",
  ];
  const originals = keys.map((key) => process.env[key]);
  process.env.LM_TEST_FAMILY_TOKEN = "family-from-shell";
  process.env.LM_TEST_SHARED_TAG = "Wrong shell tag";
  process.env.LM_TEST_PARTNER_TOKEN = "partner-from-shell";
  process.env.LM_TEST_PARTNER_ACCOUNT_ID = "999";
  try {
    let received: { sharedTag: string | undefined; sources: Config["sources"] } | undefined;
    const createdTokens: string[] = [];
    const state: SyncState = { version: 1, sources: {} };
    const stats: SyncStats = {
      created: 0,
      adopted: 0,
      updated: 0,
      deleted: 0,
      unchanged: 0,
      categories: 0,
    };
    await runCli(["--config", configPath, "--dry-run"], {
      loadState: async () => state,
      createApi: (token) => {
        createdTokens.push(token);
        return {} as LunchMoneyApi;
      },
      syncAll: async (_family, sources, _state, _options) => {
        received = {
          sharedTag: _options.sharedTag,
          sources: sources.map(({ config }) => config),
        };
        return { state, stats };
      },
    });
    assert.deepEqual(createdTokens, ["family-from-file", "partner-from-file"]);
    assert.deepEqual(received, {
      sharedTag: "Shared",
      sources: [{ name: "partner1", token: "partner-from-file", familyAccountId: 7 }],
    });
  } finally {
    for (const [index, key] of keys.entries()) {
      const original = originals[index];
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  }
});

test("missing dotenv values fail before lock, state, or API side effects", async () => {
  const directory = await temporaryDirectory();
  const configPath = join(directory, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      familyTokenEnv: "LM_TEST_MISSING_FAMILY_TOKEN",
      sharedTagEnv: "LM_TEST_SHARED_TAG",
      sources: [
        {
          name: "partner1",
          tokenEnv: "LM_TEST_PARTNER_TOKEN",
          familyAccountIdEnv: "LM_TEST_PARTNER_ACCOUNT_ID",
        },
      ],
    }),
  );
  await writeFile(
    join(directory, ".env"),
    "LM_TEST_SHARED_TAG=Shared\nLM_TEST_PARTNER_TOKEN=partner-from-file\n" +
      "LM_TEST_PARTNER_ACCOUNT_ID=7\n",
  );

  const key = "LM_TEST_MISSING_FAMILY_TOKEN";
  const original = process.env[key];
  process.env[key] = "must-not-be-used";
  let sideEffects = 0;
  try {
    await assert.rejects(
      runCli(["--config", configPath], {
        acquireStateLock: async () => {
          sideEffects += 1;
          throw new Error("lock must not be acquired");
        },
        loadState: async () => {
          sideEffects += 1;
          throw new Error("state must not be loaded");
        },
        createApi: () => {
          sideEffects += 1;
          throw new Error("API must not be created");
        },
        syncAll: async () => {
          sideEffects += 1;
          throw new Error("sync must not run");
        },
        saveState: async () => {
          sideEffects += 1;
        },
      }),
      /missing or empty/,
    );
    assert.equal(sideEffects, 0);
  } finally {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
});

test("a missing dotenv file fails before lock, state, or API side effects", async () => {
  const directory = await temporaryDirectory();
  const configPath = join(directory, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      familyTokenEnv: "LM_TEST_FAMILY_TOKEN",
      sharedTagEnv: "LM_TEST_SHARED_TAG",
      sources: [
        {
          name: "partner1",
          tokenEnv: "LM_TEST_PARTNER_TOKEN",
          familyAccountIdEnv: "LM_TEST_PARTNER_ACCOUNT_ID",
        },
      ],
    }),
  );

  let sideEffects = 0;
  await assert.rejects(
    runCli(["--config", configPath], {
      acquireStateLock: async () => {
        sideEffects += 1;
        throw new Error("lock must not be acquired");
      },
      loadState: async () => {
        sideEffects += 1;
        throw new Error("state must not be loaded");
      },
      createApi: () => {
        sideEffects += 1;
        throw new Error("API must not be created");
      },
      syncAll: async () => {
        sideEffects += 1;
        throw new Error("sync must not run");
      },
      saveState: async () => {
        sideEffects += 1;
      },
    }),
    /Unable to read environment file.*\.env/,
  );
  assert.equal(sideEffects, 0);
});

test("summary includes every statistic", () => {
  assert.equal(
    formatSummary({ created: 1, adopted: 2, updated: 3, deleted: 4, unchanged: 5, categories: 6 }),
    "Done: 1 created, 2 adopted, 3 updated, 4 deleted, 5 unchanged, 6 categories.",
  );
});

test("concise errors redact credentials and stack-like line breaks", () => {
  const message = conciseError(
    new Error("request failed\nAuthorization: Bearer super-secret-token"),
  );
  assert.equal(message, "request failed Authorization: Bearer [redacted]");
  assert.doesNotMatch(message, /super-secret-token/);
});

test("built CLI shows help without loading configuration", async () => {
  const run = promisify(execFile);
  const result = await run(process.execPath, ["dist/src/cli.js", "--help"], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  assert.match(result.stdout, /Usage: lmbridge/);
  assert.equal(result.stderr, "");
});

test("built CLI rejects unknown options concisely", async () => {
  const run = promisify(execFile);
  await assert.rejects(
    run(process.execPath, ["dist/src/cli.js", "--not-a-real-option"], {
      cwd: process.cwd(),
      encoding: "utf8",
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      const childError = error as Error & { code?: number; stderr?: string };
      assert.equal(childError.code, 1);
      assert.match(childError.stderr ?? "", /lmbridge: Unknown argument: --not-a-real-option/);
      assert.doesNotMatch(childError.stderr ?? "", / at |Stack|\.js:\d+/);
      return true;
    },
  );
});

test("real runs persist progressive checkpoints but not a failed final state", async () => {
  const state: SyncState = { version: 1, sources: {} };
  const config: Config = {
    familyToken: "family-secret",
    sharedTag: "Shared",
    sources: [{ name: "partner1", token: "source-secret", familyAccountId: 7 }],
  };
  const checkpointOne: SyncState = { version: 1, sources: { "10": { links: {} } } };
  const checkpointTwo: SyncState = {
    version: 1,
    sources: { "10": { cursor: "later", links: {} } },
  };
  const saved: SyncState[] = [];

  await assert.rejects(
    runCli([], {
      loadConfig: async () => config,
      loadState: async () => state,
      saveState: async (_path, savedState) => {
        saved.push(savedState);
      },
      acquireStateLock: async () => async () => {},
      createApi: () => ({}) as LunchMoneyApi,
      syncAll: async (_family, _sources, _state, options) => {
        await options.onCheckpoint?.(checkpointOne);
        await options.onCheckpoint?.(checkpointTwo);
        throw new Error("sync stopped after checkpoint");
      },
    }),
    /sync stopped after checkpoint/,
  );

  assert.deepEqual(saved, [checkpointOne, checkpointTwo]);
});

test("real runs hold the state lock from before load through final save", async () => {
  const events: string[] = [];
  const state: SyncState = { version: 1, sources: {} };
  const config: Config = { familyToken: "family", sharedTag: "Shared", sources: [] };
  const stats: SyncStats = {
    created: 0,
    adopted: 0,
    updated: 0,
    deleted: 0,
    unchanged: 0,
    categories: 0,
  };

  await runCli([], {
    loadConfig: async () => config,
    acquireStateLock: async () => {
      events.push("acquire");
      return async () => {
        events.push("release");
      };
    },
    loadState: async () => {
      events.push("load");
      return state;
    },
    createApi: () => ({}) as LunchMoneyApi,
    syncAll: async () => {
      events.push("sync");
      return { state, stats };
    },
    saveState: async () => {
      events.push("save");
    },
  });

  assert.deepEqual(events, ["acquire", "load", "sync", "save", "release"]);
});

test("a busy state lock prevents state reads and API creation", async () => {
  const config: Config = { familyToken: "family", sharedTag: "Shared", sources: [] };
  await assert.rejects(
    runCli([], {
      loadConfig: async () => config,
      acquireStateLock: async () => {
        throw new Error("State is locked by another lmbridge process; wait and retry.");
      },
      loadState: async () => {
        throw new Error("state must not be read");
      },
      createApi: () => {
        throw new Error("API must not be created");
      },
      syncAll: async () => {
        throw new Error("sync must not run");
      },
      saveState: async () => {
        throw new Error("state must not be saved");
      },
    }),
    /State is locked by another lmbridge process/,
  );
});

test("real runs release the lock when loading, syncing, or saving fails", async () => {
  const config: Config = { familyToken: "family", sharedTag: "Shared", sources: [] };
  const state: SyncState = { version: 1, sources: {} };
  const stats: SyncStats = {
    created: 0,
    adopted: 0,
    updated: 0,
    deleted: 0,
    unchanged: 0,
    categories: 0,
  };

  for (const stage of ["load", "sync", "save"] as const) {
    let releases = 0;
    await assert.rejects(
      runCli([], {
        loadConfig: async () => config,
        acquireStateLock: async () => async () => {
          releases += 1;
        },
        loadState: async () => {
          if (stage === "load") throw new Error("load failed");
          return state;
        },
        createApi: () => ({}) as LunchMoneyApi,
        syncAll: async () => {
          if (stage === "sync") throw new Error("sync failed");
          return { state, stats };
        },
        saveState: async () => {
          if (stage === "save") throw new Error("save failed");
        },
      }),
      new RegExp(`${stage} failed`),
    );
    assert.equal(releases, 1, `release count for ${stage}`);
  }
});
