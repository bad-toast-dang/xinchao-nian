import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const serviceToken = 'wish-shelf-mcp-test-token-at-least-32';
const dashboardToken = 'wish-shelf-dashboard-token-at-least-32';
const bridgeToken = 'wish-shelf-bridge-token-at-least-32';
const route = '/dashboard/api/cabin/wishes';
const toolName = 'xinchao_cabin_wish_shelf';

async function startServer(dir, configPath = '', { bridgeEnabled = false } = {}) {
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
      WISH_SHELF_CONFIG_PATH: configPath,
      SERVICE_TOKEN: serviceToken,
      DASHBOARD_ENABLED: 'true',
      DASHBOARD_ACCESS_TOKEN: dashboardToken,
      DASHBOARD_PUBLIC_BASE_URL: base,
      MCP_ENABLED: 'true',
      XINCHAO_TOOLS_HIDE: '',
      OAUTH_ENABLED: 'false',
      BRIDGE_ENABLED: String(bridgeEnabled),
      BRIDGE_MACHINE_TOKEN: bridgeToken,
      BRIDGE_POLL_SECONDS: '2',
      BRIDGE_SELF_SIGNALS: 'false',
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
  assert.fail('Wish Shelf test server did not start. ' + stderr);
}

async function dashboardRequest(base, accessToken) {
  const login = await fetch(base + '/dashboard/session', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accessToken }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  return async (method = 'GET', input, status = 200, suffix = '', path = route) => {
    const reply = await fetch(base + path + suffix, {
      method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    });
    const payload = await reply.json();
    assert.equal(reply.status, status, JSON.stringify(payload));
    return payload;
  };
}

async function rpc(base, method, params = {}) {
  const response = await fetch(base + '/mcp', {
    method: 'POST', headers: { Authorization: 'Bearer ' + serviceToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).result;
}

async function wishTool(base, args, isError = false) {
  const result = await rpc(base, 'tools/call', { name: toolName, arguments: args });
  assert.equal(result.isError, isError, result.content[0].text);
  return result.structuredContent;
}

test('dashboard and MCP share wishes, ordering, actors and durable stamps', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'xinchao-wish-shelf-'));
  let server;
  t.after(async () => {
    if (server) await server.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const legacyCabin = { schemaVersion: 1, notes: [{ id: 'legacy-letter', from: 'ai', content: '原有来信' }], ledger: [] };
  await writeFile(join(dir, 'cabin.json'), JSON.stringify(legacyCabin));
  const configPath = join(dir, 'shelf-config.json');
  await writeFile(configPath, JSON.stringify({ people: { user: '读者', char: '共读伙伴' } }));

  server = await startServer(dir);
  const { base } = server;
  const unauthorized = await fetch(base + route, { method: 'POST', body: JSON.stringify({ title: '越权写入' }) });
  assert.equal(unauthorized.status, 401);
  const web = await dashboardRequest(base, dashboardToken);
  const empty = await web();
  assert.deepEqual(empty.people, { user: '用户', char: '伙伴' });
  assert.deepEqual(empty.categories.map(({ label }) => label), ['一起去远方', '窝在家里', '极客工坊', '奇思妙想']);
  assert.deepEqual(empty.wishes, []);
  assert.deepEqual(empty.tagHistory, []);
  const initialized = await rpc(base, 'initialize', { protocolVersion: '2025-06-18' });
  assert.ok(initialized.instructions.includes(toolName));
  const tools = await rpc(base, 'tools/list');
  assert.deepEqual(tools.tools.filter(({ name }) => name.endsWith('wish_shelf')).map(({ name }) => name), [toolName]);
  const legacy = await rpc(base, 'tools/call', { name: 'xinchao_wish_shelf', arguments: { action: 'list' } });
  assert.equal(legacy.isError, false);
  assert.deepEqual(legacy.structuredContent.tagHistory, []);
  const mcp = (args, isError) => wishTool(base, args, isError);

  const book = { title: '一起读本书', category: 'at-home', tags: ['阅读', 'Weekend'], event_id: 'test-book' };
  const walk = { action: 'add', title: '散步吹风', category: 'at-home', charFavorite: true, pinned: true };
  const results = await Promise.all([web('POST', book, 201), mcp(walk)]);
  const bookId = results[0].wish.id;
  const walkId = results[1].wish.id;
  const retry = await web('POST', book);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.wish.id, bookId);
  assert.deepEqual((await web()).wishes.map(({ id, createdBy }) => [id, createdBy]), [[walkId, 'char'], [bookId, 'user']]);
  assert.equal((await mcp({ action: 'list', tag: 'weekend' })).wishes[0].id, bookId);

  await web('PATCH', { id: walkId, action: 'edit', charFavorite: false }, 403);
  const movedBetweenGroups = { id: walkId, action: 'move', relativeTo: bookId, position: 'after' };
  await web('PATCH', movedBetweenGroups, 409);
  const gadget = await web('POST', { title: '试试新玩具', category: 'workshop' }, 201);
  await mcp({ action: 'edit', id: walkId, pinned: false, priority: 'high' });
  await mcp({ ...movedBetweenGroups, relativeTo: gadget.wish.id });
  const pending = await web('GET', undefined, 200, '?status=pending&limit=2&offset=1');
  assert.deepEqual(pending.wishes.map(({ id }) => id), [gadget.wish.id, walkId]);
  const edit = await web('PATCH', { id: walkId, action: 'edit', description: '去河边' });
  assert.equal(edit.wish.charFavorite, true);
  assert.equal(edit.wish.priority, 'high');
  assert.equal(edit.wish.updatedBy, 'user');

  const stamped = await web('PATCH', { id: walkId, action: 'check' });
  assert.equal(stamped.wish.completedBy, 'user');
  assert.ok(Date.parse(stamped.wish.completedAt));
  const stampedAgain = await mcp({ id: walkId, action: 'check' });
  assert.deepEqual(stampedAgain, stamped);
  const afterEdit = await mcp({ id: walkId, action: 'edit', title: '河边散步' });
  assert.equal(afterEdit.wish.completedAt, stamped.wish.completedAt);
  assert.equal(afterEdit.wish.completedBy, stamped.wish.completedBy);
  assert.equal((await mcp({ action: 'list', status: 'completed', q: '河边' })).wishes[0].id, walkId);
  assert.equal((await web('GET', undefined, 200, '', '/dashboard/api/cabin')).notes[0].content, '原有来信');

  await server.stop();
  server = await startServer(dir, configPath);
  const restartedWeb = await dashboardRequest(server.base, dashboardToken);
  const { wishes, people } = await restartedWeb();
  assert.deepEqual(people, { user: '读者', char: '共读伙伴' });
  assert.deepEqual(wishes.map(({ id }) => id), [bookId, gadget.wish.id, walkId]);
  assert.equal(wishes[2].completedAt, stamped.wish.completedAt);
  assert.equal(wishes[2].completedBy, 'user');
  const result = await wishTool(server.base, { action: 'delete', id: walkId });
  assert.deepEqual(result, { id: walkId, deleted: true });
  await restartedWeb('GET', undefined, 404, '?id=' + walkId);
  await wishTool(server.base, { id: walkId, action: 'edit', title: '已经删除' }, true);
});

