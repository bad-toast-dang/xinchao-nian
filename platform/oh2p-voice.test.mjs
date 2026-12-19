import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createOh2pSessionFactory, mijiaCommand } from './oh2p-voice.mjs';

test('createOh2pSessionFactory keeps 4-turn history, resets after 2 min idle, and serializes turns', async () => {
  let now = 1_000_000;
  const seenHistories = [];
  const factory = createOh2pSessionFactory({
    promptText: '你是顾岚。',
    nowMs: () => now,
    sendChat: async ({ messages }) => {
      seenHistories.push(messages.map((m) => [m.role, m.content]));
      const user = messages.at(-1).content;
      return '回复：' + user;
    },
  });

  const session = factory.createSession('sess-1');
  for (let i = 1; i <= 5; i += 1) {
    const res = await session.replyWithMeta(`第${i}句`);
    assert.equal(res.kind, 'chat');
    assert.equal(res.text, `回复：第${i}句`);
  }
  assert.equal(session.snapshotHistory().length, 8);
  assert.equal(seenHistories[4].filter(([r]) => r === 'user').length, 5);

  now += 121_000;
  await session.reply('超时新句');
  assert.equal(session.snapshotHistory().length, 2);
});

test('mijiaCommand lists only when power === false and clarifies unknown or duplicate targets', async () => {
  let writeCount = 0;
  const mijia = {
    listScenes: async () => [{ id: 's1', name: '离家模式' }, { id: 's2', name: '晚安模式' }],
    listDevices: async () => [
      { id: 'd1', name: '卧室台灯', power: false },
      { id: 'd2', name: '书房台灯', power: true },
    ],
    controlDevice: async () => { writeCount += 1; return { ok: true }; },
    runScene: async () => { writeCount += 1; return { ok: true }; },
  };

  const listed = await mijiaCommand('列出米家场景', mijia);
  assert.equal(listed.kind, 'scene');
  assert.match(listed.text, /离家模式/);

  const readOnlyPower = await mijiaCommand('打开卧室台灯', mijia, { power: false });
  assert.equal(readOnlyPower.kind, 'device');
  assert.equal(writeCount, 0);

  const dup = await mijiaCommand('打开台灯', mijia, { power: true });
  assert.equal(dup.kind, 'clarify');
  assert.equal(writeCount, 0);

  const unknown = await mijiaCommand('打开空气净化器', mijia, { power: true });
  assert.equal(unknown.kind, 'clarify');
  assert.equal(writeCount, 0);

  const dim = await mijiaCommand('打开卧室台灯并把亮度调到50%', mijia, { power: true });
  assert.equal(dim.kind, 'unavailable');
  assert.equal(writeCount, 0);

  const ok = await mijiaCommand('打开卧室台灯', mijia, { power: true });
  assert.equal(ok.kind, 'device');
  assert.equal(writeCount, 1);
});
