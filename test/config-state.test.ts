import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { loadConfig } from "../src/config.js";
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

describe("loadConfig", () => {
  test("resolves configured environment variables", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "config.json");
    await writeFile(
      path,
      JSON.stringify({
        familyTokenEnv: "LM_FAMILY_TOKEN",
        sharedTag: "Shared",
        sources: [{ name: "partner1", tokenEnv: "LM_PARTNER1_TOKEN", familyAccountId: 123 }],
      }),
    );

    assert.deepEqual(
      await loadConfig(path, {
        LM_FAMILY_TOKEN: "family-secret",
        LM_PARTNER1_TOKEN: "source-secret",
      }),
      {
        familyToken: "family-secret",
        sharedTag: "Shared",
        sources: [{ name: "partner1", token: "source-secret", familyAccountId: 123 }],
      },
    );
  });

  test("rejects invalid config and missing environment values", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "config.json");
    const base = {
      familyTokenEnv: "LM_FAMILY_TOKEN",
      sharedTag: "Shared",
      sources: [{ name: "partner1", tokenEnv: "LM_PARTNER1_TOKEN", familyAccountId: 123 }],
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
      loadConfig(path, { LM_FAMILY_TOKEN: "family-secret" }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.match(message, /missing or empty/);
        assert.doesNotMatch(message, /family-secret/);
        return true;
      },
    );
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
