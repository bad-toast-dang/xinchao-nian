// Bounded hook-recall HTTP handler shared by xinchao server and tests.

export function createHookRecallHandler({ ombre, readEnabled = true } = {}) {
  return async function handleHookRecall(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { status: 400, body: { error: 'invalid hook-recall body' } };
    }
    const keys = Object.keys(payload);
    if (keys.length !== 1 || keys[0] !== 'query') {
      return { status: 400, body: { error: 'body must strictly contain {"query": "..."}' } };
    }
    const query = typeof payload.query === 'string' ? payload.query.trim() : '';
    if (!query) {
      return { status: 400, body: { error: 'query must be a non-empty string' } };
    }
    if (!readEnabled || !ombre || typeof ombre.hookRecall !== 'function') {
      return { status: 503, body: { error: 'hook-recall unavailable', matches: [] } };
    }
    try {
      const result = await ombre.hookRecall(query);
      const matches = Array.isArray(result?.matches) ? result.matches.slice(0, 3) : [];
      return { status: 200, body: { matches } };
    } catch {
      return { status: 503, body: { error: 'hook-recall unavailable', matches: [] } };
    }
  };
}
