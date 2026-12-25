import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createOh2pSessionFactory } from './oh2p-voice.mjs';
import { createMijiaClient } from './oh2p-mijia-client.mjs';
import { createActionLedger, createStackChanMemoryManager } from './stackchan-memory-ops.mjs';

const MAX_BODY_BYTES = 16 * 1024;
const MAX_TEXT_UTF16 = 600;
const MAX_COMPLETED_TURNS = 512;
const COMPLETED_TURN_TTL_MS = 10 * 60 * 1000;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VALID_KINDS = new Set([
  'chat',
  'device',
  'scene',
  'memory_saved',
  'memory_updated',
  'clarify',
  'unavailable',
]);

function safeBearerEqual(expected, headerValue) {
  const match = /^Bearer\s+(.+)$/i.exec(String(headerValue ?? '').trim());
  const supplied = match?.[1]?.trim() ?? '';
  if (!expected || !supplied) return false;
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(supplied).digest();
  return timingSafeEqual(a, b);
}

function sendJson(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

async function readLimitedJson(request) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) return { tooLarge: true };
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks, total).toString('utf8');
  return { payload: JSON.parse(raw) };
}

export function createStackChanBridge({
  bridgeToken,
  sessionFactory = null,
  memoryManager = null,
  ledger = null,
  nowMs = () => Date.now(),
  mijiaPower = true,
} = {}) {
  if (!bridgeToken || String(bridgeToken).trim().length < 16) {
    throw new Error('STACKCHAN_BRIDGE_TOKEN (>= 16 chars) is required');
  }
  const factory = sessionFactory ?? createOh2pSessionFactory({ routePrefix: '/stackchan/' });
  const actionLedger = ledger ?? createActionLedger({ nowMs });
  const inFlightTurns = new Map();
  const completedTurns = new Map();

  function pruneCompleted(currentTime) {
    for (const [id, entry] of completedTurns) {
      if (completedTurns.size > MAX_COMPLETED_TURNS || currentTime - entry.at >= COMPLETED_TURN_TTL_MS) {
        completedTurns.delete(id);
      } else {
        break;
      }
    }
  }

  async function processTurn({ sessionId, turnId, text }) {
    if (memoryManager) {
      const memResult = await memoryManager.handleTurn({ sessionId, turnId, text });
      if (memResult) {
        return {
          turn_id: turnId,
          kind: VALID_KINDS.has(memResult.kind) ? memResult.kind : 'unavailable',
          text: String(memResult.text ?? '').trim() || '操作未能完成。',
        };
      }
    }

    const session = factory.createSession(sessionId);
    const mijiaLedgerKey = `mijia:${sessionId}:${turnId}`;
    const executeMijia = async (actionKind, target, fn) => {
      const existing = await actionLedger.get(mijiaLedgerKey);
      if (existing?.status === 'completed') return existing.result;
      if (existing?.status === 'pending') {
        throw new Error('Ambiguous pending Mijia write; refusing blind replay');
      }
      await actionLedger.markPending(mijiaLedgerKey, { actionKind, target: target?.name ?? target?.id ?? '' });
      try {
        const res = await fn();
        await actionLedger.markCompleted(mijiaLedgerKey, res);
        return res;
      } catch (error) {
        await actionLedger.markFailed(mijiaLedgerKey, error.message);
        throw error;
      }
    };

    try {
      const reply = await session.replyWithMeta(text, {
        turnId,
        power: mijiaPower,
        executeMijia,
      });
      const kind = VALID_KINDS.has(reply?.kind) ? reply.kind : 'chat';
      const replyText = String(reply?.text ?? '').trim() || '我暂时没有听清，可以再说一遍吗？';
      const out = { turn_id: turnId, kind, text: replyText };
      if (typeof reply?.emotion === 'string' && reply.emotion.trim()) {
        out.emotion = reply.emotion.trim();
      }
      if (Array.isArray(reply?.actions) && reply.actions.length > 0) {
        out.actions = reply.actions.slice(0, 6);
      }
      return out;
    } catch {
      return {
        turn_id: turnId,
        kind: 'unavailable',
        text: '抱歉，我现在连接不上对话服务，请稍后再试。',
      };
    }
  }

  async function handleRequest(incoming, outgoing) {
    if (!safeBearerEqual(bridgeToken, incoming.headers.authorization)) {
      return sendJson(outgoing, 401, { error: 'Unauthorized' });
    }
    if (incoming.url !== '/v1/turns') {
      return sendJson(outgoing, 404, { error: 'Not found' });
    }
    if (incoming.method !== 'POST') {
      return sendJson(outgoing, 405, { error: 'Method not allowed' });
    }

    let readResult;
    try {
      readResult = await readLimitedJson(incoming);
    } catch {
      return sendJson(outgoing, 400, { error: 'Invalid JSON' });
    }
    if (readResult.tooLarge) {
      incoming.resume();
      return sendJson(outgoing, 413, { error: 'Payload exceeds 16 KiB limit' });
    }

    const body = readResult.payload;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendJson(outgoing, 400, { error: 'Expected JSON object' });
    }
    const sessionId = typeof body.session_id === 'string' ? body.session_id.trim() : '';
    const turnId = typeof body.turn_id === 'string' ? body.turn_id.trim() : '';
    const rawText = body.text;
    if (!UUID_V4_RE.test(sessionId) || !UUID_V4_RE.test(turnId) || typeof rawText !== 'string') {
      return sendJson(outgoing, 400, { error: 'Invalid session_id, turn_id, or text' });
    }
    const text = rawText.trim();
    if (!text) {
      return sendJson(outgoing, 400, { error: 'text must be non-empty' });
    }
    if (rawText.length > MAX_TEXT_UTF16) {
      return sendJson(outgoing, 413, { error: 'text exceeds 600 UTF-16 code units' });
    }

    const now = nowMs();
    pruneCompleted(now);

    const completed = completedTurns.get(turnId);
    if (completed) {
      if (completed.text !== text || completed.sessionId !== sessionId) {
        return sendJson(outgoing, 409, { error: 'turn_id conflict with different payload' });
      }
      return sendJson(outgoing, 200, completed.reply);
    }

    const inflight = inFlightTurns.get(turnId);
    if (inflight) {
      if (inflight.text !== text || inflight.sessionId !== sessionId) {
        return sendJson(outgoing, 409, { error: 'turn_id conflict with different payload' });
      }
      const reply = await inflight.promise;
      return sendJson(outgoing, 200, reply);
    }

    const promise = processTurn({ sessionId, turnId, text }).then((reply) => {
      completedTurns.set(turnId, { sessionId, text, reply, at: nowMs() });
      pruneCompleted(nowMs());
      return reply;
    }).finally(() => {
      inFlightTurns.delete(turnId);
    });
    inFlightTurns.set(turnId, { sessionId, text, promise });

    const reply = await promise;
    return sendJson(outgoing, 200, reply);
  }

  return createServer({ headersTimeout: 10_000, requestTimeout: 30_000 }, (incoming, outgoing) => {
    handleRequest(incoming, outgoing).catch(() => {
      if (!outgoing.headersSent) sendJson(outgoing, 500, { error: 'Bridge internal error' });
      else outgoing.destroy();
    });
  });
}

