import { READING_NOTES_TOOL } from './mcp.mjs';

export function readingReviewDelivery(notice, userName) {
  const followup = notice.replyTo ? '（追评）' : '';
  return {
    eventId: 'reading-review:' + notice.id,
    reason: 'user_note',
    message: userName + '发出一条书评' + followup + '。笔记 ID：' + notice.noteId +
      '；书评 ID：' + notice.id + '。可以用 ' + READING_NOTES_TOOL.name + ' 的 get 读取，追评时把书评 ID 填入 replyTo。',
  };
}
