import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createAruChatGateway } from './aru-chat-gateway.mjs';
import { userTurn } from './aru-chat-turn.mjs';

const owner = 'owner@example.test';
const secret = 'test-turn-secret-with-sufficient-length';
const serviceToken = 'test-service-token-with-sufficient-length';
const providerToken = 'sk-existing-provider-test-token';
const optIn = { 'Tailscale-User-Login': owner };
const payload = (user, extra = {}) => ({ model: 'existing-model', messages: [{ role: 'user', content: user }], ...extra });
const stream = 'data: {"choices":[{"index":0,"delta":{"content":"好，我记住了。"}}]}\n\ndata: {"choices":[{"index":0,"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
const environment = { role: 'user', content: '<environment>\ncollaborator.identity: 合成身份\nmemory.policy: 合成策略\n</environment>' };
const runtimeEnvironment = { role: 'user', content: '<environment>\nruntime.current_message_time: synthetic time\n</environment>' };
const opening = (content, extra = {}) => payload(null, { messages: [environment, { role: 'user', content }], ...extra });
const handoffMarker = '【心潮·开场交接｜背景资料】';
const allowedSections = [
  { id: 'recent_continuity', content: '合成连续性条目。', data: { details: 'PRIVATE-FIXTURE-DATA' } },
  { id: 'handoff_notes', content: '合成交接便签。' },
  { id: 'dream_residue', content: '合成梦境余韵。' },
];
const blockedSections = ['dynamic_state', 'behavior_anchors', 'self_awareness', 'while_away', 'black_box']
  .map((id) => ({ id, content: 'PRIVATE-FIXTURE-' + id }));
const contextEnvelope = { delivered: true, sections: [...allowedSections, ...blockedSections], additionalContext: 'PRIVATE-FIXTURE-UNFILTERED' };

function contextCalls(calls) {
  return calls.filter(({ path }) => path.split('?', 1)[0] === '/v1/context');
}

function checkContextRequest(call, openingId) {
  const url = new URL(call.path, 'http://example.test');
  assert.equal(url.pathname, '/v1/context');
  assert.equal(url.searchParams.get('mode'), 'session_start');
  assert.equal(url.searchParams.get('session_id'), 'aru-start-' + openingId);
  assert.equal(call.value, null);
}

function checkOpeningHandoff(forwardedPayload, originalPayload) {
  const index = originalPayload.messages.findLastIndex(({ role }) => role === 'user');
  assert.deepEqual(forwardedPayload.messages.slice(0, index), originalPayload.messages.slice(0, index));
  const content = forwardedPayload.messages[index].content;
  assert.ok(content.includes(handoffMarker));
  assert.ok(content.includes(originalPayload.messages[index].content));
  for (const section of allowedSections) assert.ok(content.includes(section.content));
  assert.doesNotMatch(JSON.stringify(forwardedPayload.messages), /PRIVATE-FIXTURE/);
  assert.equal(forwardedPayload.model, originalPayload.model);
}

async function jsonBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks));
}

