import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { loadConfig } from "../src/config.js";
import { loadEnvironment } from "../src/env.js";
import { loadState, saveState } from "../src/state.js";
import type { SyncState } from "../src/types.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "lunchmoney-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

describe("loadEnvironment", () => {
  test("parses one dotenv file without mutating process.env", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, ".env");
    const key = "LM_TEST_DOTENV_UNIQUE_TOKEN";
    const original = process.env[key];
    delete process.env[key];
    try {
      await writeFile(path, `${key}=from-file\nQUOTED="hello world" # comment\n`);
      assert.deepEqual(await loadEnvironment(path), {
        [key]: "from-file",
        QUOTED: "hello world",
      });
      assert.equal(process.env[key], undefined);
    } finally {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  });

  test("reports missing and unreadable files with their paths", async () => {
    const directory = await temporaryDirectory();
    const missingPath = join(directory, "missing.env");
    await assert.rejects(loadEnvironment(missingPath), (error: unknown) => {
      assert.match(error instanceof Error ? error.message : String(error), new RegExp(missingPath));
      return true;
    });

    const unreadablePath = join(directory, "unreadable.env");
    await assert.rejects(
      loadEnvironment(unreadablePath, async () => {
        throw new Error("read failed SECRET=do-not-leak");
      }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.match(message, new RegExp(unreadablePath));
        assert.doesNotMatch(message, /SECRET|do-not-leak/);
        return true;
      },
    );
  });
});

describe("loadConfig", () => {
  test("resolves configured environment variables", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "config.json");
    await writeFile(
      path,
      JSON.stringify({
        familyTokenEnv: "LM_FAMILY_TOKEN",
        sharedTagEnv: "LM_SHARED_TAG",
        sources: [
          {
            name: "partner1",
            tokenEnv: "LM_PARTNER1_TOKEN",
            familyAccountIdEnv: "LM_PARTNER1_FAMILY_ACCOUNT_ID",
          },
        ],
      }),
    );

    assert.deepEqual(
      await loadConfig(path, {
        LM_FAMILY_TOKEN: "family-secret",
        LM_SHARED_TAG: "Shared",
        LM_PARTNER1_TOKEN: "source-secret",
        LM_PARTNER1_FAMILY_ACCOUNT_ID: "123",
      }),
      {
        familyToken: "family-secret",
        sharedTag: "Shared",
        sources: [{ name: "partner1", token: "source-secret", familyAccountId: 123 }],
      },
    );
  });

  test("loads a configured partner when another shell variable is absent", async () => {
    const directory = await temporaryDirectory();
    const configPath = join(directory, "config.json");
    const envPath = join(directory, ".env");
    await writeFile(
      configPath,
      JSON.stringify({
        familyTokenEnv: "LM_FAMILY_TOKEN",
        sharedTagEnv: "LM_SHARED_TAG",
        sources: [
          {
            name: "partner1",
            tokenEnv: "LM_PARTNER1_TOKEN",
            familyAccountIdEnv: "LM_PARTNER1_FAMILY_ACCOUNT_ID",
          },
        ],
      }),
    );
    await writeFile(
      envPath,
      "LM_FAMILY_TOKEN=family-secret\nLM_SHARED_TAG=Shared\nLM_PARTNER1_TOKEN=source-secret\n" +
        "LM_PARTNER1_FAMILY_ACCOUNT_ID=123\n",
    );

    const env = await loadEnvironment(envPath);
    assert.equal(env.LM_PARTNER2_TOKEN, undefined);
    assert.equal(env.LM_PARTNER2_FAMILY_ACCOUNT_ID, undefined);
    assert.deepEqual(await loadConfig(configPath, env), {
      familyToken: "family-secret",
      sharedTag: "Shared",
      sources: [{ name: "partner1", token: "source-secret", familyAccountId: 123 }],
    });
  });

  test("rejects invalid config and missing environment values", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "config.json");
    const base = {
      familyTokenEnv: "LM_FAMILY_TOKEN",
      sharedTagEnv: "LM_SHARED_TAG",
      sources: [
        {
          name: "partner1",
          tokenEnv: "LM_PARTNER1_TOKEN",
          familyAccountIdEnv: "LM_PARTNER1_FAMILY_ACCOUNT_ID",
        },
      ],
    };
    await writeFile(path, JSON.stringify({ ...base, sources: [] }));
    await assert.rejects(loadConfig(path, {}), /at least one source/);

    await writeFile(
      path,
      JSON.stringify({ ...base, sources: [{ ...base.sources[0], name: "Not valid" }] }),
    );
    await assert.rejects(loadConfig(path, {}), /name must match/);

    await writeFile(path, JSON.stringify(base));
    await assert.rejects(
      loadConfig(path, {
        LM_FAMILY_TOKEN: "family-secret",
        LM_SHARED_TAG: "Shared",
        LM_PARTNER1_FAMILY_ACCOUNT_ID: "123",
      }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.match(message, /missing or empty/);
        assert.doesNotMatch(message, /family-secret/);
        return true;
      },
    );
  });

  test("resolves and validates shared tag and account IDs only from the provided env", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "config.json");
    const base = {
      familyTokenEnv: "LM_FAMILY_TOKEN",
      sharedTagEnv: "LM_SHARED_TAG",
      sources: [
        {
          name: "partner1",
          tokenEnv: "LM_PARTNER1_TOKEN",
          familyAccountIdEnv: "LM_PARTNER1_FAMILY_ACCOUNT_ID",
        },
      ],
    };
    await writeFile(path, JSON.stringify(base));
    const validEnv = {
      LM_FAMILY_TOKEN: "family-secret",
      LM_SHARED_TAG: "Shared",
      LM_PARTNER1_TOKEN: "source-secret",
      LM_PARTNER1_FAMILY_ACCOUNT_ID: "123",
    };

    for (const [key, value] of [
      ["LM_FAMILY_TOKEN", "   "],
      ["LM_SHARED_TAG", undefined],
      ["LM_SHARED_TAG", "   "],
      ["LM_PARTNER1_TOKEN", ""],
      ["LM_PARTNER1_FAMILY_ACCOUNT_ID", undefined],
      ["LM_PARTNER1_FAMILY_ACCOUNT_ID", "   "],
      ["LM_PARTNER1_FAMILY_ACCOUNT_ID", "not-an-integer"],
      ["LM_PARTNER1_FAMILY_ACCOUNT_ID", "1.5"],
      ["LM_PARTNER1_FAMILY_ACCOUNT_ID", "0"],
      ["LM_PARTNER1_FAMILY_ACCOUNT_ID", "-1"],
      ["LM_PARTNER1_FAMILY_ACCOUNT_ID", "9007199254740992"],
    ] as const) {
      const env: Record<string, string | undefined> = { ...validEnv };
      if (value === undefined) delete env[key];
      else env[key] = value;
      await assert.rejects(loadConfig(path, env), (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.match(message, new RegExp(key));
        assert.doesNotMatch(message, /family-secret|source-secret|not-an-integer|9007199254740992/);
        return true;
      });
    }
  });
});