async function main() {
  const host = (process.env.STACKCHAN_BRIDGE_HOST || '127.0.0.1').trim();
  const port = Number(process.env.STACKCHAN_BRIDGE_PORT || 18120);
  const bridgeToken = (process.env.STACKCHAN_BRIDGE_TOKEN || '').trim();
  const stackchanToken = (process.env.STACKCHAN_GATEWAY_TOKEN || '').trim();
  const mijiaUrl = (process.env.OH2P_MIJIA_MCP_URL || '').trim();
  const mijiaToken = (process.env.OH2P_MIJIA_MCP_TOKEN || '').trim();
  const mijiaClient = mijiaUrl && mijiaToken
    ? createMijiaClient({ url: mijiaUrl, token: mijiaToken })
    : null;
  const ledgerPath = (process.env.STACKCHAN_LEDGER_PATH || '').trim()
    || (process.env.STATE_DIRECTORY ? join(process.env.STATE_DIRECTORY, 'stackchan-actions.json') : '');
  const ledger = createActionLedger({ filePath: ledgerPath });

  const sessionFactory = createOh2pSessionFactory({
    gatewayUrl: (process.env.OH2P_VOICE_GATEWAY_URL || '').trim(),
    provider: (process.env.OH2P_VOICE_PROVIDER || 'gemini').trim(),
    model: (process.env.OH2P_VOICE_MODEL || 'gemini-2.5-flash').trim(),
    promptFile: (process.env.OH2P_VOICE_PROMPT_FILE || '').trim(),
    apiKey: (process.env.OH2P_VOICE_API_KEY || '').trim(),
    routePrefix: '/stackchan/',
    stackchanToken,
    mijiaClient,
  });

  const xinchaoBase = (process.env.XINCHAO_INTERNAL_URL || '').trim();
  const serviceToken = (process.env.XINCHAO_SERVICE_TOKEN || '').trim();
  const memoryManager = xinchaoBase && serviceToken
    ? createStackChanMemoryManager({
      xinchaoBase,
      serviceToken,
      memoryWriteEnabled: process.env.STACKCHAN_MEMORY_WRITE !== 'false',
      ledger,
    })
    : null;

  const server = createStackChanBridge({
    bridgeToken,
    sessionFactory,
    memoryManager,
    ledger,
    mijiaPower: process.env.OH2P_MIJIA_POWER !== 'false',
  });
  server.listen(port, host, () => {
    console.log(JSON.stringify({ event: 'stackchan_bridge_listening', host, port }));
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    console.error('StackChan bridge failed to start:', error.message);
    process.exit(1);
  });
}