test('tag history imports old wishes, tracks shared custom tags and survives removing every reference', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'xinchao-wish-tags-'));
  let server;
  t.after(async () => {
    if (server) await server.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const date = '2026-12-10T12:00:00.000Z';
  const pending = {
    id: 'legacy-pending', title: '去喝咖啡', description: '', category: 'at-home', tags: ['Cafe\u0301'],
    priority: 'normal', pinned: false, charFavorite: false, createdAt: date, createdBy: 'user',
    updatedAt: date, updatedBy: 'user', completedAt: null, completedBy: null,
  };
  const completed = { ...pending, id: 'legacy-checked', title: '看电影', tags: ['电影之夜'], completedAt: date, completedBy: 'char' };
  await writeFile(join(dir, 'wish-shelf.json'), JSON.stringify({ schemaVersion: 1, wishes: [pending, completed] }));

  server = await startServer(dir);
  const { base } = server;
  const web = await dashboardRequest(base, dashboardToken);
  const legacy = await wishTool(base, { action: 'list', status: 'pending', tag: 'CAFÉ' });
  assert.deepEqual(legacy.wishes.map(({ id, tags }) => [id, tags]), [[pending.id, pending.tags]]);
  assert.deepEqual(legacy.tagHistory, ['Cafe\u0301', '电影之夜']);

  await web('DELETE', { id: completed.id });
  await web('PATCH', { id: pending.id, action: 'edit', tags: [] });
  assert.deepEqual((await web()).tagHistory, legacy.tagHistory);

  const args = { action: 'add', title: '找一条新路线', tags: [' 夜骑 ', 'Café', 'CAFE\u0301'], event_id: 'test-custom' };
  const custom = await wishTool(base, args);
  assert.deepEqual(custom.wish.tags, ['夜骑', 'Café']);
  assert.deepEqual((await web()).tagHistory, ['夜骑', 'Café', '电影之夜']);
  const retry = await wishTool(base, { ...args, tags: ['重复请求的标签'] });
  assert.equal(retry.duplicate, true);
  await web('PATCH', { id: pending.id, action: 'edit', title: '不会被保存', tags: ['未保存', ' '] }, 400);
  assert.equal((await web('GET', undefined, 200, '?id=' + pending.id)).wish.title, pending.title);

  const history = (await web()).tagHistory;
  assert.deepEqual(history, ['夜骑', 'Café', '电影之夜']);
  const reused = await web('PATCH', { id: pending.id, action: 'edit', tags: [history[2]] });
  assert.deepEqual(reused.wish.tags, ['电影之夜']);
  await web('DELETE', { id: pending.id });
  await wishTool(base, { action: 'delete', id: custom.wish.id });
  await server.stop();

  server = await startServer(dir);
  const afterRestart = await wishTool(server.base, { action: 'list' });
  assert.deepEqual(afterRestart.wishes, []);
  assert.deepEqual(afterRestart.tagHistory, ['电影之夜', '夜骑', 'Café']);
});

