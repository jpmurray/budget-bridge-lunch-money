import {
  type CreateCategoryBody,
  type CreateTransactionsBody,
  type DeleteTransactionsBody,
  type GetAllCategoriesParams,
  type GetAllTransactionsParams,
  LunchMoneyClient,
  LunchMoneyError,
  type Tag as OfficialTag,
  type Transaction as OfficialTransaction,
  type SkippedExistingExternalId,
  type UpdateTransactionsBody,
  type User,
} from "@lunch-money/lunch-money-js-v2";
import { abortError, defaultRequestScheduler, type RequestScheduler } from "./request-queue.js";
import type {
  Category,
  CategoryWrite,
  CreateOutcome,
  Id,
  LunchMoneyApi,
  ManualAccount,
  Transaction,
  TransactionFilters,
  TransactionUpdate,
  TransactionWrite,
} from "./types.js";
import { TRANSACTION_PAGE_SIZE } from "./types.js";

/** The small structural surface of the generated client used by this app. */
export interface LunchMoneyClientLike {
  user: { getMe(): Promise<Pick<User, "account_id">> };
  manualAccounts: { getAll(): Promise<ManualAccount[]> };
  categories: {
    getAll(params?: GetAllCategoriesParams): Promise<Category[]>;
    create(data: CreateCategoryBody): Promise<Category>;
  };
  tags: { getAll(): Promise<Array<Pick<OfficialTag, "id" | "name" | "archived_at">>> };
  transactions: {
    getAll(
      params?: GetAllTransactionsParams,
    ): Promise<{ transactions: Transaction[]; hasMore: boolean }>;
    get?(id: number): Promise<Transaction>;
    create(data: CreateTransactionsBody): Promise<CreateResponse>;
    updateMany(data: UpdateTransactionsBody): Promise<unknown>;
    deleteMany(data: DeleteTransactionsBody): Promise<void>;
  };
}

type CreateResponse = {
  transactions: Array<Pick<OfficialTransaction, "id" | "external_id">>;
  skipped_duplicates?: Array<
    Pick<
      SkippedExistingExternalId,
      "reason" | "request_transactions_index" | "existing_transaction_id" | "request_transaction"
    >
  >;
};

export type Sleep = (milliseconds: number, signal?: AbortSignal) => Promise<void>;
export interface RetryingFetchOptions {
  sleep?: Sleep;
  fetch?: (input: Request) => Promise<Response>;
  scheduler?: RequestScheduler;
  signal?: AbortSignal;
  maxRetries?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 100;
const DEFAULT_TIMEOUT_MS = 30_000;
const defaultSleep: Sleep = (milliseconds, signal) =>
  new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      reject(abortError());
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
  });

/** Fetch wrapper used by the official SDK, with bounded transient retries. */
export async function retryingFetch(
  input: Request,
  optionsOrSleep: RetryingFetchOptions | Sleep = {},
): Promise<Response> {
  const options = typeof optionsOrSleep === "function" ? { sleep: optionsOrSleep } : optionsOrSleep;
  const sleep = options.sleep ?? defaultSleep;
  const fetch = options.fetch ?? ((request: Request) => globalThis.fetch(request));
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const scheduler = options.scheduler ?? (options.fetch ? undefined : defaultRequestScheduler);
  const pristine = input.clone();
  const linked = combineSignals(pristine.signal, options.signal);
  const signal = linked.signal;

  try {
    for (let retry = 0; ; retry += 1) {
      try {
        const run = () =>
          fetchWithDeadline(pristine.clone(), fetch, signal, timeoutMs, (response) => {
            scheduler?.observeResponse(response);
          });
        const response = scheduler ? await scheduler.schedule(run, signal) : await run();
        if (!retryable(response.status) || retry >= maxRetries) return response;
        await sleepWithSignal(
          retryAfter(response, options.now ?? Date.now) ?? baseDelayMs * 2 ** retry,
          sleep,
          signal,
        );
      } catch (error) {
        if (isAbortError(error) || error instanceof RequestTimeoutError || retry >= maxRetries)
          throw error;
        await sleepWithSignal(baseDelayMs * 2 ** retry, sleep, signal);
      }
    }
  } finally {
    linked.cleanup();
  }
}

function retryable(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function retryAfter(response: Response, now: () => number): number | undefined {
  const value = response.headers.get("Retry-After");
  if (value === null) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now());
}

