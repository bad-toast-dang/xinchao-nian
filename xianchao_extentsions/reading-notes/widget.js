const endpoint = 'api/cabin/reading-notes';
const pageSize = 30;
const noteFields = ['title', 'chapter', 'pages', 'excerpt'];
const reviewTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function location(note) {
  const pages = note.pages && (/^第|页$/.test(note.pages) ? note.pages : '第 ' + note.pages + ' 页');
  return [note.chapter, pages].filter(Boolean).join(' · ');
}

function quoteTitle(title) {
  return title.startsWith('《') && title.endsWith('》') ? title : '《' + title + '》';
}

export function createReadingNotes(root, { request, onSessionExpired }) {
  root.innerHTML = `
    <div class="reading-notes-browser" data-browser>
      <div class="reading-notes-toolbar">
        <label>查找笔记<input type="search" maxlength="120" autocomplete="off" placeholder="书名、摘录或书评" data-search></label>
        <button type="button" aria-controls="reading-notes-editor" data-add disabled>写笔记</button>
      </div>
      <div class="reading-notes-spread">
        <section class="reading-notes-index" aria-label="笔记列表" data-index-section hidden>
          <ul data-index></ul>
          <button type="button" class="quiet-button" data-more hidden>查看更多</button>
        </section>
        <article class="reading-notes-page" aria-labelledby="reading-note-title" data-page hidden>
          <header class="reading-notes-heading">
            <div>
              <h3 id="reading-note-title" data-title></h3>
              <p class="record-meta" data-location hidden></p>
            </div>
            <p class="record-meta" data-byline></p>
          </header>
          <figure class="reading-notes-excerpt">
            <figcaption>原文</figcaption>
            <blockquote data-excerpt></blockquote>
          </figure>
          <details class="reading-notes-discussion" data-discussion>
            <summary class="reading-notes-review-summary">
              <h4>书评 <span class="record-meta" data-review-count></span></h4>
            </summary>
            <div class="reading-notes-review-toolbar">
              <button type="button" class="quiet-button" aria-controls="reading-review-editor" data-review>写书评</button>
            </div>
            <ol class="reading-notes-reviews" data-reviews></ol>
            <form id="reading-review-editor" class="reading-notes-form" data-review-form hidden>
              <fieldset data-review-fields>
                <label><span data-review-label></span><textarea name="text" rows="3" maxlength="1200" required></textarea></label>
                <div class="reading-notes-actions">
                  <button type="button" class="quiet-button" data-review-cancel>取消</button>
                  <button type="submit" data-review-submit>发出书评</button>
                </div>
              </fieldset>
            </form>
          </details>
          <div class="reading-notes-actions" data-note-actions>
            <button type="button" class="quiet-button" aria-controls="reading-notes-editor" data-edit>编辑</button>
            <button type="button" class="quiet-button reading-notes-subtle" data-delete>删除</button>
          </div>
          <div class="reading-notes-actions reading-notes-delete" data-delete-row hidden>
            <p>删除这条笔记及其书评？</p>
            <button type="button" class="quiet-button" data-keep>保留</button>
            <button type="button" class="quiet-button reading-notes-danger" data-confirm>确认删除</button>
          </div>
        </article>
        <p class="muted reading-notes-empty" data-empty hidden></p>
      </div>
    </div>
    <form id="reading-notes-editor" class="reading-notes-form" aria-labelledby="reading-notes-editor-title" data-note-form hidden>
      <fieldset data-note-fields>
        <legend id="reading-notes-editor-title" data-editor-title></legend>
        <label>书名<input name="title" maxlength="120" required></label>
        <div class="reading-notes-fields">
          <label><span>章节 <small class="muted">选填</small></span><input name="chapter" maxlength="80" placeholder="例如 第三章"></label>
          <label><span>页数 <small class="muted">选填</small></span><input name="pages" maxlength="40" placeholder="例如 42–43"></label>
        </div>
        <label>原文<textarea name="excerpt" rows="5" maxlength="3000" required></textarea></label>
        <label data-initial-review><span><span data-initial-name></span> <small class="muted">选填</small></span>
          <textarea name="reviewText" rows="3" maxlength="1200" placeholder="写一条书评"></textarea>
        </label>
        <div class="reading-notes-actions">
          <button type="button" class="quiet-button" data-editor-cancel>取消</button>
          <button type="submit">保存笔记</button>
        </div>
      </fieldset>
    </form>
    <p class="status reading-notes-status" role="status" data-status></p>`;

  const find = (key) => root.querySelector('[data-' + key + ']');
  const noteForm = find('note-form');
  const reviewForm = find('review-form');
  const search = find('search');
  const index = find('index');
  const discussion = find('discussion');
  const reviewList = find('reviews');
  const reviewText = reviewForm.elements.namedItem('text');
  const pendingEvents = new WeakMap();
  let people = { user: '用户', char: '伙伴' };
  let notes = [];
  let total = 0;
  let nextOffset = 0;
  let activeId = null;
  let activeNote = null;
  let editingId = null;
  let replyTo = null;
  let initialized = false;
  let busy = false;
  let session = 0;
  let indexVersion = 0;
  let noteVersion = 0;
  let searchTimer;

  function announce(message, error = false) {
    const status = find('status');
    status.textContent = message;
    status.dataset.error = String(error);
  }

  function report(error, fallback) {
    if (error.status === 401) onSessionExpired();
    else announce(fallback, true);
  }

  function closeDelete() {
    find('delete-row').hidden = true;
    find('note-actions').hidden = false;
  }

  function closeReview() {
    reviewForm.hidden = true;
    reviewForm.reset();
    reviewText.setCustomValidity('');
    replyTo = null;
    pendingEvents.delete(reviewForm);
  }

  function resetDiscussion() {
    discussion.open = false;
    closeReview();
  }

  function setBusy(value) {
    busy = value;
    find('add').disabled = value || !initialized;
    find('note-fields').disabled = value;
    find('review-fields').disabled = value;
    search.disabled = value;
  }

  function renderIndex() {
    const choices = notes.map((note) => {
      const li = element('li');
      const button = element('button');
      button.type = 'button';
      button.dataset.noteId = note.id;
      if (note.id === activeId) button.setAttribute('aria-current', 'true');
      button.append(element('span', note.title));
      const marker = location(note);
      if (marker) button.append(element('span', marker, 'record-meta'));
      li.append(button);
      return li;
    });
    index.replaceChildren(...choices);
    find('index-section').hidden = !choices.length;
    find('more').hidden = total <= nextOffset;
    find('empty').hidden = !initialized || Boolean(choices.length);
    find('empty').textContent = search.value.trim() ? '没有找到笔记。' : '还没有读书笔记。';
  }

  function renderDetail() {
    find('page').hidden = !activeNote;
    if (!activeNote) {
      reviewList.replaceChildren();
      find('review-count').textContent = '';
      find('excerpt').textContent = '';
      find('title').textContent = '';
      find('location').textContent = '';
      find('byline').textContent = '';
      return;
    }
    find('title').textContent = quoteTitle(activeNote.title);
    find('location').textContent = location(activeNote);
    find('location').hidden = !find('location').textContent;
    find('byline').textContent = activeNote.createdBy === 'char' ? people.char + '代记' : people.user + '记录';
    find('excerpt').textContent = activeNote.excerpt;
    const reviews = activeNote.reviews;
    find('review-count').textContent = reviews.length + ' 条';
    const byId = new Map(reviews.map((review) => [review.id, review]));
    reviewList.replaceChildren(...reviews.map((review) => {
      const item = element('li', '', 'reading-notes-review');
      const header = element('div', '', 'reading-notes-review-meta');
      const name = element('strong', people[review.author]);
      name.dataset.author = review.author;
      header.append(name);
      const original = byId.get(review.replyTo);
      if (original) header.append(element('span', '回复 ' + people[original.author], 'record-meta'));
      const date = Date.parse(review.createdAt);
      if (Number.isFinite(date)) {
        const timestamp = element('time', reviewTime.format(date), 'record-meta');
        timestamp.dateTime = review.createdAt;
        header.append(timestamp);
      }
      const reply = element('button', '追评', 'quiet-button reading-notes-subtle');
      reply.type = 'button';
      reply.dataset.replyId = review.id;
      reply.setAttribute('aria-controls', 'reading-review-editor');
      reply.setAttribute('aria-label', '追评 ' + people[review.author] + '的这条书评');
      item.append(header, element('p', review.text, 'record-text'), reply);
      return item;
    }));
  }

  async function loadDetail(id, successMessage = '') {
    const ticket = ++noteVersion;
    if (id !== activeId) {
      activeId = id;
      activeNote = null;
      closeDelete();
      resetDiscussion();
      renderDetail();
    }
    renderIndex();
    if (!id) return;
    try {
      const result = await request(endpoint + '?id=' + encodeURIComponent(id));
      if (ticket !== noteVersion) return;
      people = result.people;
      activeNote = result.note;
      renderDetail();
      if (successMessage) announce(successMessage);
    } catch (error) {
      if (ticket !== noteVersion) return;
      report(error, error.status === 404 ? '这条笔记已被删除，请刷新列表。' : '读取笔记失败，请刷新重试。');
    }
  }

  async function loadIndex(append = false) {
    const ticket = ++indexVersion;
    const query = search.value.trim();
    const params = new URLSearchParams({ limit: String(pageSize) });
    if (query) params.set('q', query);
    if (append) params.set('offset', String(nextOffset));
    if (!initialized) announce('正在打开读书笔记…');
    try {
      const result = await request(endpoint + '?' + params);
      if (ticket !== indexVersion) return;
      const known = new Set(notes.map((note) => note.id));
      notes = append ? [...notes, ...result.notes.filter((note) => !known.has(note.id))] : result.notes;
      total = result.total;
      nextOffset = result.offset + result.notes.length;
      people = result.people;
      initialized = true;
      setBusy(busy);
      if (!append) {
        announce('');
        const selection = notes.some((note) => note.id === activeId) ? activeId : notes[0]?.id ?? null;
        await loadDetail(selection);
      } else {
        renderIndex();
      }
    } catch (error) {
      if (ticket !== indexVersion) return;
      report(error, '加载读书笔记失败，请刷新重试。');
    }
  }

  function openEditor(note) {
    if (busy) return;
    editingId = note?.id ?? null;
    find('editor-title').textContent = note ? '编辑笔记' : '写笔记';
    find('initial-review').hidden = Boolean(note);
    find('initial-name').textContent = people.user;
    noteForm.reset();
    for (const field of noteFields) {
      const input = noteForm.elements.namedItem(field);
      input.value = note?.[field] ?? '';
      input.setCustomValidity('');
    }
    pendingEvents.delete(noteForm);
    find('browser').hidden = true;
    noteForm.hidden = false;
    announce('');
    noteForm.elements.namedItem('title').focus();
  }

  function closeEditor() {
    noteForm.reset();
    noteForm.hidden = true;
    pendingEvents.delete(noteForm);
    editingId = null;
    find('browser').hidden = false;
  }

  function openReview(review) {
    if (busy || !activeNote) return;
    const nextReply = review?.id ?? null;
    if (reviewForm.hidden || replyTo !== nextReply) closeReview();
    replyTo = nextReply;
    find('review-label').textContent = review ? '追评 ' + people[review.author] : people.user;
    find('review-submit').textContent = review ? '发出追评' : '发出书评';
    reviewForm.hidden = false;
    announce('');
    reviewText.focus();
  }

  function fieldText(form, field) {
    const input = form.elements.namedItem(field);
    const value = input.value.trim();
    if (!value && input.required) {
      input.setCustomValidity('请填写这里。');
      input.reportValidity();
    }
    return value;
  }

  function eventId(form, payload) {
    const signature = JSON.stringify(payload);
    const previous = pendingEvents.get(form);
    if (previous?.signature === signature) return previous.id;
    const id = 'reading-' + crypto.randomUUID();
    pendingEvents.set(form, { id, signature });
    return id;
  }

  function updateNote(note, added = false) {
    const { excerpt, reviews, ...record } = note;
    const summary = { ...record, reviewCount: reviews.length };
    notes = [summary, ...notes.filter((entry) => entry.id !== note.id)];
    if (added) {
      total += 1;
      nextOffset += 1;
    }
    activeId = note.id;
    activeNote = note;
    renderIndex();
    renderDetail();
  }

  async function mutate(method, payload, success, fallback) {
    if (busy) return;
    const ticket = session;
    clearTimeout(searchTimer);
    indexVersion += 1;
    noteVersion += 1;
    setBusy(true);
    announce('正在保存…');
    try {
      const result = await request(endpoint, method, payload);
      if (ticket === session) success(result);
    } catch (error) {
      if (ticket === session) report(error, fallback);
    } finally {
      if (ticket === session) setBusy(false);
    }
  }

  index.addEventListener('click', (event) => {
    const item = event.target.closest('[data-note-id]');
    if (busy || !item) return;
    void loadDetail(item.dataset.noteId);
    Array.from(index.querySelectorAll('button')).find((button) => button.dataset.noteId === item.dataset.noteId)?.focus();
  });
  search.addEventListener('input', () => {
    if (busy) return;
    indexVersion += 1;
    noteVersion += 1;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void loadIndex(), 180);
  });
  find('more').addEventListener('click', () => {
    if (!busy) void loadIndex(true);
  });
  find('add').addEventListener('click', () => openEditor());
  find('edit').addEventListener('click', () => openEditor(activeNote));
  find('editor-cancel').addEventListener('click', () => {
    if (busy) return;
    const target = editingId && activeNote ? 'edit' : 'add';
    closeEditor();
    find(target).focus();
  });
  noteForm.addEventListener('input', (event) => event.target.setCustomValidity(''));
  noteForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy) return;
    const values = Object.fromEntries(noteFields.map((field) => [field, fieldText(noteForm, field)]));
    if (!values.title || !values.excerpt) return;
    const id = editingId;
    const review = fieldText(noteForm, 'reviewText');
    if (!id && review) values.reviewText = review;
    const payload = id ? { id, ...values } : { ...values, event_id: eventId(noteForm, values) };
    void mutate(id ? 'PATCH' : 'POST', payload, ({ note }) => {
      const filtering = Boolean(search.value.trim());
      closeEditor();
      search.value = '';
      if (activeId !== note.id) resetDiscussion();
      updateNote(note, !id && !notes.some((entry) => entry.id === note.id));
      closeDelete();
      announce(review && !id ? '笔记和书评已保存。' : '笔记已保存。');
      find('edit').focus();
      if (filtering) void loadIndex();
    }, '保存笔记失败，内容已保留，请重试。');
  });
  find('review').addEventListener('click', () => openReview());
  reviewList.addEventListener('click', (event) => {
    const button = event.target.closest('[data-reply-id]');
    if (button && activeNote) openReview(activeNote.reviews.find(({ id }) => id === button.dataset.replyId));
  });
  find('review-cancel').addEventListener('click', () => {
    if (busy) return;
    const target = Array.from(reviewList.querySelectorAll('button')).find((button) => button.dataset.replyId === replyTo);
    closeReview();
    (target ?? find('review')).focus();
  });
  reviewForm.addEventListener('input', () => reviewText.setCustomValidity(''));
  reviewForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy || !activeNote) return;
    const text = fieldText(reviewForm, 'text');
    if (!text) return;
    const values = { id: activeNote.id, action: 'review', text };
    if (replyTo) values.replyTo = replyTo;
    void mutate('POST', { ...values, event_id: eventId(reviewForm, values) }, ({ note, review }) => {
      closeReview();
      updateNote(note);
      closeDelete();
      announce(values.replyTo ? '追评已发出。' : '书评已发出。');
      const posted = Array.from(reviewList.querySelectorAll('button')).find((button) => button.dataset.replyId === review.id);
      (posted ?? find('review')).focus();
    }, '发出书评失败，内容已保留，请重试。');
  });
  find('delete').addEventListener('click', () => {
    if (busy) return;
    find('note-actions').hidden = true;
    find('delete-row').hidden = false;
    find('keep').focus();
  });
  find('keep').addEventListener('click', () => {
    if (busy) return;
    closeDelete();
    find('delete').focus();
  });
  find('confirm').addEventListener('click', () => {
    if (busy || !activeNote) return;
    const id = activeNote.id;
    void mutate('DELETE', { id }, () => {
      notes = notes.filter((note) => note.id !== id);
      total -= 1;
      nextOffset -= 1;
      closeDelete();
      announce('笔记已删除。');
      void loadDetail(notes[0]?.id ?? null, '笔记已删除。');
      if (!notes.length && total > 0) void loadIndex();
      (index.querySelector('button') ?? search).focus();
    }, '删除笔记失败，请刷新后重试。');
  });

  return {
    reload() {
      if (busy) return;
      if (!reviewForm.hidden && activeId) return loadDetail(activeId);
      return loadIndex();
    },
    clear() {
      clearTimeout(searchTimer);
      session += 1;
      indexVersion += 1;
      noteVersion += 1;
      notes = [];
      total = 0;
      nextOffset = 0;
      activeId = null;
      activeNote = null;
      initialized = false;
      search.value = '';
      setBusy(false);
      resetDiscussion();
      closeEditor();
      closeDelete();
      renderIndex();
      renderDetail();
      announce('');
    },
  };
}
