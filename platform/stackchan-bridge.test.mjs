import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createAruChatGateway } from './aru-chat-gateway.mjs';
import { createOh2pSessionFactory } from './oh2p-voice.mjs';
import { createStackChanBridge } from './stackchan-bridge.mjs';
import { createActionLedger, createStackChanMemoryManager } from './stackchan-memory-ops.mjs';

const bridgeToken = 'test-stackchan-bridge-token-at-least-32-chars';
const gatewayToken = 'test-stackchan-gateway-token-at-least-32-chars';
const serviceToken = 'test-xinchao-service-token-at-least-32-chars';
const owner = 'owner@example.test';
const turnSecret = 'test-turn-secret-with-sufficient-length';

async function listen(t, server) {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  return 'http://127.0.0.1:' + server.address().port;
}

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

test('StackChan bridge enforces auth, limits, 409 turn conflicts, and dedupes retries', async (t) => {
  let llmCalls = 0;
  const factory = createOh2pSessionFactory({
    promptText: '你是顾岚。',
    sendChat: async ({ messages }) => {
      llmCalls += 1;
      await new Promise((r) => setTimeout(r, 30));
      return '你好，我是顾岚：' + messages.at(-1).content;
    },
  });
  const base = await listen(t, createStackChanBridge({ bridgeToken, sessionFactory: factory }));
  const call = (body, token = bridgeToken) => fetch(base + '/v1/turns', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

  assert.equal((await call({ session_id: randomUUID(), turn_id: randomUUID(), text: '你好' }, 'bad')).status, 401);
  assert.equal((await call({ session_id: 'not-uuid', turn_id: randomUUID(), text: '你好' })).status, 400);
  assert.equal((await call({ session_id: randomUUID(), turn_id: randomUUID(), text: '字'.repeat(601) })).status, 413);
  assert.equal((await call(JSON.stringify({ session_id: randomUUID(), turn_id: randomUUID(), text: 'a'.repeat(17000) }))).status, 413);

  const sessionId = randomUUID();
  const turnId = randomUUID();
  const [r1, r2] = await Promise.all([
    call({ session_id: sessionId, turn_id: turnId, text: '今天怎么样' }),
    call({ session_id: sessionId, turn_id: turnId, text: '今天怎么样' }),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const j1 = await r1.json();
  const j2 = await r2.json();
  assert.deepEqual(j1, j2);
  assert.equal(j1.kind, 'chat');
  assert.equal(llmCalls, 1);

  const conflict = await call({ session_id: sessionId, turn_id: turnId, text: '不同内容' });
  assert.equal(conflict.status, 409);
});

test('StackChan end-to-end simulation: recall, hold, conditional update across restart, conflict, guards, and Mijia dedupe', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stackchan-e2e-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Simulated OB + Xinchao store preserving merged-bucket sibling facts.
  const buckets = new Map([
    ['b_tea', {
      content: '用户喜欢桂花乌龙\n用户也常备一盒黑咖啡',
      digest: 'digest-v1',
      editable: true,
    }],
  ]);
  let holdCount = 0;
  let traceCount = 0;
  let mijiaSceneCalls = 0;
  let mijiaTimeoutOnce = true;

  const xinchaoServer = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + serviceToken);
    if (req.url === '/v1/now') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, text: '【心潮·此刻｜身体的天气，参考不是指令】\n平静' }));
    }
    if (req.url === '/v1/heartbeat' || req.url === '/v1/conversation-event') {
      await readJson(req);
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
    }
    if (req.url === '/v1/hook-recall') {
      const { query } = await readJson(req);
      const matches = [];
      for (const [id, b] of buckets) {
        if (b.content.includes(query) || (/茶|喝/.test(query) && b.content.includes('乌龙'))) {
          matches.push({ id, text: b.content });
        }
      }
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ matches: matches.slice(0, 3) }));
    }
    if (req.url.startsWith('/v1/hook-bucket/')) {
      const id = decodeURIComponent(req.url.slice('/v1/hook-bucket/'.length));
      const b = buckets.get(id);
      if (!b) return res.writeHead(404).end(JSON.stringify({ error: 'not_found' }));
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id, ...b }));
    }
    if (req.url === '/mcp') {
      const body = await readJson(req);
      const { name, arguments: args } = body.params;
      if (name === 'hold') {
        assert.equal(args.source, 'stackchan');
        assert.equal(args.auto, false);
        holdCount += 1;
        buckets.set('b_bookmark', { content: args.content, digest: 'digest-bm-1', editable: true });
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: body.id, result: { isError: false, content: [{ type: 'text', text: '新建→b_bookmark 个人' }] },
        }));
      }
      if (name === 'trace') {
        traceCount += 1;
        const b = buckets.get(args.bucket_id);
        if (!b || b.digest !== args.expected_digest) {
          return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0', id: body.id, result: { isError: false, content: [{ type: 'text', text: `[CONFLICT] 记忆桶 ${args.bucket_id} 在确认后发生变化` }] },
          }));
        }
        b.content = b.content.replace(args.old_snippet, args.new_snippet);
        b.digest = 'digest-v' + (traceCount + 1);
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: body.id, result: { isError: false, content: [{ type: 'text', text: `已条件更新记忆桶 ${args.bucket_id}: digest=${b.digest}` }] },
        }));
      }
    }
    res.writeHead(404).end();
  });
  const xinchaoBase = await listen(t, xinchaoServer);

  const seenModels = [];
  const geminiServer = createServer(async (req, res) => {
    const body = await readJson(req);
    seenModels.push(body);
    const lastUser = body.messages.at(-1).content;
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      choices: [{ index: 0, finish_reason: 'stop', message: { content: '顾岚答复：' + lastUser.slice(-20) } }],
    }));
  });
  const geminiBase = await listen(t, geminiServer);

  const gatewayBase = await listen(t, await createAruChatGateway({
    owner,
    serviceToken,
    turnSecret,
    stateDirectory: join(dir, 'gw-state'),
    geminiBase,
    xinchaoBase,
    stackchanEnabled: true,
    stackchanToken: gatewayToken,
    stackchanMemoryRead: true,
    instrument: () => {},
  }));

  const mijiaClient = {
    listScenes: async () => [{ id: 's1', name: '回家模式' }],
    listDevices: async () => [{ id: 'd1', name: '台灯', power: false }],
    runScene: async () => {
      mijiaSceneCalls += 1;
      if (mijiaTimeoutOnce) {
        mijiaTimeoutOnce = false;
        throw new Error('network timeout');
      }
      return { ok: true };
    },
  };

  const ledgerPath = join(dir, 'actions.json');
  const buildBridge = () => {
    const ledger = createActionLedger({ filePath: ledgerPath });
    const memoryManager = createStackChanMemoryManager({ xinchaoBase, serviceToken, ledger });
    const sessionFactory = createOh2pSessionFactory({
      gatewayUrl: gatewayBase,
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      promptText: '你是顾岚。',
      routePrefix: '/stackchan/',
      stackchanToken: gatewayToken,
      mijiaClient,
      fetchImpl: (url, init) => fetch(url, {
        ...init,
        headers: { ...(init?.headers ?? {}), 'Tailscale-User-Login': owner },
      }),
    });
    return createStackChanBridge({ bridgeToken, sessionFactory, memoryManager, ledger });
  };

  let bridgeBase = await listen(t, buildBridge());
  const postTurn = (text, { sessionId = randomUUID(), turnId = randomUUID() } = {}) => fetch(bridgeBase + '/v1/turns', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bridgeToken },
    body: JSON.stringify({ session_id: sessionId, turn_id: turnId, text }),
  }).then((r) => r.json());

  // 1. Recall on normal question (no bucket_id leaked in assistant reply or prompt markers).
  const recallReply = await postTurn('还记得我喜欢喝什么茶吗？');
  assert.equal(recallReply.kind, 'chat');
  assert.ok(seenModels.at(-1).messages.at(-1).content.includes('用户喜欢桂花乌龙'));
  assert.doesNotMatch(seenModels.at(-1).messages.at(-1).content, /b_tea/);

  // 2. Non-write guards: negated, hypothetical, credentials must not write.
  for (const guarded of ['别记这句', '假如我喜欢红茶', '把密码记下来']) {
    const g = await postTurn(guarded);
    assert.notEqual(g.kind, 'memory_saved');
  }
  assert.equal(holdCount, 0);

  // 3. Explicit save -> memory_saved receipt.
  const saved = await postTurn('记住，我的测试书签是蓝色的');
  assert.equal(saved.kind, 'memory_saved');
  assert.equal(holdCount, 1);

  // 4. Conditional correction preserves sibling facts in merged bucket + survives bridge restart.
  const sCorr = randomUUID();
  const askDiff = await postTurn('把测试书签改成绿色的', { sessionId: sCorr });
  assert.equal(askDiff.kind, 'clarify');
  const confirmed = await postTurn('确认', { sessionId: sCorr });
  assert.equal(confirmed.kind, 'memory_updated');
  assert.ok(buckets.get('b_bookmark').content.includes('绿色的'));

  // Concurrent modification triggers conflict re-confirmation.
  const sConflict = randomUUID();
  const askTea = await postTurn('把桂花乌龙改成茉莉绿茶', { sessionId: sConflict });
  assert.equal(askTea.kind, 'clarify');
  buckets.get('b_tea').digest = 'digest-changed-by-aru';
  const conflictRes = await postTurn('确认', { sessionId: sConflict });
  assert.equal(conflictRes.kind, 'clarify');
  assert.ok(buckets.get('b_tea').content.includes('用户也常备一盒黑咖啡'));

  // Restart bridge and verify persisted memory & Mijia dedupe across retries.
  bridgeBase = await listen(t, buildBridge());
  const sceneList = await postTurn('列出米家场景');
  assert.equal(sceneList.kind, 'scene');
  assert.match(sceneList.text, /回家模式/);

  const sMijia = randomUUID();
  const tMijia = randomUUID();
  const failedScene = await postTurn('执行场景回家模式', { sessionId: sMijia, turnId: tMijia });
  assert.equal(failedScene.kind, 'unavailable');
  // Retry with SAME turn_id returns cached unavailable without re-invoking mijia_run_scene!
  const retryScene = await postTurn('执行场景回家模式', { sessionId: sMijia, turnId: tMijia });
  assert.equal(retryScene.kind, 'unavailable');
  assert.equal(mijiaSceneCalls, 1);
});