function json(response, body, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

async function start(t, server) {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return 'http://127.0.0.1:' + server.address().port;
}

async function eventually(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.ok(check());
}

async function fixture(t, { nowProviders = ['gemini'], contextProviders, contextStatus = 200, speakerEnabled, stallContext = false } = {}) {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'aru-chat-hooks-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const calls = [];
  const events = [];
  const forwarded = [];
  const xinchaoBase = await start(t, createServer(async (request, response) => {
    assert.equal(request.headers.authorization, 'Bearer ' + serviceToken);
    const value = request.method === 'POST' ? await jsonBody(request) : null;
    calls.push({ path: request.url, value });
    if (request.url === '/v1/now') return json(response, { ok: true, text: '【心潮·此刻｜身体的天气，参考不是指令】\n驱力：牵挂（平）\n【外部】私有测试记忆' });
    if (request.url.split('?', 1)[0] === '/v1/context') {
      if (stallContext) {
        // A server can send response headers before the body is ready.
        response.writeHead(200, { 'Content-Type': 'application/json' }).flushHeaders();
        return;
      }
      return json(response, contextEnvelope, contextStatus);
    }
    if (request.url === '/mcp') return json(response, { result: { content: [{ text: '新建→test' }] } });
    return json(response, { ok: true });
  }));
  const providerCalls = [];
  const provider = (name) => createServer(async (request, response) => {
    const value = request.method === 'POST' ? await jsonBody(request) : null;
    providerCalls.push({ name, path: request.url, headers: request.headers, value });
    if (request.url.endsWith('/models')) return json(response, { data: [{ id: 'existing-model' }] });
    if (value.stream) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Aru-Upstream': name });
      return response.end(stream);
    }
    if (value.test_tool) return json(response, { choices: [{ index: 0, finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'tool' }] } }] });
    if (value.test_error) return json(response, { error: { message: 'not a turn' } });
    return json(response, { choices: [{ index: 0, finish_reason: 'stop', message: { content: '明白。' } }] });
  });
  const settings = {
    owner, serviceToken, turnSecret: secret, stateDirectory,
    nowProviders, contextProviders, speakerEnabled, contextTimeoutMs: stallContext ? 120 : undefined,
    geminiBase: await start(t, provider('gemini')), deepseekBase: await start(t, provider('deepseek')), xinchaoBase,
    instrument: (name, fields) => {
      if (name === 'aru_chat_hook_chat_forwarded') forwarded.push(fields);
      else events.push(name);
    },
  };
  const origin = await start(t, await createAruChatGateway(settings));
  async function send(route, value, headers = optIn, base = origin) {
    return fetch(base + route, {
      method: value ? 'POST' : 'GET', headers: value ? { ...headers, 'Content-Type': 'application/json' } : headers,
      body: value ? JSON.stringify(value) : undefined,
    });
  }
  return { origin, send, calls, events, forwarded, providerCalls, stateDirectory, settings };
}

test('only authenticated supported routes forward each provider and preserve model listing', async (t) => {
  const { send, calls, providerCalls } = await fixture(t);
  assert.equal((await send('/gemini/v1/models', null, {})).status, 403);
  assert.equal((await send('/gemini/v1/account')).status, 404);
  assert.equal((await send('/speaker/gemini/v1/chat/completions', payload('test'))).status, 404);
  assert.equal((await send('/gemini/v1/models', payload('test'))).status, 405);
  assert.equal((await send('/deepseek/v1/models')).status, 401);
  const ds = await send('/deepseek/v1/models', null, { ...optIn, Authorization: 'Bearer ' + providerToken });
  assert.deepEqual(await ds.json(), { data: [{ id: 'existing-model' }] });
  await (await send('/gemini/v1/models', null, { ...optIn, Authorization: 'Bearer should-not-forward' })).json();
  assert.equal(providerCalls[0].headers.authorization, 'Bearer ' + providerToken);
  assert.equal(providerCalls[0].headers['tailscale-user-login'], undefined);
  assert.equal(providerCalls[1].headers.authorization, undefined);
  assert.equal(providerCalls[1].headers['tailscale-user-login'], owner);
  assert.equal(calls.length, 0);
});

