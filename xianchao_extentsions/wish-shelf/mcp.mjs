export const LEGACY_WISH_SHELF_TOOL_NAME = 'xinchao_wish_shelf';

export const WISH_SHELF_TOOL = {
  name: 'xinchao_cabin_wish_shelf',
  title: '小屋心愿置物架',
  description: '读写你与 User 共享的心愿置物架。list 查看心愿、分类和使用过的标签，get 按 id 取详情，add 新增，edit 仅修改传入字段，move 按参照心愿移动，check 盖章完成，delete 删除。你可以置顶（pinned）和设置自己的偏爱（charFavorite）。新增会直接留在置物架上。',
  inputSchema: {
    type: 'object',
    required: ['action'],
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['list', 'get', 'add', 'edit', 'move', 'check', 'delete'] },
      id: { type: 'string', description: 'get、edit、move、check、delete 要操作的心愿 ID' },
      title: { type: 'string', maxLength: 120, description: 'add 必填，edit 可填' },
      description: { type: 'string', maxLength: 2000, description: '心愿细节，空字符串可清空' },
      category: { type: ['string', 'null'], description: '分类 ID，见 list 返回的 categories。list 可按分类过滤，add/edit 可用 null 设为未分类' },
      tags: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 24 }, description: 'add/edit 可自定义标签，也可复用 list 返回的 tagHistory。空列表会清空该心愿的标签' },
      priority: { type: 'string', enum: ['low', 'normal', 'high'] },
      pinned: { type: 'boolean', description: '是否置顶' },
      charFavorite: { type: 'boolean', description: '是否标为你特别偏爱的心愿' },
      event_id: { type: 'string', maxLength: 120, description: '可选，add 重试时使用同一 ID 可避免重复添加' },
      relativeTo: { type: 'string', description: 'move 专用，参照的心愿 ID，需与被移心愿同为待完成且置顶状态相同' },
      position: { type: 'string', enum: ['before', 'after'], description: 'move 放在参照心愿之前或之后' },
      status: { type: 'string', enum: ['all', 'pending', 'completed'], description: 'list 按状态过滤，默认 all' },
      tag: { type: 'string', maxLength: 24, description: 'list 按标签过滤' },
      q: { type: 'string', maxLength: 120, description: 'list 搜索标题、描述和标签' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'list 返回条数，默认 30' },
      offset: { type: 'integer', minimum: 0, description: 'list 从第几条开始，默认 0' },
    },
  },
};

const statusText = { add: '已放上置物架', edit: '已修改', move: '已调整顺序', check: '已盖章' };

export function wishShelfToolInput(args) {
  return args?.action === 'list' ? { limit: 30, ...args } : args;
}

export function wishShelfToolText(action, result) {
  if (action === 'list') {
    const heading = result.total
      ? '找到 ' + result.total + ' 条心愿，本页 ' + result.wishes.length + ' 条。'
      : '没有符合条件的心愿。';
    const lines = result.wishes.map((wish) =>
      '- ' + (wish.completedAt ? '【已盖章】' : '') + (wish.pinned ? '【置顶】' : '') +
      (wish.charFavorite ? '【偏爱】' : '') + wish.title + '（' + wish.id + '）',
    );
    const recentTags = result.tagHistory.slice(0, 12);
    if (recentTags.length) {
      const more = result.tagHistory.length > recentTags.length ? '…' : '';
      lines.push('最近用过的标签：' + recentTags.join('、') + more);
    }
    return [heading, ...lines].join('\n');
  }
  if (action === 'delete') return '已移除这条心愿。';
  if (action === 'get') {
    const { wish, people } = result;
    const stamp = wish.completedAt ? '，已由 ' + people[wish.completedBy] + ' 盖章' : '';
    return wish.title + '，由 ' + people[wish.createdBy] + ' 放上置物架' + stamp + '。';
  }
  const label = result.duplicate ? '已在置物架上' : statusText[action];
  return '「' + result.wish.title + '」' + label + '。';
}
