/**
 * Single-value in-memory cache for an expensive async load.
 *
 * - Concurrent callers share one in-flight load instead of each starting
 *   their own (no stampede when the value expires under traffic).
 * - For `staleWhileRevalidateMs` after the TTL, callers get the previous
 *   value immediately while one background refresh runs.
 * - If a refresh fails, the previous value keeps being served until it is
 *   `ttlMs + staleIfErrorMs` old; after that the error is surfaced.
 */
function createRefreshingCache(options) {
  const load = options.load;
  const ttlMs = Math.max(0, Number(options.ttlMs) || 0);
  const staleWhileRevalidateMs = Math.max(
    0,
    Number(options.staleWhileRevalidateMs) || 0
  );
  const staleIfErrorMs = Math.max(0, Number(options.staleIfErrorMs) || 0);
  const now = options.now || Date.now;
  const onRefreshError = options.onRefreshError || (() => undefined);

  const state = {
    hasValue: false,
    value: undefined,
    loadedAt: 0,
    pending: null,
    generation: 0,
  };

  function refresh() {
    if (state.pending) {
      return state.pending;
    }

    const generation = state.generation;
    const pending = Promise.resolve()
      .then(() => load())
      .then((value) => {
        if (generation === state.generation) {
          state.hasValue = true;
          state.value = value;
          state.loadedAt = now();
        }

        return value;
      })
      .finally(() => {
        if (state.pending === pending) {
          state.pending = null;
        }
      });

    state.pending = pending;
    return pending;
  }

  async function get() {
    if (state.hasValue) {
      const age = now() - state.loadedAt;

      if (age < ttlMs) {
        return state.value;
      }

      if (age < ttlMs + staleWhileRevalidateMs) {
        refresh().catch((error) => {
          onRefreshError(error, { servedStale: true });
        });
        return state.value;
      }
    }

    try {
      return await refresh();
    } catch (error) {
      if (
        state.hasValue &&
        now() - state.loadedAt < ttlMs + staleIfErrorMs
      ) {
        onRefreshError(error, { servedStale: true });
        return state.value;
      }

      throw error;
    }
  }

  function clear() {
    state.generation += 1;
    state.hasValue = false;
    state.value = undefined;
    state.loadedAt = 0;
    state.pending = null;
  }

  function status() {
    const current = now();
    const expiresAt = state.hasValue ? state.loadedAt + ttlMs : 0;

    return {
      hasValue: state.hasValue,
      isRefreshInFlight: Boolean(state.pending),
      loadedAt: state.hasValue ? state.loadedAt : 0,
      expiresAt,
      ttlMs,
      remainingTtlMs: state.hasValue ? Math.max(0, expiresAt - current) : 0,
    };
  }

  return {
    clear,
    get,
    status,
  };
}

module.exports = {
  createRefreshingCache,
};