test('speaker turns share current state and report in their own session without opening handoff or auto-memory', async (t) => {
  const { send, calls, events, providerCalls } = await fixture(t, { speakerEnabled: true, contextProviders: ['gemini'] });
  const route = '/speaker/gemini/v1/chat/completions';
  const session = '180e539a-39ec-4ba5-8107-55bce563eb3e';
  const speakerHeaders = { ...optIn, 'X-Xinchao-Speaker-Session': session };
  const input = payload('请记住：我长期偏好纸质地图。');

  assert.equal((await send(route, input, { 'X-Xinchao-Speaker-Session': session })).status, 403);
  assert.equal((await send(route, input, optIn)).status, 400);
  assert.equal((await send(route, input, { ...speakerHeaders, 'X-Xinchao-Speaker-Session': 'aru-hook-lan' })).status, 400);
  assert.equal((await send('/speaker/gemini/v1/models', null, speakerHeaders)).status, 404);
  assert.equal(providerCalls.length, 0);
  assert.equal(calls.length, 0);

  const reply = await send(route, input, speakerHeaders);
  assert.equal(reply.status, 200);
  assert.equal((await reply.json()).choices[0].message.content, '明白。');
  assert.equal(providerCalls[0].headers['x-xinchao-speaker-session'], undefined);
  assert.match(providerCalls[0].value.messages[0].content, /状态参考.*\n驱力：牵挂（平）/);
  await eventually(() => events.includes('aru_chat_hook_event_saved'));
  assert.deepEqual(calls.map(({ path }) => path), ['/v1/heartbeat', '/v1/now', '/v1/conversation-event']);
  assert.equal(calls[0].value.session_id, 'oh2p-' + session);
  assert.equal(calls[2].value.session_id, 'oh2p-' + session);

  // The same first message in Aru still gets an independent hook turn and handoff.
  await (await send('/gemini/v1/chat/completions', input)).json();
  await eventually(() => events.includes('aru_chat_hook_memory_saved'));
  assert.ok(providerCalls[1].value.messages[0].content.includes(handoffMarker));
  const posted = calls.filter(({ path }) => path === '/v1/conversation-event');
  assert.equal(posted[1].value.session_id, 'aru-hook-lan');
  assert.notEqual(posted[1].value.event_id, posted[0].value.event_id);
});

test('normal streaming turn injects status, reports the turn and saves qualifying memory locally once', async (t) => {
  const { send, calls, events, forwarded, providerCalls, stateDirectory, settings } = await fixture(t);
  const input = payload('请记住：我长期偏好纸质地图。', { stream: true });
  const reply = await send('/gemini/v1/chat/completions', input);
  assert.equal(reply.status, 200);
  assert.equal(await reply.text(), stream);
  assert.equal(reply.headers.get('x-aru-upstream'), 'gemini');
  assert.match(providerCalls[0].value.messages[0].content, /状态参考.*\n驱力：牵挂（平）/);
  assert.doesNotMatch(providerCalls[0].value.messages[0].content, /私有测试记忆/);
  assert.equal(providerCalls[0].value.model, input.model);
  await eventually(() => events.includes('aru_chat_hook_memory_saved'));
  assert.deepEqual(calls.map(({ path }) => path), ['/v1/heartbeat', '/v1/now', '/v1/conversation-event', '/mcp']);
  assert.match(calls[2].value.exchange, /^她说：请记住.* 他回：好，我记住了。$/);
  assert.equal(calls[3].value.params.arguments.source, 'aru-chat-hook');
  assert.equal(calls[3].value.params.arguments.auto, true);
  assert.doesNotMatch(calls[3].value.params.arguments.content, /好，我记住了/);
  assert.doesNotMatch(await readFile(join(stateDirectory, 'turns.json'), 'utf8'), /纸质地图|记住/);

  const restarted = await start(t, await createAruChatGateway(settings));
  await (await send('/deepseek/v1/chat/completions', input, { ...optIn, Authorization: 'Bearer ' + providerToken }, restarted)).text();
  assert.equal(providerCalls.at(-1).value.messages[0].content, input.messages[0].content);
  assert.deepEqual(forwarded, [
    { provider: 'gemini', status: 200, now_injected: true, opening_turn: true, context_injected: false },
    { provider: 'deepseek', status: 200, now_injected: false, opening_turn: true, context_injected: false },
  ]);
  assert.equal(calls.filter(({ path }) => path === '/mcp').length, 1);
});

