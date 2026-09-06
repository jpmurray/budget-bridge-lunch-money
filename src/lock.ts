import { mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { lock as acquireLock } from "proper-lockfile";

const STALE_AFTER_MS = 10_000;
const UPDATE_EVERY_MS = 5_000;

/**
 * Acquire the lock associated with a state file.
 *
 * The state file itself may not exist yet, so the parent directory is created
 * first and only that existing directory is canonicalized. This makes a
 * symlinked path and its real path use the same lock directory.
 */
export async function acquireStateLock(path: string): Promise<() => Promise<void>> {
  const absolutePath = resolve(path);
  const parent = dirname(absolutePath);
  await mkdir(parent, { recursive: true });
  const canonicalParent = await realpath(parent);
  const canonicalStatePath = join(canonicalParent, basename(absolutePath));

  try {
    // Leave onCompromised at proper-lockfile's default: it throws rather than
    // allowing the process to continue after ownership has been lost.
    return await acquireLock(canonicalStatePath, {
      realpath: false,
      stale: STALE_AFTER_MS,
      update: UPDATE_EVERY_MS,
      retries: 0,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOCKED") {
      throw new Error("State is locked by another lmbridge process; wait and retry.");
    }
    throw error;
  }
}
