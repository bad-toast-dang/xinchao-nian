import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';

const roles = ['user', 'char'];
const priorities = ['low', 'normal', 'high'];
const wishFields = ['title', 'description', 'category', 'tags', 'priority', 'pinned', 'charFavorite'];
const fieldsByAction = {
  list: ['status', 'category', 'tag', 'q', 'limit', 'offset'],
  get: ['id'],
  add: [...wishFields, 'event_id'],
  edit: ['id', ...wishFields],
  move: ['id', 'relativeTo', 'position'],
  check: ['id'],
  delete: ['id'],
};
const maxWishes = 1000;

export class WishShelfError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function newWishShelfState() {
  return { schemaVersion: 1, wishes: [], tagHistory: [], notifications: [] };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value, name, max, { empty = false } = {}) {
  if (typeof value !== 'string' || (!empty && !value.trim())) {
    throw new WishShelfError(
      empty ? name + '必须是文字。' : '请填写' + name + '。',
    );
  }
  const trimmed = value.trim();
  if (trimmed.length > max) throw new WishShelfError(name + '最多 ' + max + ' 个字符。');
  return trimmed;
}

function choice(value, choices, name) {
  if (!choices.includes(value)) throw new WishShelfError(name + '可选：' + choices.join('、') + '。');
  return value;
}

function boolean(value, name) {
  if (typeof value !== 'boolean') throw new WishShelfError(name + '必须是 true 或 false。');
  return value;
}

function normalizedKey(value) {
  return value.normalize('NFC').toLowerCase();
}

function uniqueTags(labels) {
  const tags = new Map();
  for (const tag of labels) {
    const key = normalizedKey(tag);
    if (!tags.has(key)) tags.set(key, tag);
  }
  return [...tags.values()];
}

function tagList(value) {
  if (!Array.isArray(value)) throw new WishShelfError('标签必须是文字列表。');
  const tags = uniqueTags(value.map((tag) => text(tag, '标签', 24)));
  if (tags.length > 8) throw new WishShelfError('每个心愿最多 8 个标签。');
  return tags;
}

function shelfTagHistory({ tagHistory, wishes }) {
  if (tagHistory) return tagHistory;
  const recentWishes = [...wishes].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return uniqueTags(recentWishes.flatMap((wish) => wish.tags));
}

function rememberTags(state, used = []) {
  if (used.length || !state.tagHistory) state.tagHistory = uniqueTags([...used, ...shelfTagHistory(state)]);
}

function pageNumber(value, name, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new WishShelfError(name + '超出允许范围。');
  }
  return value;
}

export async function loadWishShelfConfig(path) {
  const defaults = JSON.parse(await readFile(new URL('./config.json', import.meta.url), 'utf8'));
  const custom = path ? JSON.parse(await readFile(path, 'utf8')) : {};
  if (!isObject(custom) || (Object.hasOwn(custom, 'people') && !isObject(custom.people))) {
    throw new WishShelfError('心愿置物架配置和 people 必须是 JSON 对象。');
  }
  const people = Object.fromEntries(roles.map((role) => [
    role,
    text(custom.people?.[role] ?? defaults.people[role], role + ' 名字', 60),
  ]));
  const configuredCategories = custom.categories ?? defaults.categories;
  if (!Array.isArray(configuredCategories)) throw new WishShelfError('心愿分类必须是列表。');
  const ids = new Set();
  const categories = configuredCategories.map((category) => {
    const id = text(category?.id, '分类 ID', 48);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || ids.has(id)) {
      throw new WishShelfError('分类 ID 必须唯一，并只包含小写字母、数字或连字符。');
    }
    ids.add(id);
    return { id, label: text(category?.label, '分类名称', 60) };
  });
  return { people, categories };
}

function visibleWish({ eventId, ...wish }) {
  return wish;
}

function wishIndex(wishes, id) {
  const index = wishes.findIndex((wish) => wish.id === id);
  if (index === -1) throw new WishShelfError('找不到这个心愿。', 404);
  return index;
}

export class WishShelf {
  #ready;

  constructor(state, { people, categories, noticeEnabled = false }) {
    this.state = state;
    this.people = people;
    this.categories = categories;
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
    if (!isObject(input)) throw new WishShelfError('心愿操作必须是 JSON 对象。');
    const { action } = input;
    if (typeof action !== 'string' || !Object.hasOwn(fieldsByAction, action)) {
      throw new WishShelfError('请选择有效的心愿操作。');
    }
    for (const field of Object.keys(input)) {
      if (field !== 'action' && !fieldsByAction[action].includes(field)) {
        throw new WishShelfError('这个操作不支持字段 ' + field + '。');
      }
    }
    choice(actor, roles, '操作者');
    await this.ensureReady();
    if (action === 'list') return this.list(input);
    if (action === 'add') return this.add(input, actor, now);

    const id = text(input.id, '心愿 ID', 64);
    if (action === 'get') {
      const { wishes } = await this.state.read();
      return { wish: visibleWish(wishes[wishIndex(wishes, id)]), people: this.people };
    }
    return this.change(action, id, input, actor, now);
  }

