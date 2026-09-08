import { readFile } from "node:fs/promises";
import { parse } from "dotenv";

export type Environment = Record<string, string | undefined>;
type ReadEnvironmentFile = (path: string) => Promise<string>;

/** Read and parse one explicitly selected dotenv file without changing process.env. */
export async function loadEnvironment(
  path: string,
  read: ReadEnvironmentFile = (filePath) => readFile(filePath, "utf8"),
): Promise<Environment> {
  try {
    return parse(await read(path));
  } catch {
    throw new Error(`Unable to read environment file at ${path}`);
  }
}