test('only meaningful User wish changes notify Char through Bridge', { timeout: 15_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'xinchao-wish-notices-'));
  const streamController = new AbortController();
  let server;
  t.after(async () => {
    streamController.abort();
    if (server) await server.stop();
    await rm(dir, { recursive: true, force: true });
  });

  server = await startServer(dir, '', { bridgeEnabled: true });
  const { base } = server;
  const web = await dashboardRequest(base, dashboardToken);
  const bridgeHeaders = { Authorization: 'Bearer ' + bridgeToken };
  const signal = AbortSignal.any([streamController.signal, AbortSignal.timeout(10_000)]);
  const stream = await fetch(base + '/bridge/v1/events', { headers: bridgeHeaders, signal });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type'), /text\/event-stream/);
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  const seen = new Set();
  let buffer = '';
  async function nextDelivery() {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end === -1) {
        const { done, value } = await reader.read();
        assert.equal(done, false, 'Bridge stream closed before the wish notice');
        buffer += value;
        continue;
      }
      const frame = buffer.slice(0, end).split('\n');
      buffer = buffer.slice(end + 2);
      if (!frame.includes('event: delivery')) continue;
      const { deliveryId } = JSON.parse(frame.find((line) => line.startsWith('data: ')).slice(6));
      if (seen.has(deliveryId)) continue;
      seen.add(deliveryId);
      return deliveryId;
    }
  }

  const title = '不应放进通知的心愿标题';
  const description = '不应放进通知的私密正文';
  const editedTitle = '不应放进通知的新版标题';
  const dashboardDeliveries = '/dashboard/api/bridge/deliveries';
  const deliveryEvents = [];
  async function verifyNotice(id, action) {
    const deliveryId = await nextDelivery();
    const { items } = await web('GET', undefined, 200, '', dashboardDeliveries);
    assert.equal(items.length, deliveryEvents.length + 1);
    assert.equal(items[0].id, deliveryId);
    assert.match(items[0].eventId, /^wish-update:[\da-f-]{36}$/i);
    deliveryEvents.unshift(items[0].eventId);
    const url = base + '/bridge/v1/deliveries/' + encodeURIComponent(deliveryId);
    const response = await fetch(url, { headers: bridgeHeaders, signal });
    assert.equal(response.status, 200);
    const notice = await response.json();
    assert.equal(notice.reason, 'user_note');
    assert.ok(notice.message.includes(toolName) && notice.message.includes(id));
    assert.match(notice.message, action);
    for (const privateText of [title, description, editedTitle]) assert.ok(!notice.message.includes(privateText));
    const ack = await fetch(url + '/ack', {
      method: 'POST', headers: { ...bridgeHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'delivered' }), signal,
    });
    assert.equal(ack.status, 200);
    assert.equal((await ack.json()).deliveryId, deliveryId);
  }

  const { wish: char } = await wishTool(base, { action: 'add', title: '伙伴的心愿' });
  const draft = { title, description, event_id: 'wish-notice-user-add' };
  const { wish: user } = await web('POST', draft, 201);
  await verifyNotice(user.id, /放了一个新心愿.*\bget\b/);
  assert.equal((await web('POST', draft)).duplicate, true);
  assert.deepEqual((await web()).wishes.map(({ id }) => id), [char.id, user.id]);
  await web('PATCH', { id: user.id, action: 'move', relativeTo: char.id, position: 'before' });
  assert.deepEqual((await web()).wishes.map(({ id }) => id), [user.id, char.id]);
  await web('PATCH', { id: user.id, action: 'edit', title: ' ' + title + ' ' });
  await wishTool(base, { id: char.id, action: 'edit', priority: 'high' });

  await web('PATCH', { id: user.id, action: 'edit', title: editedTitle });
  await verifyNotice(user.id, /更新了一个心愿.*\bget\b/);
  await web('PATCH', { id: user.id, action: 'check' });
  await verifyNotice(user.id, /给一个心愿盖了章.*\bget\b/);
  await web('PATCH', { id: user.id, action: 'check' });
  await wishTool(base, { id: char.id, action: 'check' });
  await wishTool(base, { id: char.id, action: 'delete' });
  await web('DELETE', { id: user.id });
  await verifyNotice(user.id, /取下了一个心愿.*\blist\b/);
  assert.equal((await web()).total, 0);

  const { items } = await web('GET', undefined, 200, '', dashboardDeliveries);
  assert.deepEqual(items.map(({ eventId }) => eventId), deliveryEvents);
  assert.equal(new Set(deliveryEvents).size, 4);
  assert.ok(items.every(({ status }) => status === 'delivered'));
});
