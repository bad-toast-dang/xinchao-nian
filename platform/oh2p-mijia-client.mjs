// MCP client for private Mijia device & manual scene service.

function parseMcpText(result) {
  const content = result?.result?.content ?? result?.content ?? [];
  return content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

function parseMcpResponse(rawText) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) return null;
  const sseLine = trimmed.split(/\r?\n/).find((line) => line.startsWith('data:'));
  return JSON.parse(sseLine ? sseLine.slice(5).trim() : trimmed);
}

export function createMijiaClient({ url, token = '', timeoutMs = 10_000, fetchImpl = fetch } = {}) {
  if (!url) {
    throw new Error('OH2P_MIJIA_MCP_URL is required');
  }
  let sessionId = null;
  let stateless = false;
  let initPromise = null;

  async function post(payload, expectBody = true) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;

    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`Mijia MCP failed: HTTP ${response.status}`);
    }
    sessionId = response.headers?.get?.('mcp-session-id') ?? sessionId;
    if (!expectBody) return null;
    const text = await response.text();
    return text ? parseMcpResponse(text) : null;
  }

  async function initialize() {
    if (sessionId || stateless) return;
    if (!initPromise) {
      initPromise = (async () => {
        await post({
          jsonrpc: '2.0',
          id: Date.now(),
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'stackchan-oh2p', version: '1.0.0' },
          },
        });
        stateless = !sessionId;
        await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, false);
      })().finally(() => { initPromise = null; });
    }
    return initPromise;
  }

  async function callTool(name, args = {}, { idempotent = true } = {}) {
    await initialize();
    try {
      const reply = await post({
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: { name, arguments: args },
      });
      if (reply?.error || reply?.result?.isError) {
        throw new Error(reply?.error?.message || parseMcpText(reply) || `Mijia tool ${name} failed`);
      }
      return reply;
    } catch (error) {
      if (idempotent && /HTTP (400|401|404)/.test(error.message)) {
        sessionId = null;
        stateless = false;
        await initialize();
        const retry = await post({
          jsonrpc: '2.0',
          id: Date.now(),
          method: 'tools/call',
          params: { name, arguments: args },
        });
        if (retry?.error || retry?.result?.isError) {
          throw new Error(retry?.error?.message || parseMcpText(retry) || `Mijia tool ${name} failed`);
        }
        return retry;
      }
      throw error;
    }
  }

  function parseJsonOrText(reply, key) {
    const structured = reply?.result?.structuredContent?.[key];
    if (Array.isArray(structured)) return structured;
    const text = parseMcpText(reply);
    if (!text) return [];
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed;
      if (Array.isArray(parsed?.[key])) return parsed[key];
    } catch {
      // Fallback: newline list
    }
    return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((name) => ({ name }));
  }

  return {
    async listDevices() {
      const reply = await callTool('mijia_list_devices', {}, { idempotent: true });
      return parseJsonOrText(reply, 'devices');
    },
    async listScenes() {
      const reply = await callTool('mijia_list_scenes', {}, { idempotent: true });
      return parseJsonOrText(reply, 'scenes');
    },
    async controlDevice({ deviceId, name, power }) {
      const reply = await callTool(
        'mijia_control_device',
        { device_id: deviceId, name, power },
        { idempotent: false },
      );
      return { ok: true, text: parseMcpText(reply) };
    },
    async runScene({ sceneId, name }) {
      const reply = await callTool(
        'mijia_run_scene',
        { scene_id: sceneId, name },
        { idempotent: false },
      );
      return { ok: true, text: parseMcpText(reply) };
    },
  };
}
