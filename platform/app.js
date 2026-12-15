import { createWishShelf } from '/extensions/wish-shelf/widget.js';
import { createReadingNotes } from '/extensions/reading-notes/widget.js';

const byId = (id) => document.getElementById(id);
const list = (value) => Array.isArray(value) ? value : [];
const dates = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const amounts = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const forms = document.querySelectorAll('.action-form');
const tabs = document.querySelectorAll('nav [data-view]');
const pendingEvents = new WeakMap();
const interactionTypes = {
  companionship: '陪伴', affection: '亲昵', intimacy: '亲密互动', sharing: '分享', discovery: '发现',
  task_progress: '推进事情', reflection: '自我回顾', conflict: '摩擦', loss: '失落',
  reconciliation: '和好', slighted: '未被回应', empathy: '共情', helped: '提供帮助', intrigued: '引起好奇',
};
const deliveryReasons = {
  user_interaction: '互动', user_note: '便签', user_feedback: '反馈', scheduled_interaction: '预约', self_signal: '自身信号',
};
const deliveryStates = { pending: '待投递', delivered: '已投递', failed: '失败', expired: '过期' };
let authenticated = false;
let activeView = 'now';
let viewTicket = 0;
let previewTicket = 0;
let selectedMemory = null;
let memories = [];

function node(tag, value, className) {
  const element = document.createElement(tag);
  if (value != null) element.textContent = value;
  if (className) element.className = className;
  return element;
}

function showStatus(element, message, error = false) {
  element.textContent = message;
  element.dataset.error = String(error);
}

function time(value) {
  const timestamp = Date.parse(value ?? '');
  return Number.isFinite(timestamp) ? dates.format(timestamp) : '';
}

function memoryTime(value) {
  // Historic OB timestamps without an explicit offset were written in UTC.
  const raw = String(value ?? '').trim();
  const timestamp = Date.parse(/^20\d\d-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?$/.test(raw) ? raw + 'Z' : raw);
  return Number.isFinite(timestamp) ? dates.format(timestamp) : '';
}

function percent(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) + '%' : '—';
}

class ApiError extends Error {
  constructor(status) {
    super('HTTP ' + status);
    this.status = status;
  }
}

async function api(path, method = 'GET', body) {
  const response = await fetch(path === '/platform/session' ? path : '/dashboard/' + path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
    signal: AbortSignal.timeout(16000),
  });
  if (!response.ok) throw new ApiError(response.status);
  return response.json();
}

function showSignIn(message = '', error = false) {
  authenticated = false;
  wishShelf.clear();
  readingNotes.clear();
  viewTicket += 1;
  previewTicket += 1;
  memories = [];
  selectedMemory = null;
  for (const id of ['current-emotion', 'current-cause', 'current-facts', 'drives', 'marks', 'thoughts', 'dreams',
    'awareness', 'personality', 'memory-list', 'memory-count', 'letters', 'ledger-totals', 'ledger', 'deliveries']) {
    byId(id).replaceChildren();
  }
  for (const form of forms) {
    form.reset();
    pendingEvents.delete(form);
    showStatus(form.querySelector('.status'), '');
  }
  byId('memory-search').value = '';
  byId('memory-domain').replaceChildren(new Option('全部', ''));
  byId('memory-preview-title').textContent = '原文预览';
  byId('memory-preview').textContent = '';
  byId('memory-dialog').close();
  byId('dashboard').hidden = true;
  byId('navigation').hidden = true;
  byId('logout').hidden = true;
  byId('sign-in').hidden = false;
  byId('owner-login').disabled = false;
  for (const element of byId('login-form').elements) element.disabled = false;
  showStatus(byId('login-status'), message, error);
}

function showRequestError(element, error, fallback) {
  if (error.status === 401) {
    showSignIn('会话已过期，请重新输入看板口令。', true);
    byId('access-token').focus();
  } else {
    showStatus(element, fallback, true);
  }
}

