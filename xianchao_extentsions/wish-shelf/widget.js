const endpoint = 'api/cabin/wishes';
const priorityLabels = { low: '随时', high: '优先' };
const tagPageSize = 12;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function tagKey(tag) {
  return tag.normalize('NFC').toLowerCase();
}

export function createWishShelf(root, { request, formatTime, onSessionExpired }) {
  root.innerHTML = `
    <header class="wish-shelf-header">
      <p class="wish-shelf-people muted"></p>
      <button type="button" class="wish-shelf-add" aria-controls="wish-shelf-editor" disabled>放一个心愿</button>
    </header>
    <form id="wish-shelf-editor" class="wish-shelf-editor" aria-labelledby="wish-shelf-editor-title" hidden>
      <fieldset>
        <legend id="wish-shelf-editor-title"></legend>
        <label>心愿<input name="title" maxlength="120" required></label>
        <label>想补充的话<textarea name="description" rows="3" maxlength="2000"></textarea></label>
        <div class="wish-shelf-fields">
          <label>分类<select name="category"></select></label>
          <label>优先级<select name="priority"><option value="normal">普通</option><option value="high">优先</option><option value="low">随时</option></select></label>
        </div>
        <div class="wish-shelf-tag-entry">
          <label>标签<input name="tag" maxlength="24" autocomplete="off"></label>
          <button type="button" class="quiet-button wish-shelf-tag-add">添加标签</button>
        </div>
        <ul class="wish-shelf-editor-tags" aria-label="当前的标签"></ul>
        <details class="wish-shelf-tag-history" hidden>
          <summary>用过的标签</summary>
          <label>查找历史标签<input type="search" autocomplete="off"></label>
          <ul class="wish-shelf-history-tags" aria-label="可添加的历史标签"></ul>
          <p class="muted wish-shelf-history-empty" role="status" hidden>没有可添加的历史标签。</p>
          <button type="button" class="quiet-button wish-shelf-history-more" hidden>查看更多标签</button>
        </details>
        <div class="wish-shelf-actions">
          <button type="submit">保存心愿</button>
          <button type="button" class="quiet-button wish-shelf-cancel">取消</button>
        </div>
      </fieldset>
    </form>
    <p class="status wish-shelf-status" role="status"></p>
    <div class="wish-shelf-content" hidden>
      <div class="wish-shelf-fields wish-shelf-filters">
        <label>找心愿<input class="wish-shelf-query" type="search" placeholder="搜索心愿或标签" autocomplete="off"></label>
        <label>按分类查看<select class="wish-shelf-category"></select></label>
      </div>
      <section aria-labelledby="wish-shelf-pending-title">
        <h3 id="wish-shelf-pending-title">等着一起做</h3>
        <ul class="wish-shelf-pending"></ul>
      </section>
      <section aria-labelledby="wish-shelf-checked-title">
        <h3 id="wish-shelf-checked-title">已盖章</h3>
        <ul class="wish-shelf-checked"></ul>
      </section>
    </div>`;

  const add = root.querySelector('.wish-shelf-add');
  const people = root.querySelector('.wish-shelf-people');
  const editor = root.querySelector('form');
  const editorTitle = editor.querySelector('legend');
  const editorFields = editor.querySelector('fieldset');
  const fields = editor.elements;
  const cancel = editor.querySelector('.wish-shelf-cancel');
  const tagAdd = editor.querySelector('.wish-shelf-tag-add');
  const tagsList = editor.querySelector('.wish-shelf-editor-tags');
  const tagHistory = editor.querySelector('.wish-shelf-tag-history');
  const historySearch = tagHistory.querySelector('input');
  const historyTags = tagHistory.querySelector('ul');
  const historyEmpty = tagHistory.querySelector('.wish-shelf-history-empty');
  const historyMore = tagHistory.querySelector('.wish-shelf-history-more');
  const status = root.querySelector('.wish-shelf-status');
  const content = root.querySelector('.wish-shelf-content');
  const query = root.querySelector('.wish-shelf-query');
  const category = root.querySelector('.wish-shelf-category');
  const pendingList = root.querySelector('.wish-shelf-pending');
  const checkedList = root.querySelector('.wish-shelf-checked');
  let snapshot = null;
  let editingWish = null;
  let editorTags = [];
  let historyLimit = tagPageSize;
  let pendingEvent = null;
  let loadingVersion = 0;
  let sessionVersion = 0;
  let busy = false;

  function announce(message, error = false) {
    status.textContent = message;
    status.dataset.error = String(error);
  }

  function report(error, message) {
    if (error.status === 401) onSessionExpired();
    else announce(message, true);
  }

  function updateControls() {
    add.disabled = !snapshot || busy;
    editorFields.disabled = busy;
    for (const button of root.querySelectorAll('[data-wish-action]')) button.disabled = busy;
  }

  function setCategories(select, prompt) {
    const value = select.value;
    select.replaceChildren(new Option(prompt, ''), ...snapshot.categories.map(({ id, label }) => new Option(label, id)));
    if (value === editingWish?.category && !snapshot.categories.some(({ id }) => id === value) && select === fields.category) {
      select.add(new Option('原分类', value));
    }
    if ([...select.options].some((option) => option.value === value)) select.value = value;
  }

  function closeEditor() {
    editor.reset();
    editor.hidden = true;
    editingWish = null;
    editorTags = [];
    tagsList.replaceChildren();
    tagHistory.open = false;
    tagHistory.hidden = true;
    historyTags.replaceChildren();
    historyLimit = tagPageSize;
    pendingEvent = null;
  }

  function openEditor(wish) {
    closeEditor();
    setCategories(fields.category, '不分类');
    if (wish) {
      editingWish = wish;
      fields.title.value = wish.title;
      fields.description.value = wish.description ?? '';
      if (wish.category && !snapshot.categories.some(({ id }) => id === wish.category)) {
        fields.category.add(new Option('原分类', wish.category));
      }
      fields.category.value = wish.category ?? '';
      fields.priority.value = wish.priority;
      editorTags = [...wish.tags];
      renderEditorTags();
    }
    editorTitle.textContent = wish ? '编辑心愿' : '放一个心愿';
    editor.hidden = false;
    renderTagHistory();
    announce('');
    fields.title.focus();
  }

  function renderEditorTags() {
    tagsList.replaceChildren(...editorTags.map((tag, index) => {
      const item = element('li');
      const remove = element('button', tag + ' ×', 'quiet-button');
      remove.type = 'button';
      remove.setAttribute('aria-label', '移除标签「' + tag + '」');
      remove.addEventListener('click', () => {
        editorTags.splice(index, 1);
        renderEditorTags();
        renderTagHistory();
        fields.tag.focus();
      });
      item.append(remove);
      return item;
    }));
  }

  function renderTagHistory() {
    const savedTags = snapshot.tagHistory ?? [];
    const search = tagKey(historySearch.value.trim());
    const selected = new Set(editorTags.map(tagKey));
    const available = savedTags.filter((tag) => {
      const key = tagKey(tag);
      return !selected.has(key) && key.includes(search);
    });
    tagHistory.hidden = savedTags.length === 0;
    historyEmpty.hidden = available.length > 0;
    historyMore.hidden = available.length <= historyLimit;
    historyTags.replaceChildren(...available.slice(0, historyLimit).map((tag, index) => {
      const item = element('li');
      const button = element('button', tag + ' ＋', 'quiet-button');
      button.type = 'button';
      button.setAttribute('aria-label', '添加标签「' + tag + '」');
      button.addEventListener('click', () => {
        if (!addTag(tag)) return;
        const choices = historyTags.querySelectorAll('button');
        (choices[Math.min(index, choices.length - 1)] ?? historySearch).focus({ preventScroll: true });
      });
      item.append(button);
      return item;
    }));
  }

  function addTag(tag) {
    if (!tag) return true;
    const key = tagKey(tag);
    const duplicate = editorTags.some((entry) => tagKey(entry) === key);
    if (!duplicate && editorTags.length >= 8) {
      announce('最多可添加 8 个标签。', true);
      return false;
    }
    if (!duplicate) {
      editorTags.push(tag);
      renderEditorTags();
      renderTagHistory();
    }
    announce('');
    return true;
  }

  function addDraftTag() {
    if (!addTag(fields.tag.value.trim())) {
      fields.tag.focus();
      return false;
    }
    fields.tag.value = '';
    return true;
  }

  function action(wish, key, label, run) {
    const button = element('button', label, key === 'check' ? 'wish-shelf-stamp-button' : 'quiet-button');
    button.type = 'button';
    button.dataset.wishAction = key;
    button.dataset.wishId = wish.id;
    button.setAttribute('aria-label', label + '「' + wish.title + '」');
    button.addEventListener('click', run);
    return button;
  }

  function makeCard(wish, categoryLabel, previous, next) {
    const row = element('li', '', 'wish-shelf-card');
    row.append(element('h4', wish.title));
    const labels = [categoryLabel, priorityLabels[wish.priority], wish.pinned && '置顶',
      wish.charFavorite && snapshot.people.char + '特别偏爱'].filter(Boolean);
    if (labels.length) {
      const badges = element('div', '', 'wish-shelf-badges');
      badges.append(...labels.map((label) => element('span', label)));
      row.append(badges);
    }
    if (wish.description) row.append(element('p', wish.description, 'record-text'));
    const tags = wish.tags.map((tag) => '#' + tag).join('　');
    if (tags) row.append(element('p', tags, 'wish-shelf-tags'));
    const authorship = [snapshot.people[wish.createdBy] + '放上', formatTime(wish.createdAt)].filter(Boolean).join(' · ');
    row.append(element('p', authorship, 'record-meta'));

    const actions = element('div', '', 'wish-shelf-actions');
    if (wish.completedAt) {
      const stamp = element('p', '', 'wish-shelf-stamp');
      stamp.append(element('strong', '已盖章'), element('span', [snapshot.people[wish.completedBy],
        formatTime(wish.completedAt)].filter(Boolean).join(' · ')));
      row.append(stamp);
    } else {
      actions.append(action(wish, 'check', '盖章', () => void change('PATCH', { id: wish.id, action: 'check' }, '给这个心愿盖了章。')));
      actions.append(action(wish, 'pin', wish.pinned ? '取消置顶' : '置顶', () => void change('PATCH', {
        id: wish.id, action: 'edit', pinned: !wish.pinned,
      }, wish.pinned ? '已取消置顶。' : '已置顶。')));
      for (const [neighbor, key, position, label] of [[previous, 'up', 'before', '上移'], [next, 'down', 'after', '下移']]) {
        if (neighbor?.pinned !== wish.pinned) continue;
        actions.append(action(wish, key, label, () => void change('PATCH', {
          id: wish.id, action: 'move', relativeTo: neighbor.id, position,
        }, '已调整顺序。')));
      }
    }
    actions.append(action(wish, 'edit', '编辑', () => openEditor(wish)));
    actions.append(action(wish, 'delete', '删除', () => {
      if (window.confirm('删除心愿「' + wish.title + '」？')) {
        void change('DELETE', { id: wish.id }, '已取下这个心愿。', () => {
          if (editingWish?.id === wish.id) closeEditor();
        });
      }
    }));
    row.append(actions);
    return row;
  }

  function render() {
    const search = query.value.trim().toLocaleLowerCase();
    const filter = category.value;
    const filtered = Boolean(search || filter);
    const categories = new Map(snapshot.categories.map(({ id, label }) => [id, label]));
    function matches(wish) {
      return (!filter || filter === wish.category) && (!search || [wish.title, wish.description,
        categories.get(wish.category), ...wish.tags].some((value) => value?.toLocaleLowerCase().includes(search)));
    }
    const pending = snapshot.wishes.filter((wish) => !wish.completedAt && matches(wish));
    const openCards = pending.map((wish, index) => makeCard(wish, categories.get(wish.category), pending[index - 1], pending[index + 1]));
    const checkedCards = snapshot.wishes.filter((wish) => wish.completedAt && matches(wish))
      .map((wish) => makeCard(wish, categories.get(wish.category)));
    pendingList.replaceChildren(...(openCards.length ? openCards : [element('li', filtered ? '没有符合条件的心愿。' : '置物架还空着。', 'muted')]));
    checkedList.replaceChildren(...(checkedCards.length ? checkedCards : [element('li', filtered ? '没有符合条件的盖章记录。' : '这里会留下你们盖过的章。', 'muted')]));
    updateControls();
  }

  async function reload(success = '') {
    if (busy && !success) return;
    const version = ++loadingVersion;
    if (!success) announce('正在读取心愿…');
    try {
      const result = await request(endpoint);
      if (version !== loadingVersion) return;
      snapshot = result;
      people.textContent = [snapshot.people.user, snapshot.people.char].join(' 与 ');
      setCategories(category, '全部分类');
      setCategories(fields.category, '不分类');
      if (!editor.hidden) renderTagHistory();
      content.hidden = false;
      render();
      announce(success);
    } catch (error) {
      if (version !== loadingVersion) return;
      const fallback = error.status === 404 ? '心愿置物架暂不可用。' : '心愿读取失败，请刷新重试。';
      report(error, success + fallback);
    }
  }

  async function change(method, body, success, onSuccess) {
    if (busy) return;
    const session = sessionVersion;
    const trigger = document.activeElement;
    loadingVersion += 1;
    busy = true;
    updateControls();
    announce('正在保存心愿…');
    try {
      await request(endpoint, method, body);
      if (session !== sessionVersion) return;
      onSuccess?.();
      await reload(success);
    } catch (error) {
      if (session !== sessionVersion) return;
      report(error, error.status === 404 || error.status === 409
        ? '心愿已有变动，请刷新后重试。' : '心愿更新失败，请重试。');
    } finally {
      if (session === sessionVersion) {
        busy = false;
        updateControls();
        if (root.contains(trigger) && !trigger.closest('[hidden]') && !root.closest('[hidden]')) {
          trigger.focus({ preventScroll: true });
        } else if ((document.activeElement === document.body || editor.contains(document.activeElement)) && !root.closest('[hidden]')) {
          const actions = [...root.querySelectorAll('[data-wish-action]')].filter((button) => button.dataset.wishId === body.id);
          (actions.find((button) => button.dataset.wishAction === trigger?.dataset.wishAction) ?? actions[0] ?? add)
            .focus({ preventScroll: true });
        }
      }
    }
  }

  add.addEventListener('click', () => openEditor());
  cancel.addEventListener('click', () => {
    const edit = [...root.querySelectorAll('[data-wish-action="edit"]')].find((button) => button.dataset.wishId === editingWish?.id);
    closeEditor();
    announce('');
    (edit ?? add).focus();
  });
  tagAdd.addEventListener('click', () => {
    addDraftTag();
    fields.tag.focus();
  });
  fields.tag.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    addDraftTag();
  });
  historySearch.addEventListener('input', () => {
    historyLimit = tagPageSize;
    renderTagHistory();
  });
  historySearch.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) event.preventDefault();
  });
  historyMore.addEventListener('click', () => {
    const previousLimit = historyLimit;
    historyLimit += tagPageSize;
    renderTagHistory();
    historyTags.querySelectorAll('button')[previousLimit]?.focus();
  });
  query.addEventListener('input', render);
  category.addEventListener('change', render);
  editor.addEventListener('submit', (event) => {
    event.preventDefault();
    const title = fields.title.value.trim();
    if (!title) {
      announce('请写下心愿。', true);
      fields.title.focus();
      return;
    }
    if (!addDraftTag()) return;
    const wish = { title, description: fields.description.value.trim(), category: fields.category.value || null,
      tags: editorTags, priority: fields.priority.value };
    if (editingWish) {
      const changed = Object.entries(wish).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(editingWish[key]));
      if (!changed.length) {
        cancel.click();
        return;
      }
      void change('PATCH', { id: editingWish.id, action: 'edit', ...Object.fromEntries(changed) }, '心愿已更新。', closeEditor);
    } else {
      const signature = JSON.stringify(wish);
      if (pendingEvent?.signature !== signature) pendingEvent = { signature, id: 'wish-web-' + crypto.randomUUID() };
      void change('POST', { event_id: pendingEvent.id, ...wish }, '心愿放上了置物架。', closeEditor);
    }
  });

  function clear() {
    loadingVersion += 1;
    sessionVersion += 1;
    snapshot = null;
    busy = false;
    closeEditor();
    people.replaceChildren();
    pendingList.replaceChildren();
    checkedList.replaceChildren();
    category.replaceChildren();
    fields.category.replaceChildren();
    query.value = '';
    content.hidden = true;
    updateControls();
    announce('');
  }

  return { reload, clear };
}
