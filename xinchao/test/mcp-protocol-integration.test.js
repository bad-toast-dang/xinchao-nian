import test from 'node:test';
import assert from 'node:assert/strict';
import { handleMcpMessage } from '../src/mcp-protocol.js';
import { SYSTEM_VERSION } from '../src/version.js';

const request = (method, params = {}) => ({ jsonrpc: '2.0', id: 1, method, params });

test('MCP handshake reports the shared runtime version', async () => {
  const result = await handleMcpMessage(request('initialize', {
    protocolVersion: '2025-06-18',
  }), {});
  assert.equal(result.status, 200);
  assert.equal(result.body.result.serverInfo.version, SYSTEM_VERSION);
});

test('tools/list keeps Xinchao, board and curated OB tools together', async () => {
  const result = await handleMcpMessage(request('tools/list'), {
    boardEnabled: true,
    listObTools: async () => [
      { name: 'breath', description: 'memory', inputSchema: { type: 'object' } },
      { name: 'purge', description: 'must stay hidden', inputSchema: { type: 'object' } },
    ],
  });
  const names = result.body.result.tools.map((tool) => tool.name);
  assert.ok(names.includes('xinchao_context'));
  assert.ok(names.includes('xinchao_box'));
  assert.equal(names.includes('xinchao_pending_create'), false);
  assert.equal(names.includes('xinchao_pending_consumed'), false);
  assert.ok(names.includes('xinchao_personality_reflect'));
  assert.equal(names.includes('xinchao_pending_hold'), false);
  assert.equal(names.includes('xinchao_pending_drop'), false);
  assert.ok(names.includes('board_post'));
  assert.ok(names.includes('board_read'));
  assert.ok(names.includes('breath'));
  assert.equal(names.includes('purge'), false);
});

test('AI can submit one complete monthly personality reflection through MCP', async () => {
  let received;
  const dimensions = [
    'joy', 'sorrow', 'anger', 'fear', 'disgust', 'surprise', 'love',
    'shame', 'trust', 'desire', 'calm', 'cognition', 'conflict', 'expression',
  ].map((key) => ({ key, score: 70, reason: `AI 回顾 ${key}` }));
  const result = await handleMcpMessage(request('tools/call', {
    name: 'xinchao_personality_reflect',
    arguments: { month: '2026-08', dimensions },
  }), {
    personalityReflect: async (input) => {
      received = input;
      return { month: input.month, duplicate: false };
    },
  });
  assert.equal(result.body.result.isError, false);
  assert.equal(received.month, '2026-08');
  assert.equal(received.dimensions.length, 14);
});

test('OB failure does not remove Xinchao or board tools', async () => {
  const result = await handleMcpMessage(request('tools/list'), {
    boardEnabled: true,
    listObTools: async () => { throw new Error('offline'); },
  });
  const names = result.body.result.tools.map((tool) => tool.name);
  assert.ok(names.includes('xinchao_event'));
  assert.ok(names.includes('board_post'));
  assert.ok(names.includes('board_read'));
});

test('hidden tools disappear from tools/list', async () => {
  const result = await handleMcpMessage(request('tools/list'), { toolsHide: new Set(['xinchao_pending_create']) });
  const names = result.body.result.tools.map((tool) => tool.name);
  assert.ok(names.includes('xinchao_box'));
  assert.ok(!names.includes('xinchao_pending_create'));
});

test('xinchao_* tool replies carry a trailing now-line; xinchao_context does not', async () => {
  const handlers = {
    nowLine: async () => '此刻：想她（涌）；情绪 安心',
    handoffNote: async () => ({ revision: 3, duplicate: false }),
    context: async () => ({ delivered: true, additionalContext: 'ctx', sections: [] }),
  };
  const note = await handleMcpMessage(request('tools/call', { name: 'xinchao_handoff_note', arguments: { event_id: 'evt-000001', note: 'x', session_id: 's' } }), handlers);
  assert.match(note.body.result.content[0].text, /此刻：想她（涌）/);
  const ctx = await handleMcpMessage(request('tools/call', { name: 'xinchao_context', arguments: { session_id: 's' } }), handlers);
  assert.doesNotMatch(ctx.body.result.content[0].text, /此刻：/);
});

test('Aru opening context only returns bounded handoff text and leaves normal context intact', async () => {
  const memory = '记'.repeat(1199);
  const notes = '便'.repeat(500);
  const dream = '梦'.repeat(600);
  const envelope = {
    delivered: true,
    additionalContext: 'PRIVATE-FULL-ENVELOPE',
    sections: [
      { id: 'dream_residue', content: ' ' + dream + 'X ' },
      { id: 'dynamic_state', content: 'PRIVATE-STATE' },
      { id: 'recent_continuity', content: memory + '😀', data: { detail: 'PRIVATE-SECTION-DATA' } },
      { id: 'handoff_notes', content: notes + 'X' },
      { id: 'black_box', content: 'PRIVATE-BOX' },
    ],
  };
  const calls = [];
  const handlers = {
    defaultSessionId: 'mcp-test-opening',
    context: async (args) => { calls.push(args); return envelope; },
  };
  const invoke = async (args) => (await handleMcpMessage(request('tools/call', { name: 'xinchao_context', arguments: args }), handlers)).body.result;

  const listing = await handleMcpMessage(request('tools/list'), handlers);
  const tool = listing.body.result.tools.find(({ name }) => name === 'xinchao_context');
  assert.deepEqual(tool.inputSchema.properties.scope.enum, ['aru_opening']);
  const result = await invoke({ mode: 'session_start', scope: 'aru_opening', force: true });
  assert.deepEqual(calls, [{ sessionId: 'mcp-test-opening', mode: 'session_start', maxTokens: 2200, force: true }]);
  assert.deepEqual(result, {
    content: [{ type: 'text', text: ['【心潮·开场交接｜背景资料】', '[近期记忆]\n' + memory, '[交接便签]\n' + notes, '[梦境余韵]\n' + dream, '【开场交接结束】'].join('\n\n') }],
    isError: false,
  });

  for (const args of [{ mode: 'turn', scope: 'aru_opening' }, { mode: 'unexpected', scope: 'aru_opening' }, { scope: 'unexpected' }]) {
    assert.equal((await invoke(args)).isError, true);
  }
  assert.equal(calls.length, 1);
  assert.deepEqual(await invoke({ mode: 'session_start' }), {
    content: [{ type: 'text', text: envelope.additionalContext }],
    isError: false,
    structuredContent: envelope,
  });
  handlers.context = async () => ({ ...envelope, delivered: false });
  assert.deepEqual(await invoke({ scope: 'aru_opening', mode: 'session_start', force: true }), {
    content: [{ type: 'text', text: '本轮暂时没有可用的开场交接。' }],
    isError: false,
  });
  handlers.context = async () => { throw new Error('PRIVATE-HANDLER-FAILURE'); };
  assert.deepEqual(await invoke({ scope: 'aru_opening', mode: 'session_start', force: true }), {
    content: [{ type: 'text', text: '开场交接暂不可用。' }],
    isError: true,
  });
});
