import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { completionText, createCompletionObserver, mayInjectRecall, openingContextText, relatedMemoryText, userTurn, withNow, withTurnText } from './aru-chat-turn.mjs';
import { importantMemory } from './aru-chat-memory.mjs';

const MAX_BODY = 32 * 1024 * 1024;
const MAX_OBSERVED_JSON = 128 * 1024;
const MAX_PENDING = 32;
const MAX_TURNS = 1024;
const TURN_TTL = 24 * 60 * 60 * 1000;
const MAX_CHAT_MS = 240_000;
const ROUTE = /^\/(?:(speaker|stackchan)\/)?(gemini|deepseek)\/v1\/(models|chat\/completions)$/;
const SPEAKER_SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CONNECT_TIMEOUT_MS = 1200;
const CONTEXT_TIMEOUT_MS = 10_000;
const CONTEXT_TTL = 15 * 60 * 1000;
const SOURCE = 'aru-chat-hook';
const OPENING_TIMEOUT_PROMPT = '【心潮·首轮交接补取】这是新对话的第一轮。回复前，通过心潮 MCP 调用一次 xinchao_context，参数为 {"mode":"session_start","scope":"aru_opening","force":true}。读完开场交接再回答当前消息。若工具不支持这些参数或调用失败，直接回复。';
const RECALL_UNAVAILABLE_PROMPT = '【心潮·记忆召回提示】当前长期记忆检索暂不可用。如果用户明确问到过去的个人记忆，请如实说明暂时查不到，不要编造或当作确定事实。';

function safeTokenEqual(expected, supplied) {
  if (typeof expected !== 'string' || typeof supplied !== 'string' || !expected || !supplied) return false;
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(supplied).digest();
  return timingSafeEqual(a, b);
}

function response(outgoing, status, json) {
  outgoing.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  outgoing.end(JSON.stringify(json));
}

function errorResponse(outgoing, status, message) {
  response(outgoing, status, { error: { type: 'aru_chat_gateway', message } });
}

async function requestBody(incoming) {
  const chunks = [];
  let length = 0;
  for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_BODY) return null;
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, length));
}

