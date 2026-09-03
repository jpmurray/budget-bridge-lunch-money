import { readFile } from "node:fs/promises";
import type { Config, SourceConfig } from "./types.js";

type Environment = Record<string, string | undefined>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const configError = (message: string): Error => new Error(`Invalid config: ${message}`);

export async function loadConfig(path: string, env: Environment = process.env): Promise<Config> {
  const text = await readFile(path, "utf8");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw configError("file is not valid JSON");
  }

  if (!isRecord(value)) throw configError("expected a JSON object");
  if (typeof value.familyTokenEnv !== "string" || value.familyTokenEnv.trim() === "") {
    throw configError("familyTokenEnv must be a nonempty string");
  }
  if (typeof value.sharedTag !== "string" || value.sharedTag.trim() === "") {
    throw configError("sharedTag must be a nonempty string");
  }
  if (!Array.isArray(value.sources) || value.sources.length === 0) {
    throw configError("sources must contain at least one source");
  }

  const sourceNames = new Set<string>();
  const sources: SourceConfig[] = [];
  for (const [index, source] of value.sources.entries()) {
    if (!isRecord(source)) throw configError(`sources[${index}] must be an object`);
    if (typeof source.name !== "string" || !/^[a-z0-9_-]+$/.test(source.name)) {
      throw configError(`sources[${index}].name must match [a-z0-9_-]+`);
    }
    if (sourceNames.has(source.name)) throw configError(`duplicate source name '${source.name}'`);
    sourceNames.add(source.name);
    if (typeof source.tokenEnv !== "string" || source.tokenEnv.trim() === "") {
      throw configError(`sources[${index}].tokenEnv must be a nonempty string`);
    }
    if (
      typeof source.familyAccountId !== "number" ||
      !Number.isSafeInteger(source.familyAccountId) ||
      source.familyAccountId <= 0
    ) {
      throw configError(`sources[${index}].familyAccountId must be a positive integer`);
    }

    const token = env[source.tokenEnv];
    if (typeof token !== "string" || token.trim() === "") {
      throw configError(`environment variable '${source.tokenEnv}' is missing or empty`);
    }
    sources.push({ name: source.name, token, familyAccountId: source.familyAccountId });
  }

  const familyToken = env[value.familyTokenEnv];
  if (typeof familyToken !== "string" || familyToken.trim() === "") {
    throw configError(`environment variable '${value.familyTokenEnv}' is missing or empty`);
  }

  return { familyToken, sharedTag: value.sharedTag, sources };
}
