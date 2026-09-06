import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireStateLock } from "../src/lock.js";

async function temporaryDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), "lmbridge-lock-"));
}

test("state locks exclude a second holder and can be reacquired after release", async () => {
  const directory = await temporaryDirectory();
  try {
    const statePath = join(directory, "nested", "state.json");
    const release = await acquireStateLock(statePath);
    await assert.rejects(
      acquireStateLock(statePath),
      /State is locked by another lmbridge process; wait and retry\./,
    );

    await release();
    const reacquiredRelease = await acquireStateLock(statePath);
    await reacquiredRelease();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("state lock removes an old lock directory without waiting", async () => {
  const directory = await temporaryDirectory();
  try {
    const statePath = join(directory, "state.json");
    await mkdir(`${statePath}.lock`);
    const old = new Date(Date.now() - 60_000);
    await utimes(`${statePath}.lock`, old, old);

    const release = await acquireStateLock(statePath);
    assert.equal((await stat(`${statePath}.lock`)).isDirectory(), true);
    await release();
    await assert.rejects(stat(`${statePath}.lock`), { code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("aliases of a symlinked parent share the same state lock", async () => {
  const directory = await temporaryDirectory();
  try {
    const realDirectory = join(directory, "real");
    const aliasDirectory = join(directory, "alias");
    await mkdir(realDirectory);
    await symlink(realDirectory, aliasDirectory, "dir");

    const release = await acquireStateLock(join(realDirectory, "state.json"));
    await assert.rejects(
      acquireStateLock(join(aliasDirectory, "state.json")),
      /State is locked by another lmbridge process; wait and retry\./,
    );
    await release();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
