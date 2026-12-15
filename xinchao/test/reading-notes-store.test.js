import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ReadingNotes, ReadingNotesError, newReadingNotesState } from '../../xianchao_extentsions/reading-notes/store.mjs';
import { StateStore } from '../src/state-store.js';

const people = { user: '用户', char: '伙伴' };
const firstAt = new Date('2026-12-14T04:05:06Z');
const secondAt = new Date('2026-12-14T04:05:07Z');
const thirdAt = new Date('2026-12-14T04:05:08Z');

async function makeStore(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'xinchao-reading-notes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return () => new ReadingNotes(new StateStore(join(dir, 'reading-notes.json'), newReadingNotesState), { people, ...options });
}

const withStatus = (status) => (error) => error instanceof ReadingNotesError && error.status === status;

test('stores shared notes and summaries without exposing entry contents or retry keys', async (t) => {
  const open = await makeStore(t);
  const shelf = open();
  const input = { action: 'add', title: '  CafÉ  ', chapter: ' 第一章 ', excerpt: '窗台上的光。', event_id: 'test-note' };
  const [first, second] = await Promise.all([shelf.execute(input, 'user', firstAt), shelf.execute(input, 'user', firstAt)]);
  assert.equal(first.note.id, second.note.id);
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.deepEqual(first.note.reviews, []);
  const { id } = first.note;

  const { note: edited } = await shelf.execute({ action: 'edit', id, pages: '42–43', chapter: '' }, 'char', secondAt);
  assert.equal(edited.chapter, '');
  assert.equal(edited.pages, '42–43');
  assert.equal(edited.createdBy, 'user');
  assert.equal(edited.updatedBy, 'char');
  const reopened = open();
  const search = await reopened.execute({ action: 'list', q: 'CAFE\u0301' }, 'char');
  assert.deepEqual(search, {
    people,
    notes: [{ id, title: 'CafÉ', pages: '42–43', chapter: '', createdAt: firstAt.toISOString(), createdBy: 'user',
      updatedAt: secondAt.toISOString(), updatedBy: 'char', reviewCount: 0 }],
    total: 1,
    offset: 0,
  });
  const { note } = await reopened.execute({ action: 'get', id }, 'user');
  assert.deepEqual(note, edited);
  assert.equal(note.excerpt, '窗台上的光。');
  assert.equal('eventId' in note, false);
  assert.deepEqual(await reopened.pendingNotifications(), []);
});

test('persists user review notices atomically and maintains replies, timestamps, and actor-scoped retries', async (t) => {
  const open = await makeStore(t, { noticeEnabled: true });
  const shelf = open();
  const input = { action: 'add', title: '散步', excerpt: '黄昏的风。', reviewText: '想读下一段。', event_id: 'review-with-note' };
  const first = await shelf.execute(input, 'user', firstAt);
  const duplicate = await shelf.execute(input, 'user', secondAt);
  const id = first.note.id;
  assert.deepEqual(first.review, { id: first.review.id, author: 'user', text: '想读下一段。', replyTo: null, createdAt: firstAt.toISOString() });
  assert.deepEqual(duplicate, { ...first, duplicate: true });
  assert.deepEqual(await shelf.pendingNotifications(), [{ id: first.review.id, noteId: id, replyTo: null }]);

  const replyInput = { action: 'review', id, text: '一起读。', replyTo: first.review.id, event_id: 'follow-up' };
  const [charReply, retriedReply] = await Promise.all([shelf.execute(replyInput, 'char', secondAt), shelf.execute(replyInput, 'char', secondAt)]);
  assert.equal(charReply.review.author, 'char');
  assert.equal(charReply.review.createdAt, secondAt.toISOString());
  assert.deepEqual(retriedReply, { ...charReply, duplicate: true });
  const userReply = await shelf.execute({ ...replyInput, text: '明天继续。', replyTo: charReply.review.id }, 'user', thirdAt);
  assert.equal(userReply.duplicate, false);
  assert.deepEqual(userReply.note.reviews, [first.review, charReply.review, userReply.review]);
  assert.equal(userReply.review.createdAt, thirdAt.toISOString());

  const reopened = open();
  const notice = { id: userReply.review.id, noteId: id, replyTo: charReply.review.id };
  assert.equal((await reopened.execute({ action: 'list', q: '继续' }, 'user')).notes[0].reviewCount, 3);
  await reopened.acknowledgeNotification(first.review.id);
  assert.deepEqual(await reopened.pendingNotifications(), [notice]);
  assert.deepEqual(await reopened.execute({ action: 'delete', id }, 'char'), { id, deleted: true });
  assert.deepEqual(await reopened.pendingNotifications(), []);
  await assert.rejects(reopened.execute({ action: 'get', id }, 'user'), withStatus(404));
});

test('rejects forged authors and unknown reply targets without changing the note or notices', async (t) => {
  const open = await makeStore(t, { noticeEnabled: true });
  const shelf = open();
  const { note } = await shelf.execute({ action: 'add', title: '书信', excerpt: '把信放到桌上。', reviewText: '' }, 'user');
  const reply = { action: 'review', id: note.id, text: '重读一遍。' };
  await assert.rejects(shelf.execute({ ...reply, author: 'char' }, 'user'), withStatus(400));
  await assert.rejects(shelf.execute({ ...reply, replyTo: 'missing' }, 'user'), withStatus(404));
  await assert.rejects(shelf.execute({ ...reply, text: ' ' }, 'user'), withStatus(400));
  await assert.rejects(shelf.execute({ action: ['delete'], id: note.id }, 'user'), withStatus(400));
  const result = await shelf.execute({ action: 'get', id: note.id }, 'char');
  assert.deepEqual(result.note, note);
  assert.deepEqual(await shelf.pendingNotifications(), []);
});