  async list(input) {
    const status = choice(input.status ?? 'all', ['pending', 'completed', 'all'], '状态');
    const category = input.category === undefined ? null : text(input.category, '分类', 48);
    const tag = input.tag === undefined ? null : normalizedKey(text(input.tag, '标签', 24));
    const query = input.q === undefined ? '' : normalizedKey(text(input.q, '搜索词', 120, { empty: true }));
    const offset = pageNumber(input.offset ?? 0, '偏移量', 0);
    const limit = input.limit === undefined ? maxWishes : pageNumber(input.limit, '条数', 1, 100);
    const state = await this.state.read();
    const matches = state.wishes.filter((wish) => {
      if (status !== 'all' && Boolean(wish.completedAt) !== (status === 'completed')) return false;
      if (category !== null && category !== wish.category) return false;
      if (tag !== null && !wish.tags.some((entry) => normalizedKey(entry) === tag)) return false;
      return !query || [wish.title, wish.description, ...wish.tags].some((part) => normalizedKey(part).includes(query));
    });
    const pending = matches.filter((wish) => !wish.completedAt);
    const completed = matches.filter((wish) => wish.completedAt)
      .sort((a, b) => b.completedAt.localeCompare(a.completedAt));
    const ordered = [...pending.filter((wish) => wish.pinned), ...pending.filter((wish) => !wish.pinned), ...completed];
    return {
      people: this.people,
      categories: this.categories,
      tagHistory: shelfTagHistory(state),
      wishes: ordered.slice(offset, offset + limit).map(visibleWish),
      total: ordered.length,
      offset,
    };
  }

  editFields(input, actor) {
    const changes = {};
    if (Object.hasOwn(input, 'title')) changes.title = text(input.title, '心愿标题', 120);
    if (Object.hasOwn(input, 'description')) changes.description = text(input.description, '心愿描述', 2000, { empty: true });
    if (Object.hasOwn(input, 'category')) {
      changes.category = input.category === null ? null : choice(input.category, this.categories.map(({ id }) => id), '分类');
    }
    if (Object.hasOwn(input, 'tags')) changes.tags = tagList(input.tags);
    if (Object.hasOwn(input, 'priority')) changes.priority = choice(input.priority, priorities, '优先级');
    if (Object.hasOwn(input, 'pinned')) changes.pinned = boolean(input.pinned, '置顶');
    if (Object.hasOwn(input, 'charFavorite')) {
      if (actor !== 'char') throw new WishShelfError('偏爱标记由 ' + this.people.char + ' 设置。', 403);
      changes.charFavorite = boolean(input.charFavorite, '偏爱标记');
    }
    return changes;
  }

  async add(input, actor, now) {
    const changes = this.editFields(input, actor);
    if (!changes.title) throw new WishShelfError('请填写心愿标题。');
    const eventId = input.event_id === undefined ? null : text(input.event_id, '事件 ID', 120);
    const createdAt = now.toISOString();
    let result;
    await this.state.update((state) => {
      const existing = eventId && state.wishes.find((wish) => wish.eventId === eventId && wish.createdBy === actor);
      if (existing) {
        result = { wish: visibleWish(existing), duplicate: true };
        return state;
      }
      if (state.wishes.length >= maxWishes) throw new WishShelfError('置物架已满。', 409);
      const wish = {
        id: randomUUID(), eventId,
        description: '', category: null, tags: [], priority: 'normal', pinned: false, charFavorite: false,
        ...changes,
        createdAt, createdBy: actor, updatedAt: createdAt, updatedBy: actor,
        completedAt: null, completedBy: null,
      };
      rememberTags(state, wish.tags);
      state.wishes.push(wish);
      this.recordNotification(state, actor, wish.id, 'add');
      result = { wish: visibleWish(wish), duplicate: false };
      return state;
    });
    return result;
  }

  async change(action, id, input, actor, now) {
    const changes = action === 'edit' ? this.editFields(input, actor) : {};
    if (action === 'edit' && Object.keys(changes).length === 0) throw new WishShelfError('请填写要修改的内容。');
    const updatedAt = now.toISOString();
    let result;
    await this.state.update((state) => {
      const index = wishIndex(state.wishes, id);
      const wish = state.wishes[index];
      const edited = action === 'edit' && Object.entries(changes).some(([field, value]) => !isDeepStrictEqual(wish[field], value));
      rememberTags(state, edited ? changes.tags : undefined);
      if (action === 'delete') {
        state.wishes.splice(index, 1);
        this.recordNotification(state, actor, id, action);
        result = { id, deleted: true };
        return state;
      }
      const moved = action === 'move' && this.move(state.wishes, index, input);
      const checked = action === 'check' && !wish.completedAt;
      if (checked) Object.assign(changes, { completedAt: updatedAt, completedBy: actor });
      if (moved || edited || checked) Object.assign(wish, changes, { updatedAt, updatedBy: actor });
      if (edited || checked) this.recordNotification(state, actor, id, action);
      result = { wish: visibleWish(wish) };
      return state;
    });
    return result;
  }

  recordNotification(state, actor, wishId, action) {
    if (!this.noticeEnabled || actor !== 'user') return;
    state.notifications ??= [];
    state.notifications.push({ id: randomUUID(), wishId, action });
  }

  async pendingNotifications() {
    await this.ensureReady();
    const { notifications = [] } = await this.state.read();
    return notifications;
  }

  async acknowledgeNotification(id) {
    await this.ensureReady();
    await this.state.update((state) => {
      if (state.notifications) state.notifications = state.notifications.filter((notice) => notice.id !== id);
      return state;
    });
  }

  move(wishes, index, input) {
    const wish = wishes[index];
    const relativeTo = text(input.relativeTo, '参照心愿 ID', 64);
    const position = choice(input.position, ['before', 'after'], '移动位置');
    if (wish.id === relativeTo) throw new WishShelfError('请选择另一条心愿作为参照。');
    const targetIndex = wishIndex(wishes, relativeTo);
    const target = wishes[targetIndex];
    if (wish.completedAt || target.completedAt || wish.pinned !== target.pinned) {
      throw new WishShelfError('请在同一置顶状态的待完成心愿之间移动。', 409);
    }
    const insertionIndex = targetIndex - Number(index < targetIndex) + Number(position === 'after');
    if (insertionIndex === index) return false;
    wishes.splice(index, 1);
    wishes.splice(insertionIndex, 0, wish);
    return true;
  }
}