const wishShelf = createWishShelf(byId('wish-shelf'), {
  request: api,
  formatTime: time,
  onSessionExpired: () => showRequestError(byId('view-status'), { status: 401 }),
});

const readingNotes = createReadingNotes(byId('reading-notes'), {
  request: api,
  onSessionExpired: () => showRequestError(byId('view-status'), { status: 401 }),
});

function item(title, metadata, content) {
  const result = node('li');
  result.append(node('p', title, 'record-title'));
  if (metadata) result.append(node('p', metadata, 'record-meta'));
  if (content) result.append(node('p', content, 'record-text'));
  return result;
}

function renderList(id, entries, emptyLabel) {
  const target = byId(id);
  target.replaceChildren(...(entries.length ? entries : [node('li', emptyLabel, 'muted')]));
}

function renderCurrent(snapshot) {
  const emotion = snapshot.emotion ?? {};
  const consciousnessLabels = { awake: '清醒', sleeping: '睡眠' };
  const runtime = snapshot.runtime ?? {};
  const stamen = snapshot.stamen ?? {};
  const consciousness = consciousnessLabels[runtime.consciousness] ?? runtime.consciousness;
  const impact = emotion.lastCauseWhy || snapshot.mixed?.name;
  byId('current-emotion').textContent = emotion.shown || emotion.label || '暂无状态';
  byId('current-cause').textContent = typeof impact === 'string' ? impact : '';
  const facts = [
    ['意识', consciousness || '—'], ['愉悦', percent(emotion.valence)], ['唤醒', percent(emotion.arousal)],
    ['安全感', percent(stamen.security)], ['自信', percent(stamen.confidence)],
  ];
  byId('current-facts').replaceChildren(...facts.map(([label, value]) => {
    const fact = node('div');
    fact.append(node('dt', label), node('dd', value));
    return fact;
  }));

  const drives = list(snapshot.drives).map((drive) => {
    const label = drive.short || drive.label || drive.key;
    const row = node('div', null, 'drive');
    const reading = node('div', null, 'drive-value');
    reading.append(node('span', label), node('strong', percent(drive.value)));
    const meter = node('meter');
    meter.min = 0;
    meter.max = 1;
    meter.value = Math.max(0, Math.min(1, Number(drive.value) || 0));
    meter.setAttribute('aria-label', label);
    const annotations = [drive.trend, drive.sub];
    if (drive.satiety?.until) annotations.push('饱足至 ' + time(drive.satiety.until));
    row.append(reading, meter, node('p', annotations.filter(Boolean).join(' · '), 'drive-note'));
    return row;
  });
  byId('drives').replaceChildren(...(drives.length ? drives : [node('p', '暂无驱力数据。', 'muted')]));

  renderList('marks', list(emotion.marks).map((entry) => item(entry.word, time(entry.at), entry.why)), '最近没有情绪浮标。');
  renderList('thoughts', [
    ...list(snapshot.thoughts?.lines).map((entry) => item(entry.kind === 'obsession' ? '持续念头' : '闪念', '', entry.text)),
    ...list(snapshot.signals?.recent).map((entry) => item(entry.subject || '自身信号', time(entry.at), entry.text)),
  ], '还没有可查看的念头或信号。');
  renderList('dreams', list(snapshot.dreams).map((entry) => item(entry.image || '梦境', time(entry.createdAt),
    [entry.dream || entry.summary, entry.residue].filter(Boolean).join('\n\n') || '暂无可查看正文。')), '还没有梦境记录。');
  renderList('awareness', [
    ...list(snapshot.awareness?.open).map((entry) => item('待回顾', time(entry.createdAt), entry.text)),
    ...list(snapshot.awareness?.confirmed).map((entry) => item('已确认', time(entry.resolvedAt), entry.text)),
  ], '还没有觉察记录。');
  const personality = snapshot.personality ?? {};
  renderList('personality', [
    ...(personality.periodSummary ? [item('本期回顾', personality.month, personality.periodSummary)] : []),
    ...list(personality.anchors).map((anchor) => item(anchor.label, '行为锚点', anchor.description)),
    ...list(personality.dimensions).map((dimension) => item(dimension.label || dimension.key, '评分 ' + dimension.score, dimension.reason)),
  ], '还没有性格内核记录。');
}

