import { randomUUID } from 'node:crypto';

const noteFields = {
  title: ['书名', 120],
  chapter: ['章节', 80],
  pages: ['页数', 40],
  excerpt: ['原文', 3000],
};
const fieldsByAction = {
  list: ['q', 'limit', 'offset'],
  get: ['id'],
  add: [...Object.keys(noteFields), 'reviewText', 'event_id'],
  edit: ['id', ...Object.keys(noteFields)],
  review: ['id', 'text', 'replyTo', 'event_id'],
  delete: ['id'],
};
const maxNotes = 1000;
const maxReviews = 500;

export class ReadingNotesError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function newReadingNotesState() {
  return { schemaVersion: 1, notes: [], notifications: [] };
}

function text(value, name, max, { empty = false } = {}) {
  if (typeof value !== 'string' || (!empty && !value.trim())) {
    throw new ReadingNotesError(empty ? name + '必须是文字。' : '请填写' + name + '。');
  }
  const trimmed = value.trim();
  if (trimmed.length > max) throw new ReadingNotesError(name + '最多 ' + max + ' 个字符。');
  return trimmed;
}

function validateInput(input, actor) {
  if (!['user', 'char'].includes(actor)) throw new ReadingNotesError('无法识别操作者。', 403);
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.action !== 'string' || !Object.hasOwn(fieldsByAction, input.action)) {
    throw new ReadingNotesError('请选择有效的读书笔记操作。');
  }
  for (const field of Object.keys(input)) {
    if (field !== 'action' && !fieldsByAction[input.action].includes(field)) {
      throw new ReadingNotesError('这个操作不支持字段 ' + field + '。');
    }
  }
}

function noteChanges(input, creating = false) {
  const changes = {};
  for (const [field, [label, limit]] of Object.entries(noteFields)) {
    const optional = field === 'chapter' || field === 'pages';
    if (Object.hasOwn(input, field) || (creating && !optional)) {
      changes[field] = text(input[field], label, limit, { empty: optional });
    }
  }
  return changes;
}

function eventId(input) {
  return input.event_id === undefined ? null : text(input.event_id, '事件 ID', 120);
}

function pageNumber(value, name, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ReadingNotesError(name + '超出允许范围。');
  }
  return value;
}

function noteIndex(notes, id) {
  const index = notes.findIndex((note) => note.id === id);
  if (index === -1) throw new ReadingNotesError('找不到这条读书笔记。', 404);
  return index;
}

function visibleReview({ eventId, ...review }) {
  return review;
}

function visibleNote({ eventId, initialReviewId, reviews, ...note }) {
  return { ...note, reviews: reviews.map(visibleReview) };
}

function noteSummary({ eventId, initialReviewId, excerpt, reviews, ...note }) {
  return { ...note, reviewCount: reviews.length };
}

function searchKey(value) {
  return value.normalize('NFC').toLowerCase();
}

export class ReadingNotes {
  #ready;

  constructor(state, { people, noticeEnabled = false }) {
    this.state = state;
    this.people = people;
    this.noticeEnabled = noticeEnabled;
  }

