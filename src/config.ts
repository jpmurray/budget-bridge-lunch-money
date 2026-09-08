import { readFile } from "node:fs/promises";
import type { Config, SourceConfig } from "./types.js";

type Environment = Record<string, string | undefined>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const configError = (message: string): Error => new Error(`Invalid config: ${message}`);

const requiredEnvironmentValue = (env: Environment, key: string): string => {
  const value = env[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw configError(`environment variable '${key}' is missing or empty`);
  }
  return value;
};

const environmentAccountId = (env: Environment, key: string): number => {
  const value = requiredEnvironmentValue(env, key);
  const accountId = Number(value.trim());
  if (!/^[0-9]+$/.test(value.trim()) || !Number.isSafeInteger(accountId) || accountId <= 0) {
    throw configError(`environment variable '${key}' must be a positive safe integer`);
  }
  return accountId;
};

export async function loadConfig(path: string, env: Environment): Promise<Config> {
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
  if (typeof value.sharedTagEnv !== "string" || value.sharedTagEnv.trim() === "") {
    throw configError("sharedTagEnv must be a nonempty string");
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
    if (typeof source.familyAccountIdEnv !== "string" || source.familyAccountIdEnv.trim() === "") {
      throw configError(`sources[${index}].familyAccountIdEnv must be a nonempty string`);
    }

    const token = requiredEnvironmentValue(env, source.tokenEnv);
    const familyAccountId = environmentAccountId(env, source.familyAccountIdEnv);
    sources.push({ name: source.name, token, familyAccountId });
  }

  const sharedTag = requiredEnvironmentValue(env, value.sharedTagEnv);
  const familyToken = requiredEnvironmentValue(env, value.familyTokenEnv);

  return { familyToken, sharedTag, sources };
}