export async function createAruChatGateway({
  owner, serviceToken, turnSecret, stateDirectory,
  geminiBase = 'http://127.0.0.1:4180', deepseekBase = 'https://api.deepseek.com',
  xinchaoBase = 'http://127.0.0.1:18110',
  nowProviders = [], contextProviders = [], speakerEnabled = false,
  stackchanEnabled = false, stackchanToken = '', stackchanMemoryRead = true,
  contextTimeoutMs = CONTEXT_TIMEOUT_MS,
  instrument = (name, fields) => console.log(JSON.stringify({ event: name, ...fields })),
}) {
  if (!owner || serviceToken.length < 32 || turnSecret.length < 32 || !stateDirectory) {
    throw new Error('Aru chat gateway configuration is incomplete');
  }

  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  const ledger = join(stateDirectory, 'turns.json');
  let completed = new Map();
  try {
    const stored = JSON.parse(await readFile(ledger, 'utf8'));
    const threshold = Date.now() - TURN_TTL;
    completed = new Map(Object.entries(stored).filter(([key, at]) => /^[a-f0-9]{64}$/.test(key) && Number.isFinite(at) && at >= threshold).slice(-MAX_TURNS));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Aru chat turn ledger is unavailable');
  }

  const announced = new Map();
  const stateRecipients = new Set(nowProviders);
  const contextRecipients = new Set(contextProviders);
  const jobs = [];
  let working = false;
  let persistence = Promise.resolve();

  function markCompleted(id) {
    const stamp = Date.now();
    completed.set(id, stamp);
    for (const [key, at] of completed) {
      if (completed.size > MAX_TURNS || at < stamp - TURN_TTL) completed.delete(key);
      else break;
    }
    const snapshot = JSON.stringify(Object.fromEntries(completed));
    persistence = persistence.catch(() => {}).then(async () => {
      await writeFile(ledger + '.next', snapshot, { mode: 0o600 });
      await rename(ledger + '.next', ledger);
    });
    return persistence;
  }

  async function xinchao(path, { body, timeout = CONNECT_TIMEOUT_MS } = {}) {
    const headers = { Authorization: 'Bearer ' + serviceToken, Accept: 'application/json, text/event-stream' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const signal = AbortSignal.timeout(timeout);
    try {
      const reply = await fetch(xinchaoBase + path, {
        method: body === undefined ? 'GET' : 'POST', headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error', signal,
      });
      if (!reply.ok) throw new Error('Xinchao did not accept the request');
      return await reply.json();
    } catch (error) {
      // Fetch can report a generic AbortError if the deadline expires while reading the body.
      throw signal.aborted ? signal.reason : error;
    }
  }

  function readOpeningContext(turn, entry) {
    if (!entry.openingContext && turn.opening) {
      // The context endpoint records delivery when read. Retries reuse this result.
      const path = '/v1/context?mode=session_start&session_id=aru-start-' + turn.id;
      entry.openingContext = xinchao(path, { timeout: contextTimeoutMs }).then((envelope) => ({
        text: openingContextText(envelope), envelopeExpiry: Date.parse(envelope?.expiresAt ?? ''),
      })).catch((error) => {
        const timedOut = error?.name === 'TimeoutError';
        instrument('aru_chat_hook_context_unavailable', { reason: timedOut ? 'timeout' : 'request_failed' });
        return timedOut ? { timedOut: true } : null;
      }).then((result) => {
        if (!result) {
          entry.openingContext = null;
          return null;
        }
        const now = Date.now();
        const { envelopeExpiry } = result;
        const expiresAt = Math.min(now + CONTEXT_TTL, Number.isFinite(envelopeExpiry) ? envelopeExpiry : Infinity);
        const timer = setTimeout(() => { entry.openingContext = null; }, Math.max(0, expiresAt - now));
        timer.unref();
        return { ...result, expiresAt };
      });
    }
    return entry.openingContext;
  }

  async function beforeTurn(turn, turnScope) {
    const { sessionId, provider, speaker, stackchan } = turnScope;
    const now = Date.now();
    const earlier = announced.get(turn.id);
    let entry = earlier && now - earlier.at < TURN_TTL ? earlier : null;
    if (!entry) {
      if (turn.continuation) return {};
      entry = { at: now, snapshot: null, openingContext: null, recall: null };
      announced.set(turn.id, entry);
      if (announced.size > MAX_TURNS) announced.delete(announced.keys().next().value);
      entry.heartbeat = xinchao('/v1/heartbeat', { body: { event_id: 'pre-' + turn.id, session_id: sessionId } }).catch(() => {
        instrument('aru_chat_hook_heartbeat_unavailable', {});
      });
    }
    await entry.heartbeat;
    const mayInjectNow = stateRecipients.has(provider) || Boolean(stackchan);
    if (mayInjectNow && !turn.continuation && !entry.snapshot) {
      entry.snapshot = xinchao('/v1/now').catch(() => {
        entry.snapshot = null;
        instrument('aru_chat_hook_now_unavailable', {});
      });
    }
    const mayInjectContext = !speaker && contextRecipients.has(provider) && (turn.opening || turn.continuation);
    const shouldRecall = Boolean(stackchan && stackchanMemoryRead && mayInjectRecall(turn, turnScope));
    if (shouldRecall && !entry.recall) {
      entry.recall = xinchao('/v1/hook-recall', { body: { query: turn.text }, timeout: 5000 })
        .then((res) => ({ ok: true, text: relatedMemoryText(res?.matches) }))
        .catch(() => {
          instrument('aru_chat_hook_recall_unavailable', { provider });
          return { ok: false, text: '' };
        });
    }
    const [snapshot, openingContext, recall] = await Promise.all([
      mayInjectNow ? entry.snapshot : null,
      mayInjectContext ? readOpeningContext(turn, entry) : null,
      shouldRecall ? entry.recall : null,
    ]);
    const current = openingContext?.expiresAt > Date.now() ? openingContext : null;
    return { snapshot, context: current?.text, fallback: turn.opening && current?.timedOut, recall };
  }

  async function finishTurn({ turn, turnScope, visible }) {
    const exchange = '她说：' + turn.text + ' 他回：' + visible;
    try {
      await xinchao('/v1/conversation-event', {
        body: { event_id: 'post-' + turn.id, session_id: turnScope.sessionId, exchange }, timeout: 40_000,
      });
      instrument('aru_chat_hook_event_saved', { provider: turnScope.provider });
    } catch {
      instrument('aru_chat_hook_event_failed', { provider: turnScope.provider });
    }

    if (turnScope.speaker) return;
    try {
      const candidate = importantMemory(turn.text, visible);
      if (!candidate) return;
      const reply = await xinchao('/mcp', {
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
          name: 'hold', arguments: { ...candidate, auto: true, source: SOURCE },
        } },
        timeout: 30_000,
      });
      const saved = !reply.error && !reply.result?.isError && reply.result?.content?.some(({ text }) => typeof text === 'string' && /(?:新建|合并)→/.test(text));
      instrument(saved ? 'aru_chat_hook_memory_saved' : 'aru_chat_hook_memory_declined', { provider: turnScope.provider });
    } catch {
      instrument('aru_chat_hook_memory_failed', { provider: turnScope.provider });
    }
  }

  async function work() {
    if (working) return;
    working = true;
    try {
      while (jobs.length) {
        const { durablyMarked, ...job } = jobs.shift();
        try {
          await durablyMarked;
          await finishTurn(job);
        } catch {
          instrument('aru_chat_hook_background_failed', {});
        }
      }
    } finally {
      working = false;
    }
  }

  function complete(turn, turnScope, visible) {
    if (!turn || !visible || jobs.length >= MAX_PENDING) return;
    const previous = Math.max(completed.get(turn.id) ?? 0, completed.get(turn.legacyId) ?? 0, completed.get(turn.previousId) ?? 0);
    if (previous && Date.now() - previous < TURN_TTL) return;
    jobs.push({ turn, turnScope, visible, durablyMarked: markCompleted(turn.id) });
    void work();
  }

  async function handle(incoming, outgoing) {
    if (incoming.headers['tailscale-user-login']?.toLowerCase() !== owner.toLowerCase()) {
      return errorResponse(outgoing, 403, 'Tailscale owner required');
    }
    const route = ROUTE.exec(incoming.url ?? '');
    if (!route) return errorResponse(outgoing, 404, 'Unknown provider endpoint');
    const [, routeGroup, provider, resource] = route;
    const speaker = routeGroup === 'speaker';
    const stackchan = routeGroup === 'stackchan';
    const isChat = resource !== 'models';
    if (speaker && (!speakerEnabled || !isChat)) return errorResponse(outgoing, 404, 'Unknown provider endpoint');
    if (stackchan && (!stackchanEnabled || !isChat)) return errorResponse(outgoing, 404, 'Unknown provider endpoint');
    if (incoming.method !== (isChat ? 'POST' : 'GET')) return errorResponse(outgoing, 405, 'Method not allowed');
    if (stackchan) {
      const suppliedToken = incoming.headers['x-stackchan-token'];
      if (!stackchanToken || stackchanToken.length < 16 || !safeTokenEqual(stackchanToken, String(suppliedToken ?? ''))) {
        return errorResponse(outgoing, 401, 'Invalid StackChan gateway token');
      }
    }
    const speakerSession = incoming.headers['x-xinchao-speaker-session'];
    if ((speaker || stackchan) && !SPEAKER_SESSION.test(speakerSession ?? '')) {
      return errorResponse(outgoing, 400, 'Speaker session is required');
    }
    const stackChanTurnId = incoming.headers['x-stackchan-turn-id'];
    if (stackchan && !SPEAKER_SESSION.test(stackChanTurnId ?? '')) {
      return errorResponse(outgoing, 400, 'StackChan turn id is required');
    }
    const headers = {};
    if (provider === 'gemini') headers['Tailscale-User-Login'] = owner;
    else {
      const key = /^Bearer (sk-[a-zA-Z0-9_-]{12,128})$/i.exec(incoming.headers.authorization ?? '')?.[1];
      if (!key) return errorResponse(outgoing, 401, 'Enter your existing DeepSeek API key');
      headers.Authorization = 'Bearer ' + key;
    }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), MAX_CHAT_MS);
    let disconnected = false;
    outgoing.once('close', () => {
      if (!outgoing.writableFinished) { disconnected = true; abort.abort(); }
    });
    let turn = null;
    let turnScope = null;
    let nowInjected = false;
    let contextInjected = false;
    let fallbackInjected = false;
    let body;
    try {
      if (isChat) {
        let payload;
        try { payload = await requestBody(incoming); } catch { return errorResponse(outgoing, 400, 'Invalid JSON'); }
        if (payload === null) { incoming.resume(); return errorResponse(outgoing, 413, 'Chat request too large'); }
        if (!payload || !Array.isArray(payload.messages)) return errorResponse(outgoing, 400, 'Expected chat messages');
        turnScope = stackchan
          ? { profile: { id: 'stackchan', conversationId: speakerSession }, sessionId: 'stackchan-' + speakerSession, provider, speaker: true, stackchan: true, turnId: stackChanTurnId }
          : speaker
            ? { profile: { id: 'lan-oh2p', conversationId: speakerSession }, sessionId: 'oh2p-' + speakerSession, provider, speaker }
            : { profile: 'lan-aru-hooks', sessionId: 'aru-hook-lan', provider };
        turn = userTurn(payload, turnScope.profile, turnSecret, stackchan ? { turnId: stackChanTurnId } : undefined);
        if (turn) {
          const { snapshot, context, fallback, recall } = await beforeTurn(turn, turnScope);
          const withState = withNow(payload, turn, snapshot);
          const withRecall = recall?.text
            ? withTurnText(withState, turn, recall.text)
            : (stackchan && stackchanMemoryRead && recall && !recall.ok && /记得|记忆|喜欢|之前|上次|刚才/.test(turn.text))
              ? withTurnText(withState, turn, RECALL_UNAVAILABLE_PROMPT)
              : withState;
          const enriched = withTurnText(withRecall, turn, context);
          nowInjected = withState !== payload;
          contextInjected = enriched !== withRecall;
          payload = fallback ? withTurnText(enriched, turn, OPENING_TIMEOUT_PROMPT) : enriched;
          fallbackInjected = payload !== enriched;
        }
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(payload);
      }

      const origin = provider === 'gemini' ? geminiBase : deepseekBase;
      const upstream = await fetch(origin + '/v1/' + resource, { method: incoming.method, headers, body, redirect: 'error', signal: abort.signal });
      if (disconnected) return;
      if (turn && upstream.ok) {
        instrument('aru_chat_hook_chat_forwarded', {
          provider, status: upstream.status, now_injected: nowInjected, opening_turn: turn.opening, context_injected: contextInjected,
        });
        if (fallbackInjected) instrument('aru_chat_hook_context_fallback_prompt', { provider });
      }
      const type = upstream.headers.get('content-type') ?? 'application/json';
      const responseHeaders = { 'Cache-Control': 'no-store', 'Content-Type': type };
      for (const header of ['retry-after', 'x-aru-upstream']) {
        const value = upstream.headers.get(header);
        if (value) responseHeaders[header] = value;
      }
      outgoing.writeHead(upstream.status, responseHeaders);
      const observe = Boolean(turn && upstream.ok);
      const stream = observe && type.startsWith('text/event-stream') ? createCompletionObserver() : null;
      let bytes = [];
      let size = 0;
      for await (const chunk of upstream.body ?? []) {
        if (disconnected) return;
        if (stream) stream.push(chunk);
        else if (observe && bytes) {
          size += chunk.length;
          if (size <= MAX_OBSERVED_JSON) bytes.push(chunk);
          else bytes = null;
        }
        if (!outgoing.write(chunk)) {
          await new Promise((resolve) => {
            function resume() { outgoing.off('drain', resume); outgoing.off('close', resume); resolve(); }
            outgoing.once('drain', resume);
            outgoing.once('close', resume);
          });
        }
      }
      if (disconnected) return;
      let visible = stream?.finish() ?? null;
      if (observe && !stream && bytes?.length) {
        try { visible = completionText(JSON.parse(Buffer.concat(bytes))); } catch { /* pass upstream bytes through */ }
      }
      if (visible) outgoing.once('finish', () => complete(turn, turnScope, visible));
      outgoing.end();
    } catch {
      if (!outgoing.headersSent && !disconnected) errorResponse(outgoing, 502, 'Chat provider unavailable');
      else if (!disconnected) outgoing.destroy();
    } finally {
      clearTimeout(timer);
    }
  }

  return createServer({ headersTimeout: 15_000, requestTimeout: 60_000 }, (incoming, outgoing) => {
    handle(incoming, outgoing).catch(() => {
      if (outgoing.headersSent) outgoing.destroy();
      else errorResponse(outgoing, 500, 'Aru chat gateway unavailable');
    });
  });
}