describe("state", () => {
  test("returns an empty state when the file is missing", async () => {
    const directory = await temporaryDirectory();
    assert.deepEqual(await loadState(join(directory, "state.json")), { version: 1, sources: {} });
  });

  test("round trips state and creates parent directories", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "nested", "state.json");
    const state: SyncState = {
      version: 1,
      sources: {
        partner1: {
          cursor: "2026-01-01",
          links: { "family-1": { familyId: 1, rootId: 2 } },
          binding: { familyBudgetId: 3, familyAccountId: 4, sharedTag: "Shared" },
        },
      },
    };
    await saveState(path, state);
    assert.deepEqual(await loadState(path), state);
    assert.match(await readFile(path, "utf8"), /\n$/);
  });

  test("rejects invalid binding metadata", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "state.json");
    const base = {
      version: 1,
      sources: {
        partner1: {
          links: {},
          binding: { familyBudgetId: 3, familyAccountId: 4, sharedTag: "Shared" },
        },
      },
    };
    for (const binding of [
      { familyBudgetId: 0, familyAccountId: 4, sharedTag: "Shared" },
      { familyBudgetId: 3, familyAccountId: -1, sharedTag: "Shared" },
      { familyBudgetId: 3, familyAccountId: 4, sharedTag: "   " },
    ]) {
      await writeFile(
        path,
        JSON.stringify({ ...base, sources: { partner1: { links: {}, binding } } }),
      );
      await assert.rejects(loadState(path), /binding/);
    }
  });

  test("writes state with mode 0600 on POSIX", async (t) => {
    if (process.platform === "win32") {
      t.skip("POSIX file permissions are not available on Windows");
      return;
    }
    const directory = await temporaryDirectory();
    const path = join(directory, "state.json");
    const state: SyncState = { version: 1, sources: {} };
    await saveState(path, state);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await chmod(path, 0o644);
    await saveState(path, state);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  });

  test("fails clearly for corrupt state", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "state.json");
    await writeFile(path, "not json");
    await assert.rejects(loadState(path), /not valid JSON/);
    await writeFile(path, JSON.stringify({ version: 2, sources: {} }));
    await assert.rejects(loadState(path), /version 1/);
    await writeFile(path, JSON.stringify({ version: 1, sources: { partner1: {} } }));
    await assert.rejects(loadState(path), /must contain links/);
  });
});
