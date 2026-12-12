import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
import type { Config, LunchMoneyApi, ManualAccount, SyncState, SyncStats } from "../src/types.js";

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

function payerAccount(id: number): ManualAccount {
  return {
    id,
    name: `Payer ${id}`,
    display_name: null,
    status: "active",
    exclude_from_transactions: false,
  };
}

function apiWithPayerAccount(): LunchMoneyApi {
  return { manualAccounts: async () => [payerAccount(7)] } as LunchMoneyApi;
}

test("parses default and custom env paths with all switches", () => {
  assert.deepEqual(parseArguments([]), {
    env: resolve(".env"),
    state: resolve(".lmbridge-state.json"),
    full: false,
    dryRun: false,
    verbose: false,
    listAccounts: false,
    help: false,
  });
  assert.deepEqual(
    parseArguments([
      "--env",
      "settings/custom.env",
      "--state",
      "tmp/state.json",
      "--full",
      "-n",
      "-v",
      "--list-accounts",
      "-h",
    ]),
    {
      env: resolve("settings/custom.env"),
      state: resolve("tmp/state.json"),
      full: true,
      dryRun: true,
      verbose: true,
      listAccounts: true,
      help: true,
    },
  );
});

test("rejects unknown switches, obsolete config option, and missing option paths", () => {
  assert.throws(() => parseArguments(["--wat"]), /Unknown argument: --wat/);
  assert.throws(() => parseArguments(["--config", "config.json"]), /Unknown argument: --config/);
  assert.throws(() => parseArguments(["--env"]), /--env needs a path/);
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
      shareNotes: false,
      sources: [{ name: "partner1", token: "source-secret", familyAccountId: 7 }],
    };
    let saves = 0;
    let callbackWasSet = true;
    const stats: SyncStats = {
      created: 0,
      adopted: 0,
      updated: 1,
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
      createApi: apiWithPayerAccount,
      syncAll: async (_family, _sources, _state, options) => {
        callbackWasSet = options.onCheckpoint !== undefined;
        assert.equal(options.shareNotes, false);
        options.onOperation?.({
          kind: "update",
          source: "partner1",
          externalId: "lmbridge:10:7",
          date: "2026-01-02",
          payee: "Shop",
          amount: 2,
          notesCleared: true,
        });
        return { state, stats };
      },
    });
    assert.equal(saves, 0);
    assert.equal(callbackWasSet, false);
    assert.match(output[0] ?? "", /^PLAN partner1 update .* notes=cleared$/);
    assert.match(output.at(-1) ?? "", /^Dry run: 0 created, 0 adopted, 1 updated/);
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

test("lists only sanitized Family account details using a Family-only dotenv file", async (t) => {
  const directory = await temporaryDirectory();
  const envPath = join(directory, "family.env");
  await writeFile(envPath, "LM_FAMILY_TOKEN=family-from-file\n");
  const log = t.mock.method(console, "log", () => {});
  const accounts = [
    { ...payerAccount(7), display_name: "Paid\nby \u009b\u202eAlex", balance: "123.45" },
    { ...payerAccount(8), status: "closed" as const },
    { ...payerAccount(9), exclude_from_transactions: true },
  ];
  let reads = 0;
  const unexpected = async () => {
    throw new Error("account listing must not load sync configuration, lock, read, write, or sync");
  };

  await runCli(["--list-accounts", "--env", envPath], {
    loadConfig: unexpected,
    acquireStateLock: unexpected,
    loadState: unexpected,
    saveState: unexpected,
    syncAll: unexpected,
    createApi: (token) => {
      assert.equal(token, "family-from-file");
      return {
        manualAccounts: async () => {
          reads += 1;
          return accounts;
        },
      } as LunchMoneyApi;
    },
  });

  assert.equal(reads, 1);
  assert.deepEqual(
    log.mock.calls.map(({ arguments: args }) => args),
    [
      ['id=7 name="Paid by Alex" status=active disabled=false'],
      ['id=8 name="Payer 8" status=closed disabled=true'],
      ['id=9 name="Payer 9" status=active disabled=true'],
    ],
  );
});

