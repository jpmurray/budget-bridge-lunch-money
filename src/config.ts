import type { Environment } from "./env.js";
import type { Config, SourceConfig } from "./types.js";

const configError = (message: string): Error =>
  new Error(`Invalid environment configuration: ${message}`);

const requiredEnvironmentValue = (env: Environment, key: string): string => {
  const value = env[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw configError(`environment variable '${key}' is missing or empty`);
  }
  return value;
};

const environmentAccountId = (env: Environment, key: string): number => {
  const value = requiredEnvironmentValue(env, key);
  const normalized = value.trim();
  const accountId = Number(normalized);
  if (!/^[0-9]+$/.test(normalized) || !Number.isSafeInteger(accountId) || accountId <= 0) {
    throw configError(`environment variable '${key}' must be a positive decimal safe integer`);
  }
  return accountId;
};

const hasEnvironmentValue = (env: Environment, key: string): boolean => {
  const value = env[key];
  return typeof value === "string" && value.trim() !== "";
};

const source = (
  env: Environment,
  name: string,
  tokenKey: string,
  accountIdKey: string,
): SourceConfig => ({
  name,
  token: requiredEnvironmentValue(env, tokenKey),
  familyAccountId: environmentAccountId(env, accountIdKey),
});

export function loadFamilyToken(env: Environment): string {
  return requiredEnvironmentValue(env, "LM_FAMILY_TOKEN");
}

/** Build the bridge configuration exclusively from one explicitly parsed environment file. */
export function loadConfig(env: Environment): Config {
  const partner1 = source(env, "partner1", "LM_PARTNER1_TOKEN", "LM_PARTNER1_FAMILY_ACCOUNT_ID");
  const sources: SourceConfig[] = [partner1];

  const partner2Token = hasEnvironmentValue(env, "LM_PARTNER2_TOKEN");
  const partner2AccountId = hasEnvironmentValue(env, "LM_PARTNER2_FAMILY_ACCOUNT_ID");
  if (partner2Token !== partner2AccountId) {
    const missingKey = partner2Token ? "LM_PARTNER2_FAMILY_ACCOUNT_ID" : "LM_PARTNER2_TOKEN";
    throw configError(`environment variable '${missingKey}' is missing or empty`);
  }
  if (partner2Token && partner2AccountId) {
    const partner2 = source(env, "partner2", "LM_PARTNER2_TOKEN", "LM_PARTNER2_FAMILY_ACCOUNT_ID");
    if (partner1.familyAccountId === partner2.familyAccountId) {
      throw configError(
        "environment variables 'LM_PARTNER1_FAMILY_ACCOUNT_ID' and 'LM_PARTNER2_FAMILY_ACCOUNT_ID' must identify distinct payer accounts",
      );
    }
    sources.push(partner2);
  }

  const shareNotes = env.LM_SHARE_NOTES?.trim().toLowerCase();
  if (shareNotes && shareNotes !== "true" && shareNotes !== "false") {
    throw configError("environment variable 'LM_SHARE_NOTES' must be true or false");
  }

  return {
    familyToken: loadFamilyToken(env),
    sharedTag: requiredEnvironmentValue(env, "LM_SHARED_TAG"),
    sources,
    ...(shareNotes ? { shareNotes: shareNotes === "true" } : {}),
  };
}
