import { ReadingNotesError } from './store.mjs';

export const READING_NOTES_ROUTE = '/dashboard/api/cabin/reading-notes';
const methods = ['GET', 'POST', 'PATCH', 'DELETE'];

export async function readingNotesRequest(notes, method, query, readJson) {
  if (!methods.includes(method)) {
    return { status: 405, body: { error: 'method not allowed' }, headers: { Allow: methods.join(', ') } };
  }
  let input;
  if (method === 'GET') {
    input = Object.fromEntries(query);
    for (const field of ['limit', 'offset']) {
      if (Object.hasOwn(input, field)) input[field] = /^\d+$/.test(input[field]) ? Number(input[field]) : NaN;
    }
    input.action = Object.hasOwn(input, 'id') ? 'get' : 'list';
  } else {
    try {
      input = await readJson();
    } catch {
      return { status: 400, body: { error: '请提交有效的 JSON 对象，大小不能超过 1 MB。' } };
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { status: 400, body: { error: '读书笔记操作必须是 JSON 对象。' } };
    }
    const defaultAction = { POST: 'add', PATCH: 'edit', DELETE: 'delete' }[method];
    input.action ??= defaultAction;
    if (input.action !== defaultAction && !(method === 'POST' && input.action === 'review')) {
      return { status: 400, body: { error: '请选择有效的读书笔记操作。' } };
    }
  }
  try {
    const body = await notes.execute(input, 'user');
    return { status: method === 'POST' && !body.duplicate ? 201 : 200, body };
  } catch (error) {
    if (error instanceof ReadingNotesError) return { status: error.status, body: { error: error.message } };
    return { status: 500, body: { error: '暂时无法读写读书笔记。' } };
  }
}