test("an invalid second payer stops real and dry-run sync after one Family lookup", async () => {
  const config: Config = {
    familyToken: "family-secret",
    sharedTag: "Shared",
    sources: [
      { name: "partner1", token: "source-one", familyAccountId: 7 },
      { name: "partner2", token: "source-two", familyAccountId: 8 },
    ],
  };
  const state: SyncState = { version: 1, sources: {} };
  const invalidAccounts = [
    { accounts: [payerAccount(7)], error: /was not found/ },
    {
      accounts: [payerAccount(7), { ...payerAccount(8), status: "closed" as const }],
      error: /is not active/,
    },
    {
      accounts: [payerAccount(7), { ...payerAccount(8), exclude_from_transactions: true }],
      error: /is excluded from transactions/,
    },
  ];

  for (const dryRun of [false, true]) {
    for (const { accounts, error } of invalidAccounts) {
      let locks = 0;
      let releases = 0;
      let reads = 0;
      await assert.rejects(
        runCli(dryRun ? ["--dry-run"] : [], {
          loadConfig: async () => config,
          acquireStateLock: async () => {
            locks += 1;
            return async () => {
              releases += 1;
            };
          },
          loadState: async () => state,
          createApi: (token) => {
            assert.equal(token, config.familyToken);
            return {
              manualAccounts: async () => {
                reads += 1;
                return accounts;
              },
            } as LunchMoneyApi;
          },
          syncAll: async () => assert.fail("sync must not start with an invalid payer"),
          saveState: async () => assert.fail("state must not be saved with an invalid payer"),
        }),
        (failure: unknown) => {
          assert.ok(failure instanceof Error);
          assert.match(failure.message, /Family payer account 8 for partner2/);
          assert.match(failure.message, error);
          assert.match(failure.message, /--list-accounts/);
          return true;
        },
      );
      assert.equal(reads, 1);
      assert.equal(locks, dryRun ? 0 : 1);
      assert.equal(releases, locks);
    }
  }
});

test("absolute custom env path loads from another cwd and ignores shell values", async () => {
  const directory = await temporaryDirectory();
  const envPath = join(directory, "custom.env");
  await writeFile(
    envPath,
    "LM_FAMILY_TOKEN=family-from-file\nLM_SHARED_TAG=Shared\n" +
      "LM_PARTNER1_TOKEN=partner-from-file\nLM_PARTNER1_FAMILY_ACCOUNT_ID=7\n",
  );

  const keys = [
    "LM_FAMILY_TOKEN",
    "LM_SHARED_TAG",
    "LM_PARTNER1_TOKEN",
    "LM_PARTNER1_FAMILY_ACCOUNT_ID",
  ];
  const originals = keys.map((key) => process.env[key]);
  process.env.LM_FAMILY_TOKEN = "family-from-shell";
  process.env.LM_SHARED_TAG = "Wrong shell tag";
  process.env.LM_PARTNER1_TOKEN = "partner-from-shell";
  process.env.LM_PARTNER1_FAMILY_ACCOUNT_ID = "999";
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
    await runCli(["--env", envPath, "--dry-run"], {
      loadState: async () => state,
      createApi: (token) => {
        createdTokens.push(token);
        return apiWithPayerAccount();
      },
      syncAll: async (_family, sources, _state, _options) => {
        assert.equal(_options.shareNotes, true);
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
  const envPath = join(directory, "missing-family.env");
  await writeFile(
    envPath,
    "LM_SHARED_TAG=Shared\nLM_PARTNER1_TOKEN=partner-from-file\n" +
      "LM_PARTNER1_FAMILY_ACCOUNT_ID=7\n",
  );

  const key = "LM_FAMILY_TOKEN";
  const original = process.env[key];
  process.env[key] = "must-not-be-used";
  let sideEffects = 0;
  try {
    await assert.rejects(
      runCli(["--env", envPath], {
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

test("a missing env file fails before lock, state, or API side effects", async () => {
  const directory = await temporaryDirectory();
  const envPath = join(directory, "missing.env");
  let sideEffects = 0;
  await assert.rejects(
    runCli(["--env", envPath], {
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
    /Unable to read environment file.*missing\.env/,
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
      createApi: apiWithPayerAccount,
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
    createApi: apiWithPayerAccount,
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
        createApi: apiWithPayerAccount,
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
