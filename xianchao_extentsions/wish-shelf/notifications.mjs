import { WISH_SHELF_TOOL } from './mcp.mjs';

const changes = {
  add: '往心愿置物架放了一个新心愿',
  edit: '更新了一个心愿',
  check: '给一个心愿盖了章',
  delete: '从心愿置物架取下了一个心愿',
};

export function wishShelfDelivery(notice, userName) {
  const action = notice.action === 'delete' ? 'list 查看置物架' : 'get 查看心愿';
  return {
    eventId: 'wish-update:' + notice.id,
    reason: 'user_note',
    message: userName + changes[notice.action] + '。心愿 ID：' + notice.wishId +
      '。可以用 ' + WISH_SHELF_TOOL.name + ' 的 ' + action + '。',
  };
}