  async ensureReady() {
    this.#ready ??= this.state.read().then(() => {}).catch((error) => {
      this.#ready = undefined;
      throw error;
    });
    await this.#ready;
  }

  async execute(input, actor, now = new Date()) {
    validateInput(input, actor);
    await this.ensureReady();
    const { action } = input;
    if (action === 'list') return this.list(input);
    if (action === 'add') return this.add(input, actor, now);

    const id = text(input.id, '笔记 ID', 64);
    if (action === 'get') {
      const { notes } = await this.state.read();
      return { people: this.people, note: visibleNote(notes[noteIndex(notes, id)]) };
    }
    if (action === 'review') return this.addReview(id, input, actor, now);
    return this.change(action, id, input, actor, now);
  }

  async list(input) {
    const query = input.q === undefined ? '' : searchKey(text(input.q, '搜索词', 120, { empty: true }));
    const offset = pageNumber(input.offset ?? 0, '偏移量', 0);
    const limit = pageNumber(input.limit ?? 30, '条数', 1, 100);
    const { notes } = await this.state.read();
    const matches = notes.filter((note) => !query || [
      note.title, note.chapter, note.pages, note.excerpt, ...note.reviews.map((review) => review.text),
    ].some((part) => searchKey(part).includes(query)));
    matches.reverse().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { people: this.people, notes: matches.slice(offset, offset + limit).map(noteSummary), total: matches.length, offset };
  }

  async add(input, actor, now) {
    const changes = noteChanges(input, true);
    const event = eventId(input);
    const reviewText = input.reviewText === undefined ? '' : text(input.reviewText, '书评', 1200, { empty: true });
    const createdAt = now.toISOString();
    let result;
    await this.state.update((state) => {
      const existing = event && state.notes.find((note) => note.eventId === event && note.createdBy === actor);
      if (existing) {
        const initial = existing.reviews.find((review) => review.id === existing.initialReviewId);
        result = { note: visibleNote(existing), duplicate: true, ...(initial && { review: visibleReview(initial) }) };
        return state;
      }
      if (state.notes.length >= maxNotes) throw new ReadingNotesError('读书笔记已经存满。', 409);
      const note = {
        id: randomUUID(), eventId: event, chapter: '', pages: '', ...changes,
        createdAt, createdBy: actor, updatedAt: createdAt, updatedBy: actor, reviews: [],
      };
      result = { duplicate: false };
      if (reviewText) {
        const initial = this.appendReview(state, note, { text: reviewText, replyTo: null, eventId: null, author: actor, createdAt });
        note.initialReviewId = initial.id;
        result.review = visibleReview(initial);
      }
      state.notes.push(note);
      result.note = visibleNote(note);
      return state;
    });
    return result;
  }

  async addReview(id, input, actor, now) {
    const event = eventId(input);
    const reviewText = text(input.text, '书评', 1200);
    const replyTo = input.replyTo == null ? null : text(input.replyTo, '被追评的书评 ID', 64);
    const createdAt = now.toISOString();
    let result;
    await this.state.update((state) => {
      const note = state.notes[noteIndex(state.notes, id)];
      const existing = event && note.reviews.find((review) => review.eventId === event && review.author === actor);
      if (existing) {
        result = { note: visibleNote(note), review: visibleReview(existing), duplicate: true };
        return state;
      }
      if (replyTo && !note.reviews.some((review) => review.id === replyTo)) {
        throw new ReadingNotesError('这条笔记里找不到要追评的书评。', 404);
      }
      if (note.reviews.length >= maxReviews) throw new ReadingNotesError('这条笔记的书评已经存满。', 409);
      const review = this.appendReview(state, note, { text: reviewText, replyTo, eventId: event, author: actor, createdAt });
      result = { note: visibleNote(note), review: visibleReview(review), duplicate: false };
      return state;
    });
    return result;
  }

  appendReview(state, note, entry) {
    const review = { id: randomUUID(), ...entry };
    note.reviews.push(review);
    note.updatedAt = review.createdAt;
    note.updatedBy = review.author;
    if (this.noticeEnabled && review.author === 'user') {
      state.notifications.push({ id: review.id, noteId: note.id, replyTo: review.replyTo });
    }
    return review;
  }

  async change(action, id, input, actor, now) {
    const changes = action === 'edit' ? noteChanges(input) : {};
    if (action === 'edit' && Object.keys(changes).length === 0) throw new ReadingNotesError('请填写要修改的内容。');
    const updatedAt = now.toISOString();
    let result;
    await this.state.update((state) => {
      const index = noteIndex(state.notes, id);
      if (action === 'delete') {
        state.notes.splice(index, 1);
        state.notifications = state.notifications.filter((notice) => notice.noteId !== id);
        result = { id, deleted: true };
      } else {
        const note = Object.assign(state.notes[index], changes, { updatedAt, updatedBy: actor });
        result = { note: visibleNote(note) };
      }
      return state;
    });
    return result;
  }

  async pendingNotifications() {
    await this.ensureReady();
    const { notifications } = await this.state.read();
    return notifications;
  }

  async acknowledgeNotification(id) {
    await this.ensureReady();
    await this.state.update((state) => {
      state.notifications = state.notifications.filter((notice) => notice.id !== id);
      return state;
    });
  }
}
