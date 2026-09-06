import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { SourceBinding, SourceState, SyncLink, SyncState } from "./types.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function validateBinding(value: unknown, sourceName: string): SourceBinding {
  if (!isRecord(value))
    throw new Error(`Invalid state: source '${sourceName}' binding must be an object`);
  if (!isId(value.familyBudgetId))
    throw new Error(
      `Invalid state: source '${sourceName}' binding familyBudgetId must be a positive integer`,
    );
  if (!isId(value.familyAccountId))
    throw new Error(
      `Invalid state: source '${sourceName}' binding familyAccountId must be a positive integer`,
    );
  if (typeof value.sharedTag !== "string" || value.sharedTag.trim() === "")
    throw new Error(
      `Invalid state: source '${sourceName}' binding sharedTag must be a nonempty string`,
    );
  return {
    familyBudgetId: value.familyBudgetId,
    familyAccountId: value.familyAccountId,
    sharedTag: value.sharedTag,
  };
}

function validateState(value: unknown): SyncState {
  if (!isRecord(value) || value.version !== 1) {
    throw new Error("Invalid state: expected version 1");
  }
  if (!isRecord(value.sources)) throw new Error("Invalid state: sources must be an object");

  const sources: Record<string, SourceState> = {};
  for (const [name, source] of Object.entries(value.sources)) {
    if (!isRecord(source) || !isRecord(source.links)) {
      throw new Error(`Invalid state: source '${name}' must contain links`);
    }
    if ("cursor" in source && typeof source.cursor !== "string") {
      throw new Error(`Invalid state: source '${name}' cursor must be a string`);
    }
    const links: Record<string, SyncLink> = {};
    for (const [key, link] of Object.entries(source.links)) {
      if (!isRecord(link) || !isId(link.familyId) || !isId(link.rootId)) {
        throw new Error(`Invalid state: source '${name}' link '${key}' is invalid`);
      }
      links[key] = { familyId: link.familyId, rootId: link.rootId };
    }
    const checked: SourceState = { links };
    if (typeof source.cursor === "string") checked.cursor = source.cursor;
    if ("binding" in source) checked.binding = validateBinding(source.binding, name);
    sources[name] = checked;
  }
  return { version: 1, sources };
}

export async function loadState(path: string): Promise<SyncState> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, sources: {} };
    }
    throw error;
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("Invalid state: file is not valid JSON");
  }
  return validateState(value);
}

export async function saveState(path: string, state: SyncState): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tempPath = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    await rename(tempPath, path);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}
