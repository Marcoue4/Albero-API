const test = require("node:test");
const assert = require("node:assert/strict");

const { createRefreshingCache } = require("../../src/lib/refreshingCache");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test("concurrent callers share a single in-flight load", async () => {
  let loads = 0;
  const gate = deferred();
  const cache = createRefreshingCache({
    ttlMs: 1000,
    load: async () => {
      loads += 1;
      await gate.promise;
      return `value-${loads}`;
    },
  });

  const callers = [cache.get(), cache.get(), cache.get()];
  await flush();
  assert.equal(loads, 1);
  assert.equal(cache.status().isRefreshInFlight, true);

  gate.resolve();
  assert.deepEqual(await Promise.all(callers), ["value-1", "value-1", "value-1"]);
  assert.equal(await cache.get(), "value-1");
  assert.equal(loads, 1);
  assert.equal(cache.status().isRefreshInFlight, false);
});

test("serves the previous value while one background refresh runs", async () => {
  let clock = 0;
  let loads = 0;
  let gate = null;
  const cache = createRefreshingCache({
    ttlMs: 100,
    staleWhileRevalidateMs: 50,
    now: () => clock,
    load: async () => {
      loads += 1;
      const value = `value-${loads}`;

      if (gate) {
        await gate.promise;
      }

      return value;
    },
  });

  assert.equal(await cache.get(), "value-1");

  clock = 120;
  gate = deferred();
  assert.equal(await cache.get(), "value-1");
  assert.equal(await cache.get(), "value-1");
  await flush();
  assert.equal(loads, 2);

  gate.resolve();
  await flush();
  assert.equal(await cache.get(), "value-2");
  assert.equal(loads, 2);
});

test("waits for a fresh value once the stale window has passed", async () => {
  let clock = 0;
  let loads = 0;
  const cache = createRefreshingCache({
    ttlMs: 100,
    staleWhileRevalidateMs: 50,
    now: () => clock,
    load: async () => {
      loads += 1;
      return `value-${loads}`;
    },
  });

  assert.equal(await cache.get(), "value-1");
  clock = 151;
  assert.equal(await cache.get(), "value-2");
});

test("a failed background refresh keeps the previous value and is reported", async () => {
  let clock = 0;
  let fail = false;
  const reported = [];
  const cache = createRefreshingCache({
    ttlMs: 100,
    staleWhileRevalidateMs: 50,
    now: () => clock,
    onRefreshError: (error) => reported.push(error.message),
    load: async () => {
      if (fail) {
        throw new Error("database offline");
      }

      return "good";
    },
  });

  assert.equal(await cache.get(), "good");
  fail = true;
  clock = 120;
  assert.equal(await cache.get(), "good");
  await flush();
  assert.deepEqual(reported, ["database offline"]);
});

test("serves the previous value on error only inside the stale-if-error window", async () => {
  let clock = 0;
  let fail = false;
  const cache = createRefreshingCache({
    ttlMs: 100,
    staleIfErrorMs: 300,
    now: () => clock,
    load: async () => {
      if (fail) {
        throw new Error("database offline");
      }

      return "good";
    },
  });

  assert.equal(await cache.get(), "good");
  fail = true;

  clock = 250;
  assert.equal(await cache.get(), "good");

  clock = 401;
  await assert.rejects(cache.get(), /database offline/);
});

test("the first load surfaces its error and the next call retries", async () => {
  let attempts = 0;
  const cache = createRefreshingCache({
    ttlMs: 100,
    staleIfErrorMs: 300,
    load: async () => {
      attempts += 1;

      if (attempts === 1) {
        throw new Error("cold start failure");
      }

      return "recovered";
    },
  });

  await assert.rejects(cache.get(), /cold start failure/);
  assert.equal(await cache.get(), "recovered");
});

test("clear discards the value and ignores a load that was already running", async () => {
  let loads = 0;
  const gate = deferred();
  const cache = createRefreshingCache({
    ttlMs: 1000,
    load: async () => {
      loads += 1;

      if (loads === 1) {
        await gate.promise;
        return "old";
      }

      return "new";
    },
  });

  const first = cache.get();
  await flush();
  cache.clear();
  gate.resolve();
  assert.equal(await first, "old");

  assert.equal(cache.status().hasValue, false);
  assert.equal(await cache.get(), "new");
});
