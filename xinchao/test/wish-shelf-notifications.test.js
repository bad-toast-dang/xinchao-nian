import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { newWishShelfState, WishShelf } from '../../xianchao_extentsions/wish-shelf/store.mjs';
import { StateStore } from '../src/state-store.js';

const config = { people: { user: '用户', char: '伙伴' }, categories: [] };

test('Wish Shelf keeps only actual user changes in its durable notification queue', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'xinchao-wish-notices-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'wish-shelf.json');
  await writeFile(path, JSON.stringify({ schemaVersion: 1, wishes: [], tagHistory: [] }));
  const open = (options = {}) => new WishShelf(new StateStore(path, newWishShelfState), { ...config, ...options });
  const shelf = open({ noticeEnabled: true });
  assert.deepEqual(await shelf.pendingNotifications(), []);

  const add = { action: 'add', title: '读书', tags: ['周末'], event_id: 'wish-add' };
  const [created, retry] = await Promise.all([shelf.execute(add, 'user'), shelf.execute(add, 'user')]);
  assert.equal(retry.duplicate, true);
  const { id } = created.wish;
  const { wish: charWish } = await shelf.execute({ action: 'add', title: '散步' }, 'char');
  await shelf.execute({ action: 'edit', id: charWish.id, description: '往海边走。' }, 'char');
  const before = await shelf.execute({ action: 'get', id }, 'user');
  const noop = await shelf.execute({ action: 'edit', id, title: '读书', tags: ['周末'] }, 'user', new Date('2027-01-01T00:00:00Z'));
  assert.deepEqual(noop.wish, before.wish);
  await shelf.execute({ action: 'edit', id, priority: 'high' }, 'user');
  await shelf.execute({ action: 'move', id, relativeTo: charWish.id, position: 'after' }, 'user');
  await assert.rejects(shelf.execute({ action: 'edit', id, title: '' }, 'user'));
  await shelf.execute({ action: 'check', id }, 'user');
  await shelf.execute({ action: 'check', id }, 'user');
  await shelf.execute({ action: 'check', id: charWish.id }, 'char');
  await shelf.execute({ action: 'delete', id: charWish.id }, 'char');
  await shelf.execute({ action: 'delete', id }, 'user');
  await assert.rejects(shelf.execute({ action: 'delete', id }, 'user'));
  await shelf.execute({ action: 'list' }, 'user');

  const reopened = open({ noticeEnabled: true });
  let notices = await reopened.pendingNotifications();
  assert.deepEqual(notices.map(({ wishId, action }) => ({ wishId, action })), ['add', 'edit', 'check', 'delete'].map((action) => ({ wishId: id, action })));
  assert.equal(new Set(notices.map((notice) => notice.id)).size, 4);
  await reopened.acknowledgeNotification(notices[0].id);
  notices = notices.slice(1);
  const disabled = open();
  await disabled.execute({ action: 'add', title: '喝茶' }, 'user');
  assert.deepEqual(await disabled.pendingNotifications(), notices);
});
