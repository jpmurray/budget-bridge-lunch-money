import assert from "node:assert/strict";
import test from "node:test";

import { RequestScheduler } from "../src/request-queue.js";

test("shares concurrency and start pacing across scheduled attempts", async () => {
  let now = 0;
  const starts: number[] = [];
  let active = 0;
  let peak = 0;
  const scheduler = new RequestScheduler({
    maxConcurrency: 2,
    minIntervalMs: 100,
    now: () => now,
    sleep: async (milliseconds) => {
      now += milliseconds;
    },
  });
  const blockers: Array<() => void> = [];
  const tasks = Array.from({ length: 3 }, () =>
    scheduler.schedule(
      () =>
        new Promise<void>((resolve) => {
          starts.push(now);
          active += 1;
          peak = Math.max(peak, active);
          blockers.push(() => {
            active -= 1;
            resolve();
          });
        }),
    ),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(peak, 2);
  assert.deepEqual(starts, [0, 100]);
  blockers.shift()?.();
  blockers.shift()?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(starts, [0, 100, 200]);
  blockers.shift()?.();
  await Promise.all(tasks);
  assert.deepEqual(starts, [0, 100, 200]);
});

test("applies an epoch RateLimit-Reset as shared cooldown", async () => {
  let now = 1_000_000;
  const waits: number[] = [];
  const scheduler = new RequestScheduler({
    minIntervalMs: 0,
    now: () => now,
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
      now += milliseconds;
    },
  });
  await scheduler.schedule(async () => {
    const response = new Response("busy", {
      status: 429,
      headers: { "RateLimit-Remaining": "0", "RateLimit-Reset": "1005" },
    });
    scheduler.observeResponse(response);
    return response;
  });
  await scheduler.schedule(async () => new Response("ok"));
  assert.deepEqual(waits, [5_000]);
});

test("rechecks a cooldown extended while a pacing wait is in progress", async () => {
  let now = 0;
  const waits: number[] = [];
  let extend = true;
  const scheduler = new RequestScheduler({
    minIntervalMs: 10,
    now: () => now,
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
      now += milliseconds;
      if (extend) {
        extend = false;
        scheduler.observeResponse(new Response("busy", { headers: { "Retry-After": "5" } }));
      }
    },
  });
  await Promise.all([
    scheduler.schedule(async () => new Response("first")),
    scheduler.schedule(async () => new Response("second")),
  ]);
  assert.deepEqual(waits, [10, 5_000]);
});

test("cancels a queued request without starting it", async () => {
  let release!: () => void;
  const scheduler = new RequestScheduler({ maxConcurrency: 1, minIntervalMs: 0 });
  const running = scheduler.schedule(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  const controller = new AbortController();
  const queued = scheduler.schedule(
    async () => assert.fail("aborted request started"),
    controller.signal,
  );
  controller.abort();
  await assert.rejects(queued, { name: "AbortError" });
  release();
  await running;
});
