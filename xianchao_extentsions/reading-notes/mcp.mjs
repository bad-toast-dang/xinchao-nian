export const READING_NOTES_TOOL = {
  name: 'xinchao_cabin_reading_notes',
  title: '小屋读书笔记',
  description: '与 User 共用的读书笔记。list 查找，get 读取原文和书评，add 代记，edit 修改笔记，delete 删除笔记及其书评，review 留下你的书评或追评。收到「User 发出一条书评」的通知时，可用提供的笔记 ID 读取详情，并用该书评 ID 追评。',
  inputSchema: {
    type: 'object',
    required: ['action'],
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: ['list', 'get', 'add', 'edit', 'delete', 'review'] },
      id: { type: 'string', description: 'get、edit、delete、review 要操作的笔记 ID' },
      title: { type: 'string', maxLength: 120, description: '书名，add 必填，edit 可填' },
      chapter: { type: 'string', maxLength: 80, description: '可选章节，空字符串可清空' },
      pages: { type: 'string', maxLength: 40, description: '可选页码或范围，例如 42–43，空字符串可清空' },
      excerpt: { type: 'string', maxLength: 3000, description: '原文，add 必填，edit 可填' },
      reviewText: { type: 'string', maxLength: 1200, description: 'add 时随笔记一同发表的可选书评，署名为你' },
      text: { type: 'string', maxLength: 1200, description: 'review 必填，书评或追评的正文' },
      replyTo: { type: ['string', 'null'], description: 'review 追评时指定本条笔记内已有书评的 ID。省略则发一条新书评' },
      event_id: { type: 'string', maxLength: 120, description: '可选，add 或 review 重试时使用同一 ID 可避免重复发布' },
      q: { type: 'string', maxLength: 120, description: 'list 查找书名、章节、页数、原文或书评文字' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'list 返回条数，默认 30' },
      offset: { type: 'integer', minimum: 0, description: 'list 偏移量，默认 0' },
    },
  },
};

function book(note) {
  return ['《' + note.title + '》', note.chapter, note.pages && '第 ' + note.pages + ' 页'].filter(Boolean).join(' · ');
}

export function readingNotesToolText(action, result) {
  if (action === 'list') {
    if (!result.total) return '没有符合条件的读书笔记。';
    return [
      '找到 ' + result.total + ' 条读书笔记，本页 ' + result.notes.length + ' 条。',
      ...result.notes.map((note) => '- ' + book(note) + '（' + note.id + '，' + note.reviewCount + ' 条书评）'),
    ].join('\n');
  }
  if (action === 'get') {
    const { note, people } = result;
    const recent = note.reviews.slice(-12);
    const lines = [book(note) + '（' + note.id + '）', '原文\n' + note.excerpt];
    if (note.reviews.length > recent.length) lines.push('以下是最近 12 条书评。完整记录见结构化内容。');
    for (const review of recent) {
      const reply = review.replyTo ? '，追评 ' + review.replyTo : '';
      lines.push(people[review.author] + ' · ' + review.createdAt + '（' + review.id + reply + '）\n' + review.text);
    }
    return lines.join('\n\n');
  }
  if (action === 'delete') return '已删除读书笔记。';
  if (action === 'review') {
    return (result.duplicate ? '已保存过' : '已发布') + (result.review.replyTo ? '追评' : '书评') + '（' + result.review.id + '）。';
  }
  return book(result.note) + (action === 'edit' ? '已更新' : '已记下') + '（' + result.note.id + '）。';
}