test('both authorized providers receive the same bounded state without private text', async (t) => {
  const { send, events, forwarded, providerCalls } = await fixture(t, { nowProviders: ['gemini', 'deepseek'] });
  for (const provider of ['gemini', 'deepseek']) {
    const headers = provider === 'deepseek' ? { ...optIn, Authorization: 'Bearer ' + providerToken } : optIn;
    const input = payload(provider === 'gemini' ? '你好，今天过得怎么样？' : '早上好。', { stream: true });
    const reply = await send('/' + provider + '/v1/chat/completions', input, headers);
    assert.equal(await reply.text(), stream);
    assert.equal(providerCalls.at(-1).value.messages[0].content,
      '【心潮·此刻｜状态参考】\n驱力：牵挂（平）\n\n' + input.messages[0].content);
  }
  assert.deepEqual(forwarded, ['gemini', 'deepseek'].map((provider) => ({ provider, status: 200, now_injected: true, opening_turn: true, context_injected: false })));
  await eventually(() => events.filter((event) => event === 'aru_chat_hook_event_saved').length === 2);
});

test('only the first Aru dialogue is marked when Aru repeats its environment before later turns', async (t) => {
  const { send, calls, events, forwarded, providerCalls } = await fixture(t);
  const opening = [environment, { role: 'user', content: '你好。' }];
  const next = [...opening, { role: 'assistant', content: '你好。' }, environment, { role: 'user', content: '今天聊什么？' }];
  for (const messages of [opening, next]) {
    const reply = await send('/gemini/v1/chat/completions', payload(null, { messages, stream: true }));
    assert.equal(reply.status, 200);
    await reply.text();
  }
  assert.deepEqual(forwarded, [true, false].map((opening_turn) => ({
    provider: 'gemini', status: 200, now_injected: true, opening_turn, context_injected: false,
  })));
  assert.equal(providerCalls[0].value.messages[0].content, environment.content);
  assert.equal(providerCalls[1].value.messages[3].content, environment.content);
  await eventually(() => events.filter((event) => event === 'aru_chat_hook_event_saved').length === 2);
  assert.equal(contextCalls(calls).length, 0);
});

test('both authorized providers receive only the selected handoff sections, only on the opening request', async (t) => {
  const { send, calls, events, forwarded, providerCalls, stateDirectory } = await fixture(t, {
    nowProviders: [], contextProviders: ['gemini', 'deepseek'],
  });
  for (const provider of ['gemini', 'deepseek']) {
    const headers = provider === 'deepseek' ? { ...optIn, Authorization: 'Bearer ' + providerToken } : optIn;
    const route = '/' + provider + '/v1/chat/completions';
    const setup = provider === 'deepseek' ? [{ role: 'system', content: '合成预设。' }, environment, runtimeEnvironment] : [environment];
    const first = payload(null, { stream: true, messages: [
      ...setup, { role: 'user', content: '合成的开场消息 ' + provider },
    ] });
    assert.equal(await (await send(route, first, headers)).text(), stream);
    checkOpeningHandoff(providerCalls.at(-1).value, first);
    checkContextRequest(contextCalls(calls).at(-1), userTurn(first, 'lan-aru-hooks', secret).id);
    assert.deepEqual(forwarded.at(-1), { provider, status: 200, now_injected: false, opening_turn: true, context_injected: true });

    const later = { ...first, messages: [
      ...first.messages, { role: 'assistant', content: '合成上一轮回复。' }, environment, { role: 'user', content: '合成后续消息。' },
    ] };
    assert.equal(await (await send(route, later, headers)).text(), stream);
    assert.deepEqual(providerCalls.at(-1).value, later);
    assert.deepEqual(forwarded.at(-1), { provider, status: 200, now_injected: false, opening_turn: false, context_injected: false });
  }
  assert.equal(contextCalls(calls).length, 2);
  await eventually(() => events.filter((event) => event === 'aru_chat_hook_event_saved').length === 4);
  assert.ok(calls.filter(({ path }) => path === '/v1/conversation-event').every(({ value }) => !value.exchange.includes(handoffMarker)));
  assert.doesNotMatch(await readFile(join(stateDirectory, 'turns.json'), 'utf8'), /合成连续性条目|合成交接便签|合成梦境余韵|PRIVATE-FIXTURE/);
});

