import assert from 'node:assert/strict';
import test from 'node:test';

import { Semaphore, createThrottle, parseRetryAfterMs } from '../dist/index.mjs';

test('parseRetryAfterMs handles numeric ms, delta-seconds, HTTP-date, and invalid inputs', () => {
  assert.equal(parseRetryAfterMs(1500, 1000), 1500);
  assert.equal(parseRetryAfterMs('3', 1000), 3000);
  assert.equal(parseRetryAfterMs('1.5', 1000), 1500);
  const future = new Date(10_000 + 4500).toUTCString();
  assert.equal(parseRetryAfterMs(future, 10_000), 4000);
  assert.equal(parseRetryAfterMs('0', 1000), 0);
  assert.equal(parseRetryAfterMs('not-a-date', 1000), 0);
  assert.equal(parseRetryAfterMs(null, 1000), 0);
});

test('Semaphore enforces capacity and cleans up aborted waiters without leaking permits', async () => {
  const sem = new Semaphore(1);
  await sem.acquire();
  assert.equal(sem.inUse, 1);

  const controller = new globalThis.AbortController();
  const abortedWait = sem.acquire(controller.signal);
  assert.equal(sem.queued, 1);
  controller.abort();
  await assert.rejects(abortedWait, { name: 'AbortError' });
  assert.equal(sem.queued, 0);

  sem.release();
  assert.equal(sem.inUse, 0);
  assert.equal(sem.tryAcquire(), true);
  sem.release();
});

test('createThrottle enforces both concurrency gate and sliding window rate limit', async () => {
  let clock = 1000;
  const delays = [];
  const events = [];
  const throttle = createThrottle({
    concurrency: 2,
    limit: 3,
    windowMs: 1000,
    now: () => clock,
    sleep: async (ms) => {
      delays.push(ms);
      clock += ms;
    },
    observe: (event) => events.push(event),
  });

  let active = 0;
  let maxActive = 0;
  const runItem = (id) =>
    throttle.run(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active--;
      return id;
    });

  const results = await Promise.all([runItem(1), runItem(2), runItem(3), runItem(4)]);
  assert.deepEqual(results, [1, 2, 3, 4]);
  assert.ok(maxActive <= 2);
  assert.deepEqual(delays, [1000]);
  assert.ok(events.some((event) => event.type === 'delayed' && event.waitMs === 1000));
  assert.equal(throttle.stats().inFlight, 0);
});

test('createThrottle tryRun rejects non-blockingly under rate limit and Retry-After backoff', async () => {
  let clock = 5000;
  const throttle = createThrottle({
    concurrency: 2,
    limit: 1,
    windowMs: 2000,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });

  const first = await throttle.tryRun(async () => 'ok');
  assert.deepEqual(first, { accepted: true, value: 'ok' });

  const rateRejected = await throttle.tryRun(async () => 'nope');
  assert.equal(rateRejected.accepted, false);
  assert.equal(rateRejected.reason, 'rate_limit');
  assert.equal(rateRejected.retryAfterMs, 2000);

  clock += 2000;
  const backoffMs = throttle.notifyBackoff('5');
  assert.equal(backoffMs, 5000);
  const backoffRejected = await throttle.tryRun(async () => 'blocked');
  assert.equal(backoffRejected.accepted, false);
  assert.equal(backoffRejected.reason, 'backoff');
  assert.equal(backoffRejected.retryAfterMs, 5000);

  const delayed = await throttle.run(async () => 'after-backoff');
  assert.equal(delayed, 'after-backoff');
  assert.equal(clock, 12000);
});
