import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { SourceBinding, SourceState, SyncState } from "./types.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function isCanonicalId(value: string): boolean {
  const id = Number(value);
  return isId(id) && String(id) === value;
}

function isCursor(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.(\d{1,3}))?Z)?$/.exec(value);
  if (match?.[0] !== value) return false;

  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return false;
  // Date can roll impossible dates forward, so compare the parsed value to the input.
  const iso = date.toISOString();
  if (value.length === 10) return iso.slice(0, 10) === value;
  const milliseconds = (match[1] ?? "").padEnd(3, "0");
  return iso === `${value.slice(0, 19)}.${milliseconds}Z`;
}

function validateBinding(value: unknown, sourceName: string): SourceBinding {
  if (!isRecord(value))
    throw new Error(`Invalid state: source '${sourceName}' binding must be an object`);
  if (!isId(value.familyBudgetId))
    throw new Error(
      `Invalid state: source '${sourceName}' binding familyBudgetId must be a positive safe integer`,
    );
  if (!isId(value.familyAccountId))
    throw new Error(
      `Invalid state: source '${sourceName}' binding familyAccountId must be a positive safe integer`,
    );
  if (typeof value.sharedTag !== "string" || value.sharedTag.trim() === "")
    throw new Error(
      `Invalid state: source '${sourceName}' binding sharedTag must be a nonempty string`,
    );
  if ("sharedTagId" in value && !isId(value.sharedTagId))
    throw new Error(
      `Invalid state: source '${sourceName}' binding sharedTagId must be a positive safe integer`,
    );
  if ("shareNotes" in value && typeof value.shareNotes !== "boolean")
    throw new Error(`Invalid state: source '${sourceName}' binding shareNotes must be a boolean`);
  return {
    familyBudgetId: value.familyBudgetId,
    familyAccountId: value.familyAccountId,
    sharedTag: value.sharedTag,
    ...(isId(value.sharedTagId) ? { sharedTagId: value.sharedTagId } : {}),
    ...(typeof value.shareNotes === "boolean" ? { shareNotes: value.shareNotes } : {}),
  };
}

function validateState(value: unknown): SyncState {
  if (!isRecord(value) || value.version !== 1) {
    throw new Error("Invalid state: expected version 1");
  }
  if (!isRecord(value.sources)) throw new Error("Invalid state: sources must be an object");

  const sources: Record<string, SourceState> = {};
  for (const [name, source] of Object.entries(value.sources)) {
    if (!isCanonicalId(name)) {
      throw new Error(
        `Invalid state: source ID ${JSON.stringify(name)} must be a canonical positive safe integer`,
      );
    }
    if (!isRecord(source) || !isRecord(source.links)) {
      throw new Error(`Invalid state: source '${name}' must contain links`);
    }
    const checked: SourceState = { links: {} };
    if ("cursor" in source) {
      if (!isCursor(source.cursor)) {
        throw new Error(
          `Invalid state: source '${name}' cursor must be a valid UTC ISO timestamp or YYYY-MM-DD date`,
        );
      }
      checked.cursor = source.cursor;
    }
    const prefix = `lmbridge:${name}:`;
    for (const [key, link] of Object.entries(source.links)) {
      if (!key.startsWith(prefix) || !isCanonicalId(key.slice(prefix.length))) {
        throw new Error(
          `Invalid state: source '${name}' link key ${JSON.stringify(key)} must be ${prefix}<canonical positive safe integer>`,
        );
      }
      if (!isRecord(link) || !isId(link.familyId) || !isId(link.rootId)) {
        throw new Error(`Invalid state: source '${name}' link '${key}' is invalid`);
      }
      checked.links[key] = { familyId: link.familyId, rootId: link.rootId };
    }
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
