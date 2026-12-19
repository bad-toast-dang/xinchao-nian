import assert from 'node:assert/strict';
import test from 'node:test';
import { createHookRecallHandler } from '../src/hook-recall.js';

test('hook-recall validates strict {"query":"..."} body and caps at 3 matches', async () => {
  const handler = createHookRecallHandler({
    readEnabled: true,
    ombre: {
      hookRecall: async (query) => ({
        matches: [
          { id: 'b1', text: '测试茶饮是桂花乌龙：' + query },
          { id: 'b2', text: '测试书签是蓝色的' },
          { id: 'b3', text: '第三条' },
          { id: 'b4', text: '第四条不应返回' },
        ],
      }),
    },
  });

  const badKeys = await handler({ query: '茶饮', extra: 1 });
  assert.equal(badKeys.status, 400);

  const emptyQuery = await handler({ query: '   ' });
  assert.equal(emptyQuery.status, 400);

  const ok = await handler({ query: '喜欢喝什么茶' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.matches.length, 3);
  assert.equal(ok.body.matches[0].id, 'b1');
});

test('hook-recall fails cleanly with 503 when OB read is disabled or fails', async () => {
  const disabled = createHookRecallHandler({ readEnabled: false, ombre: {} });
  assert.equal((await disabled({ query: '茶' })).status, 503);

  const broken = createHookRecallHandler({
    readEnabled: true,
    ombre: { hookRecall: async () => { throw new Error('OB down'); } },
  });
  assert.equal((await broken({ query: '茶' })).status, 503);
});