export class RequestTimeoutError extends Error {
  readonly name = "RequestTimeoutError";

  constructor(message = "The request timed out") {
    super(message);
  }
}

async function fetchWithDeadline(
  input: Request,
  fetch: (input: Request) => Promise<Response>,
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
  onHeaders: (response: Response) => void,
): Promise<Response> {
  const controller = new AbortController();
  if (callerSignal?.aborted) throw abortError();
  let timedOut = false;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let removeCallerAbort: (() => void) | undefined;
  let fail!: Promise<never>;

  fail = new Promise<never>((_, reject) => {
    const onCallerAbort = (): void => {
      cancelled = true;
      controller.abort();
      reject(abortError());
    };
    if (callerSignal) {
      if (callerSignal.aborted) {
        onCallerAbort();
      } else {
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
        removeCallerAbort = () => callerSignal.removeEventListener("abort", onCallerAbort);
      }
    }
    if (timeoutMs >= 0 && !callerSignal?.aborted) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new RequestTimeoutError());
      }, timeoutMs);
    }
  });

  const request = new Request(input, { signal: controller.signal });
  const rawPromise = Promise.resolve().then(() => fetch(request));
  rawPromise.then(
    (response) => {
      if (timedOut || cancelled) void response.body?.cancel().catch(() => undefined);
    },
    () => undefined,
  );
  try {
    const response = await Promise.race([rawPromise, fail]);
    onHeaders(response);
    if (response.body === null) {
      return new Response(undefined, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }
    const reader = response.body.getReader();
    const bodyPromise = readBody(reader);
    bodyPromise.catch(() => undefined);
    try {
      const body = await Promise.race([bodyPromise, fail]);
      const bodyAllowed =
        response.status !== 204 && response.status !== 205 && response.status !== 304;
      return new Response(bodyAllowed ? body : undefined, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (error) {
      if (timedOut || cancelled) void reader.cancel().catch(() => undefined);
      throw error;
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    removeCallerAbort?.();
  }
}

async function sleepWithSignal(
  milliseconds: number,
  sleep: Sleep,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (milliseconds <= 0) {
    if (signal?.aborted) throw abortError();
    return;
  }
  if (!signal) {
    await sleep(milliseconds);
    return;
  }
  if (signal.aborted) throw abortError();
  let remove: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    const onAbort = (): void => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    remove = () => signal.removeEventListener("abort", onAbort);
  });
  try {
    await Promise.race([sleep(milliseconds, signal), aborted]);
  } finally {
    remove?.();
  }
}

function combineSignals(
  first: AbortSignal,
  second: AbortSignal | undefined,
): { signal: AbortSignal; cleanup: () => void } {
  if (!second || first === second) return { signal: first, cleanup: () => undefined };
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  if (first.aborted || second.aborted) {
    abort();
    return { signal: controller.signal, cleanup: () => undefined };
  }
  first.addEventListener("abort", abort, { once: true });
  second.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      first.removeEventListener("abort", abort);
      second.removeEventListener("abort", abort);
    },
  };
}

async function readBody(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const result = await reader.read();
    if (result.done) break;
    chunks.push(result.value);
    size += result.value.byteLength;
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body.buffer;
}

function isAbortError(error: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" &&
      error instanceof DOMException &&
      error.name === "AbortError") ||
    (typeof error === "object" && error !== null && "name" in error && error.name === "AbortError")
  );
}

function externalId(value: { external_id?: string | null } | undefined): string | undefined {
  return typeof value?.external_id === "string" ? value.external_id : undefined;
}

function requestExternalId(writes: TransactionWrite[], index: number): string {
  const value = writes[index]?.external_id;
  if (typeof value !== "string")
    throw new Error("A transaction create request must have an external_id.");
  return value;
}