test('unapproved providers do not read handoff context and opening retries and tool continuations reuse one read', async (t) => {
  const { send, calls, events, forwarded, providerCalls } = await fixture(t, { nowProviders: [], contextProviders: ['gemini'] });
  const first = opening('合成的工具回合开场消息。', { test_tool: true });
  const gemini = '/gemini/v1/chat/completions';
  const deepseek = '/deepseek/v1/chat/completions';
  const deepseekHeaders = { ...optIn, Authorization: 'Bearer ' + providerToken };
  assert.ok((await (await send(deepseek, first, deepseekHeaders)).json()).choices);
  assert.equal(contextCalls(calls).length, 0);
  assert.deepEqual(providerCalls.at(-1).value, first);
  assert.deepEqual(forwarded.at(-1), { provider: 'deepseek', status: 200, now_injected: false, opening_turn: true, context_injected: false });

  const responses = await Promise.all([send(gemini, first), send(gemini, first)]);
  await Promise.all(responses.map((response) => response.json()));
  assert.equal(contextCalls(calls).length, 1);
  for (const { value } of providerCalls.slice(-2)) checkOpeningHandoff(value, first);
  assert.deepEqual(providerCalls.at(-1).value, providerCalls.at(-2).value);
  const continuation = { model: first.model, messages: [
    ...first.messages,
    { role: 'assistant', tool_calls: [{ id: 'tool', type: 'function', function: { name: 'synthetic', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'tool', content: '合成工具结果。' },
  ] };
  assert.ok((await (await send(gemini, continuation)).json()).choices);
  const forwardedContinuation = providerCalls.at(-1).value;
  checkOpeningHandoff(forwardedContinuation, continuation);
  assert.equal(forwardedContinuation.messages[1].content, providerCalls.at(-2).value.messages[1].content);
  assert.deepEqual(forwardedContinuation.messages.slice(2), continuation.messages.slice(2));
  assert.deepEqual(forwarded.at(-1), { provider: 'gemini', status: 200, now_injected: false, opening_turn: false, context_injected: true });
  assert.equal(contextCalls(calls).length, 1);
  await eventually(() => events.filter((event) => event === 'aru_chat_hook_event_saved').length === 1);
});

test('opening context failure still forwards chat and independently authorized current state', async (t) => {
  const { send, calls, events, forwarded, providerCalls } = await fixture(t, { contextProviders: ['gemini'], contextStatus: 503 });
  const input = opening('合成的接口故障开场。');
  const reply = await send('/gemini/v1/chat/completions', input);
  assert.equal(reply.status, 200);
  assert.ok((await reply.json()).choices);
  assert.equal(contextCalls(calls).length, 1);
  assert.ok(events.includes('aru_chat_hook_context_unavailable'));
  assert.deepEqual(forwarded.at(-1), { provider: 'gemini', status: 200, now_injected: true, opening_turn: true, context_injected: false });
  assert.equal(providerCalls.at(-1).value.messages[1].content, '【心潮·此刻｜状态参考】\n驱力：牵挂（平）\n\n' + input.messages[1].content);
  await eventually(() => events.includes('aru_chat_hook_event_saved'));
});

test('opening timeout directs the model to session-start MCP without repeating on a tool continuation', async (t) => {
  const { send, calls, events, forwarded, providerCalls } = await fixture(t, { contextProviders: ['gemini'], stallContext: true });
  const path = '/gemini/v1/chat/completions';
  const first = opening('合成的超时开场。', { test_tool: true });
  await (await send(path, first)).json();
  const sent = providerCalls.at(-1).value;
  const text = sent.messages[1].content;
  assert.match(text, /心潮·首轮交接补取/);
  assert.match(text, /调用一次 xinchao_context，参数为 \{"mode":"session_start","scope":"aru_opening","force":true\}/);
  assert.ok(text.includes('心潮·此刻'));
  assert.ok(text.endsWith(first.messages[1].content));
  assert.deepEqual(sent.messages[0], first.messages[0]);
  assert.deepEqual(forwarded.at(-1), { provider: 'gemini', status: 200, now_injected: true, opening_turn: true, context_injected: false });
  assert.ok(events.includes('aru_chat_hook_context_unavailable'));
  assert.ok(events.includes('aru_chat_hook_context_fallback_prompt'));

  await (await send(path, first)).json();
  assert.equal(contextCalls(calls).length, 1);
  assert.equal(providerCalls.at(-1).value.messages[1].content, text);

  const continuation = { model: first.model, messages: [
    ...first.messages,
    { role: 'assistant', tool_calls: [{ id: 'tool', type: 'function', function: { name: 'xinchao_context', arguments: '{"mode":"session_start","scope":"aru_opening","force":true}' } }] },
    { role: 'tool', tool_call_id: 'tool', content: '合成的补取交接结果。' },
  ] };
  await (await send(path, continuation)).json();
  assert.equal(contextCalls(calls).length, 1);
  const continued = providerCalls.at(-1).value;
  assert.doesNotMatch(continued.messages[1].content, /首轮交接补取/);
  assert.deepEqual(continued.messages.slice(2), continuation.messages.slice(2));
  await eventually(() => events.includes('aru_chat_hook_event_saved'));
});

test('multipart opening retains original message parts and appends handoff as its own text part', async (t) => {
  const { send, calls, events, forwarded, providerCalls } = await fixture(t, { contextProviders: ['gemini'] });
  const userParts = [{ type: 'text', text: '合成的图片开场。' }, { type: 'image_url', image_url: { url: 'https://example.test/synthetic.png' } }];
  const input = opening(userParts);
  const reply = await send('/gemini/v1/chat/completions', input);
  assert.ok((await reply.json()).choices);
  const sent = providerCalls.at(-1).value;
  const parts = sent.messages[1].content;
  assert.deepEqual(sent.messages[0], input.messages[0]);
  assert.deepEqual(parts.slice(0, 2), userParts);
  assert.equal(parts[2].text, '【心潮·此刻｜状态参考】\n驱力：牵挂（平）');
  assert.equal(parts.length, 4);
  assert.equal(parts[3].type, 'text');
  assert.ok(parts[3].text.startsWith(handoffMarker));
  for (const section of allowedSections) assert.ok(parts[3].text.includes(section.content));
  assert.doesNotMatch(parts[3].text, /PRIVATE-FIXTURE/);
  assert.equal(contextCalls(calls).length, 1);
  assert.deepEqual(forwarded.at(-1), { provider: 'gemini', status: 200, now_injected: true, opening_turn: true, context_injected: true });
  await eventually(() => events.includes('aru_chat_hook_event_saved'));
});

test('a turn already saved under an earlier identity cannot save its memory again', async (t) => {
  const input = payload(null, { stream: true, messages: [
    environment, runtimeEnvironment,
    { role: 'user', content: '请记住：我长期偏好纸质地图。' },
  ] });
  const turn = userTurn(input, 'lan-aru-hooks', secret);
  for (const key of ['legacyId', 'previousId']) {
    await t.test(key, async (t) => {
      const { send, calls, events, stateDirectory, settings } = await fixture(t);
      assert.match(turn[key], /^[a-f0-9]{64}$/);
      await writeFile(join(stateDirectory, 'turns.json'), JSON.stringify({ [turn[key]]: Date.now() }));
      const restarted = await start(t, await createAruChatGateway(settings));
      await (await send('/gemini/v1/chat/completions', input, optIn, restarted)).text();
      await (await send('/gemini/v1/chat/completions', payload('你好。'), optIn, restarted)).json();
      await eventually(() => events.includes('aru_chat_hook_event_saved'));
      assert.deepEqual(calls.map(({ path }) => path), [
        '/v1/heartbeat', '/v1/now', '/v1/heartbeat', '/v1/now', '/v1/conversation-event',
      ]);
    });
  }
});

test('tool intermediate, provider error and bridge turns do not create a completed event', async (t) => {
  const { send, calls, events } = await fixture(t);
  await (await send('/gemini/v1/chat/completions', payload('普通提问', { test_tool: true }))).json();
  await (await send('/gemini/v1/chat/completions', payload('这个请求出错', { test_error: true }))).json();
  await (await send('/gemini/v1/chat/completions', payload('【小屋桥·预约】这是后台唤醒'))).json();
  assert.deepEqual(calls.map(({ path }) => path), ['/v1/heartbeat', '/v1/now', '/v1/heartbeat', '/v1/now']);
  assert.equal(events.length, 0);
});

test('StackChan route checks token, strips internal headers, injects hook-recall, and separates same-text turns by turnId', async (t) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'aru-chat-stackchan-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const calls = [];
  const providerCalls = [];
  const xinchaoBase = await start(t, createServer(async (request, response) => {
    const value = request.method === 'POST' ? await jsonBody(request) : null;
    calls.push({ path: request.url, value });
    if (request.url === '/v1/now') return json(response, { ok: true, text: '【心潮·此刻｜身体的天气，参考不是指令】\n平静' });
    if (request.url === '/v1/hook-recall') return json(response, { matches: [{ id: 'b1', text: '测试偏好是乌龙茶' }] });
    return json(response, { ok: true });
  }));
  const geminiBase = await start(t, createServer(async (request, response) => {
    const value = await jsonBody(request);
    providerCalls.push({ headers: request.headers, value });
    return json(response, { choices: [{ index: 0, finish_reason: 'stop', message: { content: '好。' } }] });
  }));
  const base = await start(t, await createAruChatGateway({
    owner,
    serviceToken,
    turnSecret: secret,
    stateDirectory,
    geminiBase,
    xinchaoBase,
    stackchanEnabled: true,
    stackchanToken: 'stackchan-gateway-secret-token-32',
    stackchanMemoryRead: true,
    instrument: () => {},
  }));

  const session = '11111111-1111-4111-8111-111111111111';
  const badAuth = await fetch(base + '/stackchan/gemini/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Tailscale-User-Login': owner, 'X-StackChan-Token': 'wrong', 'X-Xinchao-Speaker-Session': session, 'X-StackChan-Turn-Id': session },
    body: JSON.stringify(payload('我喜欢喝什么茶')),
  });
  assert.equal(badAuth.status, 401);

  for (const turnId of [
    '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333',
  ]) {
    const ok = await fetch(base + '/stackchan/gemini/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Tailscale-User-Login': owner,
        'X-StackChan-Token': 'stackchan-gateway-secret-token-32',
        'X-Xinchao-Speaker-Session': session,
        'X-StackChan-Turn-Id': turnId,
      },
      body: JSON.stringify(payload('我喜欢喝什么茶')),
    });
    assert.equal(ok.status, 200);
    await ok.json();
  }
  await eventually(() => calls.filter((c) => c.path === '/v1/conversation-event').length === 2);
  assert.equal(providerCalls.length, 2);
  assert.equal(providerCalls[0].headers['x-stackchan-token'], undefined);
  assert.equal(providerCalls[0].headers['x-xinchao-speaker-session'], undefined);
  assert.match(providerCalls[0].value.messages[0].content, /测试偏好是乌龙茶/);
});