async function showPreview(star, button) {
  const ticket = ++previewTicket;
  selectedMemory = star.id;
  for (const control of byId('memory-list').querySelectorAll('button')) {
    control.setAttribute('aria-pressed', String(control === button));
  }
  byId('memory-preview-title').textContent = star.title;
  showStatus(byId('memory-preview'), '正在读取摘录…');
  byId('memory-dialog').showModal();
  try {
    const preview = await api('api/memory-bucket?id=' + encodeURIComponent(star.id));
    if (ticket !== previewTicket) return;
    const summary = preview.available ? preview.preview + (preview.truncated ? '\n…' : '') : '这条记忆暂无可查看的摘录。';
    showStatus(byId('memory-preview'), summary);
  } catch (error) {
    if (ticket === previewTicket) showRequestError(byId('memory-preview'), error, '无法读取记忆摘录，请重试。');
  }
}

function renderMemories() {
  const query = byId('memory-search').value.trim().toLocaleLowerCase();
  const domain = byId('memory-domain').value;
  const filtered = memories.filter((star) => (
    (!domain || list(star.domains).includes(domain))
    && [star.title, ...list(star.domains), ...list(star.tags)].some((value) => String(value ?? '').toLocaleLowerCase().includes(query))
  ));
  renderList('memory-list', filtered.map((star) => {
    const row = node('li');
    const button = node('button', star.title || '未命名记忆', 'record-link');
    button.type = 'button';
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-controls', 'memory-dialog');
    button.setAttribute('aria-pressed', String(star.id === selectedMemory));
    button.addEventListener('click', () => void showPreview(star, button));
    const recordedAt = memoryTime(star.createdAt);
    const metadata = [...list(star.domains), recordedAt && '入库 ' + recordedAt, ...list(star.tags).map((tag) => '#' + tag)];
    row.append(button, node('p', metadata.filter(Boolean).join(' · '), 'record-meta'));
    return row;
  }), query || domain ? '没有符合条件的记忆。' : '还没有可查看的记忆。');
}

async function loadMemories(ticket) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const result = await api('api/memory-map');
    if (ticket !== viewTicket) return;
    if (result.reason === 'building') {
      byId('memory-count').textContent = '正在读取记忆索引…';
      await new Promise((resolve) => setTimeout(resolve, 2000));
      if (ticket !== viewTicket) return;
      continue;
    }
    memories = list(result.stars);
    const domains = [...new Set(memories.flatMap((star) => list(star.domains)))].sort();
    const filter = byId('memory-domain');
    const previous = filter.value;
    filter.replaceChildren(new Option('全部', ''), ...domains.map((name) => new Option(name, name)));
    if (domains.includes(previous)) filter.value = previous;
    byId('memory-count').textContent = result.available ? (result.total ?? memories.length) + ' 条记忆' : '目前无法读取记忆索引。';
    renderMemories();
    return;
  }
  byId('memory-count').textContent = '记忆索引仍在准备，请稍后刷新。';
}

