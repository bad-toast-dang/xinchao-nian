import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const dashboardToken = 'reading-notes-dashboard-token-for-tests';
const serviceToken = 'reading-notes-service-token-for-tests';
const bridgeToken = 'reading-notes-bridge-token-for-tests';
const route = '/dashboard/api/cabin/reading-notes';
const deliveriesRoute = '/dashboard/api/bridge/deliveries';
const bridgeRoute = '/bridge/v1/deliveries/';
const toolName = 'xinchao_cabin_reading_notes';
const bridgeHeaders = { Authorization: 'Bearer ' + bridgeToken };

async function startServer(dir) {
  const socket = createServer();
  await once(socket.listen(0, '127.0.0.1'), 'listening');
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  const app = spawn(process.execPath, ['src/server.js'], {
    cwd: new URL('../', import.meta.url),
    env: {
      ...process.env,
      PORT: String(port),
      STATE_PATH: join(dir, 'state.json'),
      CABIN_STATE_PATH: join(dir, 'cabin.json'),
      PERSONALITY_PATH: join(dir, 'personality.json'),
      TRANSITION_JOURNAL_PATH: join(dir, 'journal.jsonl'),
      BOX_STATE_PATH: join(dir, 'box.json'),
      BRIDGE_STATE_PATH: join(dir, 'bridge.json'),
      WISH_SHELF_CONFIG_PATH: '',
      SERVICE_TOKEN: serviceToken,
      DASHBOARD_ENABLED: 'true',
      DASHBOARD_ACCESS_TOKEN: dashboardToken,
      DASHBOARD_PUBLIC_BASE_URL: base,
      MCP_ENABLED: 'true',
      XINCHAO_TOOLS_HIDE: '',
      OAUTH_ENABLED: 'false',
      BRIDGE_ENABLED: 'true',
      BRIDGE_MACHINE_TOKEN: bridgeToken,
      BRIDGE_POLL_SECONDS: '2',
      BRIDGE_SELF_SIGNALS: 'false',
      BRIDGE_CONTEXT_FALLBACK_ENABLED: 'false',
      MODEL_ENABLED: 'false',
      BARK_ENABLED: 'false',
      DREAM_ENABLED: 'false',
      ATTENTION_ENABLED: 'false',
      OMBRE_READ_ENABLED: 'false',
      OMBRE_WRITE_ENABLED: 'false',
      CONTEXT_OMBRE_ENABLED: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  app.stdout.on('data', (chunk) => { stdout += chunk; });
  app.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = once(app, 'exit');
  const stop = async () => {
    if (app.exitCode === null && app.signalCode === null) app.kill();
    await exited;
  };
  for (let i = 0; i < 200 && app.exitCode === null; i++) {
    if (stdout.includes('"event":"service_started"')) return { base, stop };
    await delay(25);
  }
  await stop();
  assert.fail('Reading-notes test server did not start. ' + stderr);
}

async function request(base, path, { method = 'GET', body, headers = {}, status = 200 } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  return { response, result };
}

async function dashboardRequest(base) {
  const { response } = await request(base, '/dashboard/session', { method: 'POST', body: { accessToken: dashboardToken } });
  const cookie = response.headers.get('set-cookie').split(';')[0];
  return async (method = 'GET', body, status = 200, path = route) => (await request(base, path, {
    method, body, status, headers: { Cookie: cookie },
  })).result;
}

async function rpc(base, method, params) {
  const { result } = await request(base, '/mcp', {
    method: 'POST', headers: { Authorization: 'Bearer ' + serviceToken },
    body: { jsonrpc: '2.0', id: 1, method, params },
  });
  return result.result;
}

async function readingTool(base, args, isError = false) {
  const result = await rpc(base, 'tools/call', { name: toolName, arguments: args });
  assert.equal(result.isError, isError, result.content[0].text);
  return result.structuredContent;
}

async function connectBridge(base, signal) {
  const response = await fetch(base + '/bridge/v1/events', { headers: bridgeHeaders, signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const seen = new Set();
  let buffer = '';
  return async () => {
    for (;;) {
      const boundary = buffer.indexOf('\n\n');
      if (boundary === -1) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false, 'Bridge stream closed before delivering a review');
        buffer += decoder.decode(chunk.value, { stream: true });
        continue;
      }
      const event = buffer.slice(0, boundary).split('\n');
      buffer = buffer.slice(boundary + 2);
      if (!event.includes('event: delivery')) continue;
      const { deliveryId } = JSON.parse(event.find((line) => line.startsWith('data: ')).slice(6));
      if (seen.has(deliveryId)) continue;
      seen.add(deliveryId);
      return deliveryId;
    }
  };
}

async function verifyNotice(base, deliveryId, note, review) {
  const path = bridgeRoute + encodeURIComponent(deliveryId);
  const { result } = await request(base, path, { headers: bridgeHeaders });
  assert.equal(result.deliveryId, deliveryId);
  assert.equal(result.reason, 'user_note');
  assert.match(result.message, /用户发出一条书评/);
  assert.ok(result.message.includes(toolName));
  assert.ok(result.message.includes(note.id) && result.message.includes(review.id));
  assert.ok(!result.message.includes(note.excerpt) && !result.message.includes(review.text));
  await request(base, path + '/ack', { method: 'POST', body: { status: 'delivered' }, headers: bridgeHeaders });
}

function assertStamp(review) {
  assert.equal(new Date(review.createdAt).toISOString(), review.createdAt);
}

test('reading notes share timed review threads and deliver each User review once through Bridge', { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'xinchao-reading-notes-'));
  const controller = new AbortController();
  const bridgeTimeout = setTimeout(() => controller.abort(), 10_000);
  let server;
  t.after(async () => {
    clearTimeout(bridgeTimeout);
    controller.abort();
    if (server) await server.stop();
    await rm(dir, { recursive: true, force: true });
  });

  server = await startServer(dir);
  const { base } = server;
  await request(base, route, { method: 'POST', body: { title: '未授权', excerpt: '未授权原文' }, status: 401 });
  await request(base, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, status: 401 });
  await request(base, '/bridge/v1/events', { status: 401 });
  const web = await dashboardRequest(base);
  assert.deepEqual(await web(), { people: { user: '用户', char: '伙伴' }, notes: [], total: 0, offset: 0 });
  const registry = await rpc(base, 'tools/list');
  assert.ok(registry.tools.some(({ name }) => name === toolName));
  const nextDelivery = await connectBridge(base, controller.signal);

  const draft = {
    title: '窗边的第七把椅子', chapter: '第三章', pages: '42–43', excerpt: '傍晚的光从窗台慢慢退下去。',
    reviewText: '想把这一段留到周末。', event_id: 'reading-note-initial-01',
  };
  const { note, review: initial } = await web('POST', draft, 201);
  assert.equal(note.createdBy, 'user');
  assert.equal(initial.author, 'user');
  assert.equal(initial.replyTo, null);
  assertStamp(initial);
  await verifyNotice(base, await nextDelivery(), note, initial);
  const addRetry = await web('POST', draft);
  assert.ok(addRetry.duplicate && addRetry.note.id === note.id);
  assert.deepEqual(addRetry.review, initial);

  const charReply = {
    action: 'review', id: note.id, text: '我会记得把灯留到读完再开。',
    replyTo: initial.id, event_id: 'reading-char-reply-01',
  };
  await web('POST', { ...charReply, author: 'char' }, 400);
  await readingTool(base, { ...charReply, author: 'user' }, true);
  const { review: char } = await readingTool(base, charReply);
  assert.equal(char.author, 'char');
  assert.equal(char.replyTo, initial.id);
  assertStamp(char);
  const charRetry = await readingTool(base, charReply);
  assert.ok(charRetry.duplicate);
  assert.deepEqual(charRetry.review, char);

  const followUp = {
    action: 'review', id: note.id, text: '也想听听你读到哪一句时停下来。',
    replyTo: char.id, event_id: 'reading-user-follow-up-01',
  };
  const { review: follow } = await web('POST', followUp, 201);
  assert.equal(follow.author, 'user');
  assert.equal(follow.replyTo, char.id);
  assertStamp(follow);
  await verifyNotice(base, await nextDelivery(), note, follow);
  const followRetry = await web('POST', followUp);
  assert.ok(followRetry.duplicate);
  assert.deepEqual(followRetry.review, follow);

  const { note: delegated } = await readingTool(base, {
    action: 'add', title: '潮水退去以后', excerpt: '小船终于拐过了湾口。', reviewText: '', event_id: 'reading-delegated-01',
  });
  assert.equal(delegated.createdBy, 'char');
  assert.deepEqual([delegated.chapter, delegated.pages, delegated.reviews], ['', '', []]);
  await web('POST', { action: 'review', id: delegated.id, text: '指向别的笔记', replyTo: char.id }, 404);
  const edited = await web('PATCH', { id: note.id, chapter: '', pages: '43' });
  assert.equal(edited.note.chapter, '');
  assert.equal(edited.note.pages, '43');
  const detail = await readingTool(base, { action: 'get', id: note.id });
  assert.deepEqual(detail.note.reviews, [initial, char, follow]);
  const search = await web('GET', undefined, 200, route + '?q=' + encodeURIComponent('周末'));
  assert.deepEqual(search.notes.map(({ id, reviewCount }) => [id, reviewCount]), [[note.id, 3]]);

  const list = await web('GET', undefined, 200, deliveriesRoute);
  const expected = [follow.id, initial.id].map((id) => 'reading-review:' + id);
  assert.deepEqual(list.items.map(({ eventId }) => eventId), expected);
  assert.ok(list.items.every(({ status }) => status === 'delivered'));

  clearTimeout(bridgeTimeout);
  controller.abort();
  await server.stop();
  // Model an interrupted flush after Bridge committed a notice but before its outbox acknowledgement.
  const notesPath = join(dir, 'reading-notes.json');
  const saved = JSON.parse(await readFile(notesPath, 'utf8'));
  assert.deepEqual(saved.notifications, []);
  saved.notifications.push({ id: follow.id, noteId: note.id, title: note.title, replyTo: char.id });
  await writeFile(notesPath, JSON.stringify(saved));

  server = await startServer(dir);
  const restartedWeb = await dashboardRequest(server.base);
  assert.deepEqual((await restartedWeb('GET', undefined, 200, route + '?id=' + note.id)).note.reviews, [initial, char, follow]);
  const afterRestart = await restartedWeb('POST', followUp);
  assert.ok(afterRestart.duplicate);
  assert.deepEqual(afterRestart.review, follow);
  assert.deepEqual(JSON.parse(await readFile(notesPath, 'utf8')).notifications, []);
  assert.deepEqual((await restartedWeb('GET', undefined, 200, deliveriesRoute)).items.map(({ eventId }) => eventId), expected);
  assert.deepEqual(await readingTool(server.base, { action: 'delete', id: note.id }), { id: note.id, deleted: true });
  await restartedWeb('GET', undefined, 404, route + '?id=' + note.id);
  await restartedWeb('DELETE', { id: delegated.id });
  assert.equal((await readingTool(server.base, { action: 'list' })).total, 0);
});