function correlateCreateResponse(
  writes: TransactionWrite[],
  response: CreateResponse,
): CreateOutcome[] {
  const outcomes: Array<CreateOutcome | undefined> = Array.from({ length: writes.length });
  const indexByExternalId = new Map<string, number>();
  writes.forEach((_, index) => {
    const id = requestExternalId(writes, index);
    if (indexByExternalId.has(id))
      throw new Error(`Cannot correlate create response: duplicate request external_id '${id}'.`);
    indexByExternalId.set(id, index);
  });
  const claim = (index: number, outcome: CreateOutcome): void => {
    if (index < 0 || index >= writes.length || outcomes[index] !== undefined) {
      throw new Error(
        "Cannot correlate Lunch Money create response to the requested transactions.",
      );
    }
    outcomes[index] = outcome;
  };

  for (const inserted of response.transactions ?? []) {
    const id = externalId(inserted);
    const index = id === undefined ? undefined : indexByExternalId.get(id);
    if (id === undefined || index === undefined || typeof inserted.id !== "number") {
      throw new Error("Cannot correlate created transaction response to a request.");
    }
    claim(index, { externalId: id, familyId: inserted.id, created: true });
  }
  for (const skipped of response.skipped_duplicates ?? []) {
    if (
      skipped.reason !== "duplicate_external_id" ||
      typeof skipped.existing_transaction_id !== "number"
    ) {
      throw new Error(
        "Lunch Money returned a skipped duplicate without an existing transaction ID.",
      );
    }
    const skippedId = externalId(skipped.request_transaction);
    const requestIndex = skipped.request_transactions_index;
    if (requestIndex !== undefined && (!Number.isInteger(requestIndex) || requestIndex < 0)) {
      throw new Error("Cannot correlate Lunch Money skipped duplicate response to a request.");
    }
    const index =
      requestIndex ?? (skippedId === undefined ? undefined : indexByExternalId.get(skippedId));
    if (index === undefined)
      throw new Error("Cannot correlate Lunch Money skipped duplicate response to a request.");
    claim(index, {
      externalId: requestExternalId(writes, index),
      familyId: skipped.existing_transaction_id,
      created: false,
    });
  }
  if (outcomes.some((outcome) => outcome === undefined)) {
    throw new Error(
      "Cannot correlate Lunch Money create response: some requests were not returned.",
    );
  }
  return outcomes.filter((outcome): outcome is CreateOutcome => outcome !== undefined);
}

export class LunchMoneyClientAdapter implements LunchMoneyApi {
  private readonly client: LunchMoneyClientLike;

  constructor(token: string, client?: LunchMoneyClientLike) {
    this.client = client ?? new LunchMoneyClient({ apiKey: token, fetch: retryingFetch });
  }

  async accountId(): Promise<Id> {
    return (await this.client.user.getMe()).account_id;
  }

  async manualAccounts(): Promise<ManualAccount[]> {
    return (await this.client.manualAccounts.getAll()).map(
      ({ id, name, display_name, status, exclude_from_transactions }) => ({
        id,
        name,
        display_name,
        status,
        exclude_from_transactions,
      }),
    );
  }

  async categories(): Promise<Category[]> {
    return this.client.categories.getAll();
  }

  async createCategory(category: CategoryWrite): Promise<Category> {
    return this.client.categories.create(category);
  }

  async tags(): Promise<Array<{ id: Id; name: string; archived_at?: string | null }>> {
    return (await this.client.tags.getAll()).map(({ id, name, archived_at }) => ({
      id,
      name,
      archived_at,
    }));
  }

  async transactions(filters: TransactionFilters = {}): Promise<Transaction[]> {
    const result: Transaction[] = [];
    for (let offset = 0; ; offset += TRANSACTION_PAGE_SIZE) {
      const page = await this.client.transactions.getAll({
        ...filters,
        limit: TRANSACTION_PAGE_SIZE,
        offset,
      });
      result.push(...page.transactions);
      if (!page.hasMore) return result;
    }
  }

  async transaction(id: Id): Promise<Transaction | undefined> {
    if (!this.client.transactions.get)
      throw new Error("Lunch Money client does not support fetching a transaction by ID.");
    try {
      return await this.client.transactions.get(id);
    } catch (error) {
      if (error instanceof LunchMoneyError && error.status === 404) return undefined;
      throw error;
    }
  }

  async createTransactions(writes: TransactionWrite[]): Promise<CreateOutcome[]> {
    const response = await this.client.transactions.create({ transactions: writes });
    return correlateCreateResponse(writes, response);
  }

  async updateTransactions(updates: TransactionUpdate[]): Promise<void> {
    await this.client.transactions.updateMany({
      transactions: updates.map(({ id, write }) => ({ id, ...write })),
    });
  }

  async deleteTransactions(ids: Id[]): Promise<void> {
    await this.client.transactions.deleteMany({ ids });
  }
}