function renderCabin(cabin) {
  renderList('letters', list(cabin.notes).slice(0, 40).map((letter) => {
    const unread = letter.from === 'ai' && !letter.readAt;
    const title = letter.from === 'ai' ? (unread ? 'AI 来信 · 未读' : 'AI 来信') : (letter.locked ? '我的信 · 已上锁' : '我的信');
    const row = item(title, time(letter.createdAt), letter.content);
    if (letter.from === 'user' || unread) {
      const button = node('button', unread ? '标记已读' : (letter.locked ? '开锁' : '上锁'), 'quiet-button record-action');
      button.type = 'button';
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          const change = unread ? { read: true, ids: [letter.id] } : { id: letter.id, locked: !letter.locked };
          await api('api/cabin/note', 'PATCH', change);
          if (authenticated && activeView === 'cabin') await refreshView();
        } catch (error) {
          if (authenticated && activeView === 'cabin') showRequestError(byId('view-status'), error, '信件更新失败，请重试。');
        } finally {
          button.disabled = false;
        }
      });
      row.append(button);
    }
    return row;
  }), '信箱里还没有信。');

  const totals = cabin.totals ?? {};
  byId('ledger-totals').textContent = '收入 ' + amounts.format(totals.income ?? 0) + ' · 支出 ' + amounts.format(totals.expense ?? 0);
  renderList('ledger', list(cabin.ledger).slice(0, 40).map((entry) => item(entry.item,
    [entry.date, (entry.type === 'income' ? '收入 ' : '支出 ') + amounts.format(entry.amount)].filter(Boolean).join(' · '),
  )), '账本里还没有记录。');
}

function renderDeliveries(data) {
  renderList('deliveries', list(data.items).map((entry) => item(deliveryReasons[entry.reason] ?? '投递',
    [deliveryStates[entry.status] ?? entry.status, time(entry.deliveredAt || entry.deliverAfter)].filter(Boolean).join(' · '))), '目前没有投递记录。');
}

async function refreshView(initialSnapshot) {
  const ticket = ++viewTicket;
  const view = activeView;
  const indicator = byId('view-status');
  const refresh = byId('refresh');
  refresh.disabled = true;
  showStatus(indicator, '正在更新…');
  if (view === 'cabin') {
    void wishShelf.reload();
    if (byId('reading-notes-card').open) void readingNotes.reload();
  }
  try {
    if (view === 'memory') {
      await loadMemories(ticket);
      if (ticket === viewTicket) showStatus(indicator, '');
    } else {
      const endpoints = { now: 'snapshot', cabin: 'cabin', delivery: 'bridge/deliveries?limit=30' };
      const data = initialSnapshot ?? await api('api/' + endpoints[view]);
      if (ticket !== viewTicket) return;
      if (view === 'now') renderCurrent(data);
      else if (view === 'cabin') renderCabin(data);
      else renderDeliveries(data);
      showStatus(indicator, data.generatedAt ? '更新于 ' + time(data.generatedAt) : '已更新');
    }
  } catch (error) {
    if (ticket !== viewTicket) return;
    const message = error.status === 503 && view === 'delivery' ? '连接桥当前不可用。' : '读取失败，请刷新重试。';
    showRequestError(indicator, error, message);
  } finally {
    if (ticket === viewTicket) refresh.disabled = false;
  }
}

function selectView(view, focus = false, initialSnapshot) {
  activeView = view;
  for (const tab of tabs) {
    const selected = tab.dataset.view === view;
    tab.setAttribute('aria-pressed', String(selected));
    byId('view-' + tab.dataset.view).hidden = !selected;
  }
  if (focus) byId(view + '-title').focus({ preventScroll: true });
  void refreshView(initialSnapshot);
}

function showDashboard(snapshot, focus = false) {
  authenticated = true;
  byId('sign-in').hidden = true;
  byId('dashboard').hidden = false;
  byId('navigation').hidden = false;
  byId('logout').hidden = false;
  selectView('now', focus, snapshot);
}

function eventId(form, fields) {
  const signature = JSON.stringify(fields);
  const existing = pendingEvents.get(form);
  if (existing?.signature === signature) return existing.id;
  const id = 'lan-web-' + crypto.randomUUID();
  pendingEvents.set(form, { signature, id });
  return id;
}