async function main() {
  const credential = (file) => readFile(join(process.env.CREDENTIALS_DIRECTORY, file), 'utf8').then((text) => text.trim());
  const optionalCredential = (file) => credential(file).catch(() => '');
  const providers = (name) => (process.env[name] ?? '').split(',').map((provider) => provider.trim()).filter((provider) => ['gemini', 'deepseek'].includes(provider));
  const stackchanToken = (process.env.STACKCHAN_GATEWAY_TOKEN ?? '').trim() || await optionalCredential('stackchan-gateway-token');
  const server = await createAruChatGateway({
    owner: process.env.XINCHAO_TAILSCALE_OWNER?.trim(), serviceToken: await credential('xinchao-service-token'),
    turnSecret: await credential('turn-secret'), stateDirectory: process.env.STATE_DIRECTORY,
    nowProviders: providers('ARU_CHAT_NOW_PROVIDERS'), contextProviders: providers('ARU_CHAT_CONTEXT_PROVIDERS'),
    speakerEnabled: process.env.ARU_CHAT_SPEAKER_ENABLED === 'true',
    stackchanEnabled: process.env.STACKCHAN_ENABLED === 'true',
    stackchanToken,
    stackchanMemoryRead: process.env.STACKCHAN_MEMORY_READ !== 'false',
  });
  server.on('error', fail).listen(18115, '127.0.0.1');
}

function fail() {
  console.error('Aru chat gateway failed to start');
  process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main().catch(fail);
