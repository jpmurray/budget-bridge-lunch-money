export type QueueSleep = (milliseconds: number, signal?: AbortSignal) => Promise<void>;
export type QueueClock = () => number;

export interface RequestSchedulerOptions {
  maxConcurrency?: number;
  minIntervalMs?: number;
  now?: QueueClock;
  sleep?: QueueSleep;
}

type QueuedTask<T> = {
  task: () => Promise<T>;
  signal?: AbortSignal;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
  onAbort?: () => void;
};

const defaultSleep: QueueSleep = (milliseconds, signal) =>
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

/** Shared limiter for API attempts. A slot covers headers and response-body consumption. */
export class RequestScheduler {
  private readonly maxConcurrency: number;
  private readonly minIntervalMs: number;
  private readonly now: QueueClock;
  private readonly sleep: QueueSleep;
  private readonly queue: QueuedTask<unknown>[] = [];
  private active = 0;
  private nextStartAt = 0;
  private cooldownUntil = 0;
  private draining = false;
  private waitController: AbortController | undefined;

  constructor(options: RequestSchedulerOptions = {}) {
    this.maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency ?? 4));
    this.minIntervalMs = Math.max(0, options.minIntervalMs ?? 650);
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
  }

  get pending(): number {
    return this.queue.length;
  }

  get inFlight(): number {
    return this.active;
  }

  schedule<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise<T>((resolve, reject) => {
      const item: QueuedTask<T> = { task, resolve, reject };
      if (signal) item.signal = signal;
      if (signal) {
        item.onAbort = () => {
          const index = this.queue.indexOf(item as QueuedTask<unknown>);
          if (index !== -1) this.queue.splice(index, 1);
          reject(abortError());
          if (this.queue.length === 0) this.waitController?.abort();
        };
        signal.addEventListener("abort", item.onAbort, { once: true });
      }
      this.queue.push(item as QueuedTask<unknown>);
      void this.drain();
    });
  }

  /** Apply server feedback to every later request, including requests from other clients. */
  observeResponse(response: Response): void {
    const retryAfter = response.headers.get("Retry-After");
    if (retryAfter !== null) {
      const delay = parseRetryAfter(retryAfter, this.now());
      if (delay !== undefined)
        this.cooldownUntil = Math.max(this.cooldownUntil, this.now() + delay);
    }

    const remaining = response.headers.get("RateLimit-Remaining");
    const reset = response.headers.get("RateLimit-Reset");
    if (remaining?.trim() === "0" && reset !== null) {
      const delay = parseRateLimitReset(reset, this.now());
      if (delay !== undefined)
        this.cooldownUntil = Math.max(this.cooldownUntil, this.now() + delay);
    }
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.active < this.maxConcurrency && this.queue.length > 0) {
        const wait = Math.max(this.nextStartAt, this.cooldownUntil) - this.now();
        if (wait > 0) {
          const waitController = new AbortController();
          this.waitController = waitController;
          try {
            await this.sleep(wait, waitController.signal);
          } catch (error) {
            if (!waitController.signal.aborted) throw error;
          } finally {
            if (this.waitController === waitController) this.waitController = undefined;
          }
          // A response can extend the cooldown while this pacing wait is in progress.
          if (this.queue.length > 0 && Math.max(this.nextStartAt, this.cooldownUntil) > this.now())
            continue;
        }
        if (this.queue.length === 0) continue;

        const item = this.queue.shift();
        if (!item) continue;
        if (item.signal?.aborted) {
          item.onAbort?.();
          continue;
        }
        if (item.signal && item.onAbort) item.signal.removeEventListener("abort", item.onAbort);
        this.active += 1;
        this.nextStartAt = Math.max(this.nextStartAt, this.now()) + this.minIntervalMs;
        void this.run(item);
      }
    } catch (error) {
      while (this.queue.length > 0) {
        const item = this.queue.shift();
        if (!item) continue;
        if (item.signal && item.onAbort) item.signal.removeEventListener("abort", item.onAbort);
        item.reject(error);
      }
    } finally {
      this.draining = false;
      if (this.active < this.maxConcurrency && this.queue.length > 0) void this.drain();
    }
  }

  private async run(item: QueuedTask<unknown>): Promise<void> {
    try {
      if (item.signal?.aborted) throw abortError();
      item.resolve(await item.task());
    } catch (error) {
      item.reject(error);
    } finally {
      this.active -= 1;
      void this.drain();
    }
  }
}

function parseRetryAfter(value: string, now: number): number | undefined {
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

function parseRateLimitReset(value: string, now: number): number | undefined {
  const number = Number(value.trim());
  if (!Number.isFinite(number) || number < 0) return undefined;
  return Math.max(0, number * 1_000 - now);
}

export function abortError(): DOMException {
  return new DOMException("The operation was aborted", "AbortError");
}

export const defaultRequestScheduler = new RequestScheduler();