function bindForm(id, endpoint, getFields, successMessage) {
  const form = byId(id);
  const status = form.querySelector('.status');
  const submit = form.querySelector('button[type="submit"]');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const view = activeView;
    const fields = getFields(new FormData(form));
    if (typeof fields === 'string') {
      showStatus(status, fields, true);
      return;
    }
    submit.disabled = true;
    showStatus(status, '正在提交…');
    try {
      const result = await api(endpoint, 'POST', { event_id: eventId(form, fields), ...fields });
      if (!authenticated) return;
      pendingEvents.delete(form);
      form.reset();
      showStatus(status, successMessage + (result.bridge?.queued ? '，已加入投递队列。' : '。'));
      if (activeView === view) await refreshView();
    } catch (error) {
      if (authenticated) showRequestError(status, error, '提交失败，请检查服务状态后重试。');
    } finally {
      submit.disabled = false;
    }
  });
}

async function logIn(path, body) {
  const controls = [byId('owner-login'), ...byId('login-form').elements];
  for (const control of controls) control.disabled = true;
  showStatus(byId('login-status'), '正在登录…');
  try {
    await api(path, 'POST', body);
    showDashboard(await api('api/snapshot'), true);
  } catch (error) {
    const usingPassword = path === 'session';
    let message = '暂时无法访问看板，请重试。';
    if (error.status === 429) message = '尝试次数过多，请稍后再试。';
    else if (error.status === 401 && usingPassword) message = '口令未通过验证。';
    else if (!usingPassword) message = '私网身份未能登录。可以使用看板口令。';
    showSignIn(message, true);
    if (!usingPassword) byId('password-login').open = true;
    byId('access-token').focus();
  } finally {
    for (const control of controls) control.disabled = false;
  }
}

byId('owner-login').addEventListener('click', () => void logIn('/platform/session', {}));
byId('login-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const input = byId('access-token');
  const accessToken = input.value;
  input.value = '';
  void logIn('session', { accessToken });
});

byId('logout').addEventListener('click', async () => {
  const logout = byId('logout');
  logout.disabled = true;
  try {
    await api('logout', 'POST');
    showSignIn();
    byId('owner-login').focus();
  } catch (error) {
    showRequestError(byId('view-status'), error, '退出失败，请重试。');
  } finally {
    logout.disabled = false;
  }
});

for (const tab of tabs) tab.addEventListener('click', () => selectView(tab.dataset.view, true));
byId('refresh').addEventListener('click', () => void refreshView());
byId('reading-notes-card').addEventListener('toggle', (event) => {
  if (authenticated && activeView === 'cabin' && event.currentTarget.open) void readingNotes.reload();
});
byId('memory-search').addEventListener('input', renderMemories);
byId('memory-domain').addEventListener('change', renderMemories);
byId('memory-dialog').addEventListener('close', () => {
  previewTicket += 1;
  byId('memory-preview-title').textContent = '原文预览';
  byId('memory-preview').textContent = '';
});
byId('interaction-form').elements.interaction_type.replaceChildren(...Object.entries(interactionTypes)
  .map(([value, name]) => new Option(name, value)));

bindForm('interaction-form', 'api/interactions', (data) => ({ interaction_type: data.get('interaction_type') }), '已记录');
bindForm('letter-form', 'api/cabin/note', (data) => {
  const content = data.get('content').trim();
  return content ? { content, locked: data.has('locked') } : '请填写信件正文。';
}, '已存入信箱');
bindForm('ledger-form', 'api/cabin/ledger', (data) => {
  const itemName = data.get('item').trim();
  return itemName ? { item: itemName, type: data.get('type'), amount: Number(data.get('amount')), date: data.get('date') } : '请填写事项。';
}, '已记入账本');
bindForm('delivery-form', 'api/bridge/deliveries', (data) => {
  const message = data.get('message').trim();
  if (!message) return '请填写便签。';
  const when = data.get('deliver_after');
  if (!when) return { message };
  const timestamp = Date.parse(when);
  return timestamp > Date.now() ? { message, deliver_after: new Date(timestamp).toISOString() } : '请选择将来的投递时间。';
}, '已加入队列');

try {
  showDashboard(await api('api/snapshot'));
} catch (error) {
  showSignIn(error.status === 401 ? '' : '暂时无法访问看板。', error.status !== 401);
}
