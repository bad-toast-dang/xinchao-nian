import { WishShelfError } from './store.mjs';

export const WISH_SHELF_ROUTE = '/dashboard/api/cabin/wishes';
const methods = ['GET', 'POST', 'PATCH', 'DELETE'];

export async function wishShelfRequest(shelf, method, query, readJson) {
  if (!methods.includes(method)) {
    return { status: 405, body: { error: 'method not allowed' }, headers: { Allow: methods.join(', ') } };
  }
  let input;
  if (method === 'GET') {
    input = Object.fromEntries(query);
    for (const field of ['limit', 'offset']) {
      if (!Object.hasOwn(input, field)) continue;
      input[field] = /^\d+$/.test(input[field]) ? Number(input[field]) : NaN;
    }
    input.action = Object.hasOwn(input, 'id') ? 'get' : 'list';
  } else {
    try {
      input = await readJson();
    } catch {
      return { status: 400, body: { error: '请提交有效的 JSON 对象，大小不能超过 1 MB。' } };
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { status: 400, body: { error: '心愿操作必须是 JSON 对象。' } };
    }
    if (method === 'POST') input.action = 'add';
    if (method === 'DELETE') input.action = 'delete';
    if (method === 'PATCH' && !['edit', 'move', 'check'].includes(input.action)) {
      return { status: 400, body: { error: '请选择编辑、移动或盖章。' } };
    }
  }
  try {
    const body = await shelf.execute(input, 'user');
    return { status: method === 'POST' && !body.duplicate ? 201 : 200, body };
  } catch (error) {
    if (error instanceof WishShelfError) return { status: error.status, body: { error: error.message } };
    return { status: 500, body: { error: '暂时无法读写心愿置物架。' } };
  }
}
