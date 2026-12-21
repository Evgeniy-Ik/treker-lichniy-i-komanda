/* =========================================================================
   board.js — экран 2: доска (колонки + карточки + перетаскивание).

   Вёрстка колонок построена в коде:
     белая рамка и шапка (не растянутый тёмный фон) по визуалу,
     тело колонки — цветной «+ задача» внизу.
   ========================================================================= */

const BoardScreen = (() => {
  let boardId = null;
  let board = null;
  let columns = [];
  let rootEl = null;
  let filterMine = false;
  // true только на время перерисовки из обработчика фильтра:
  // при обычном входе на доску фильтр сбрасывается.
  let keepFilter = false;
  // id карточек, которые сейчас мигают (не больше двух).
  let flashIds = new Set();
  let pollTimer = null;
  let polling = false;

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function canPollNow() {
    if (!rootEl || !rootEl.isConnected) return false;
    if (!location.hash.startsWith(`#/b/${boardId}`)) return false;
    // Во время перетаскивания не обновляем DOM.
    if (document.querySelector('.drag-ghost') || rootEl.querySelector('.is-placeholder')) return false;
    // Во время ввода/открытого меню/модалки тоже не мешаем.
    if (document.querySelector('.modal-backdrop, .modal, .menu, .overlay')) return false;
    const ae = document.activeElement;
    if (ae && rootEl.contains(ae)) {
      const tag = (ae.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || ae.isContentEditable) return false;
    }
    return true;
  }

  async function pollBoard() {
    if (polling || !canPollNow()) return;
    polling = true;
    try {
      const data = await Api.get(`/api/boards/${boardId}`);
      if (!canPollNow()) return; // состояние могло измениться пока ждали ответ
      board = data.board;
      columns = data.columns;
      paint();
      // фильтр мог быть активен — просто перерисовали колонки с его учётом
      rootEl.querySelectorAll('[data-filter]').forEach((b) => b.classList.toggle('is-active', b.dataset.filter === (filterMine ? 'mine' : 'all')));
    } catch (err) {
      const msg = (err && err.message) ? err.message : '';
      if (err && (err.status === 404 || /не найдена/i.test(msg))) {
        stopPolling();
        UI.toast('Доска удалена');
        App.navigate('#/boards');
        return;
      }
      if (err && err.status === 403) {
        stopPolling();
        UI.toast('Нет доступа к доске');
        App.navigate('#/boards');
        return;
      }
      // Прочие ошибки при тихом опросе игнорируем.
    } finally {
      polling = false;
    }
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(pollBoard, 10000);
  }

  window.addEventListener('hashchange', () => {
    if (!location.hash.startsWith(`#/b/${boardId}`)) stopPolling();
  });

  function canEdit() { return board && (board.my_role === 'owner' || board.my_role === 'editor'); }
  function isOwner() { return board && board.my_role === 'owner'; }

  const colColor = (index) => dbColors()[index % dbColors().length];
  /* Палитра колонок — та же, что в db.COLUMN_COLORS (подложка в клиенте,
     чтобы не тянуть импорт в UI-код). */
  function dbColors() { return ['#D9ECDB', '#FDECC8', '#E3E3E0']; }

  /* --- Шапка ---------------------------------------------------------- */
  function shell() {
    return `
      <header class="topbar">
        <button type="button" class="iconbtn" data-back aria-label="Назад к списку досок">←</button>
        <h1 data-board-title></h1>
        <div class="spacer"></div>
        <div class="topbar-actions">
          <button type="button" class="iconbtn" data-board-menu
                  aria-label="Действия с доской" aria-haspopup="menu" aria-expanded="false">⋯</button>
          <button type="button" class="btn btn-ghost btn-sm" data-logout>Выйти</button>
        </div>
      </header>
      <div class="board-toolbar">
        <div class="board-filters" aria-label="Фильтр задач">
          <button type="button" class="filter-btn is-active" data-filter="all">Все задачи</button>
          <button type="button" class="filter-btn" data-filter="mine">Только мои</button>
        </div>
        <div class="board-toolbar-note">автообновление · 10 с</div>
      </div>
      <div class="board-scroll" id="board-scroll">
        <div class="board-columns" id="board-columns"></div>
      </div>`;
  }

  function cardHtml(card) {
    const dotClass = { high: 'is-high', medium: 'is-medium', low: 'is-low' }[card.priority] || 'is-low';
    const dotTitle = { high: 'Высокий приоритет', medium: 'Средний приоритет', low: 'Низкий приоритет' }[card.priority] || '';
    const status = card.due_status || 'none';
    const statusClass = dueStatusClass(status);
    const flashing = flashIds.has(card.id);
    const chip = card.due_at ? `до ${fmtDueAt(card.due_at)}` : '—';
    const statusText = dueStatusText(status, card.due_at);
    const editable = canEdit();
    const handle = editable ? `<span class="card-handle" data-drag-handle title="Тащить" aria-hidden="true">⠿</span>` : '';
    const assignee = card.assignee_name
      ? `<span class="assignee-badge" title="${esc(card.assignee_name)}">${esc(card.assignee_name.trim().charAt(0).toUpperCase())}</span>`
      : '';

    return `
      <article class="card${statusClass ? ` ${statusClass}` : ''}${flashing ? ' is-flashing' : ''}"
               data-card="${card.id}" tabindex="-1">
        <button type="button" class="card-open" data-open-card="${card.id}">
          <span class="card-title">${esc(card.title)}</span>
          <span class="card-meta">
            ${assignee}
            <span class="chip due-chip${statusClass ? ` ${statusClass}` : ''}">${esc(chip)}</span>
            <span class="dot ${dotClass}" title="${dotTitle}"><span class="sr-only">${dotTitle}</span></span>
          </span>
          ${statusText ? `<span class="due-status ${statusClass}">${esc(statusText)}</span>` : ''}
        </button>
        ${handle}
      </article>`;
  }

  function columnHtml(col, index) {
    const editable = canEdit();
    const title = editable
      ? `<button type="button" class="column-title" data-rename-col="${col.id}" title="Переименовать колонку">${esc(col.name)}</button>`
      : `<span class="column-title column-title-static">${esc(col.name)}</span>`;
    const menu = editable
      ? `<button type="button" class="col-kebab" data-col-menu="${col.id}" aria-label="Действия с колонкой «${esc(col.name)}»" aria-haspopup="menu" aria-expanded="false">⋯</button>`
      : '';
    const foot = editable
      ? `<footer class="column-foot"><button type="button" class="add-card" data-add-card="${col.id}">+ задача</button></footer>`
      : '';
    return `
      <section class="column" data-column="${col.id}" style="--col-bg:${colColor(index)}">
        <header class="column-head">
          ${title}
          ${menu}
        </header>
        <div class="column-body" data-dropzone="${col.id}">
          ${col.cards.map(cardHtml).join('')}
        </div>
        ${foot}
      </section>`;
  }

  function columnsHtml() {
    const add = canEdit()
      ? `<div class="column-add"><button type="button" class="btn btn-ghost btn-sm" data-add-column>+ колонка</button></div>`
      : '';
    const meId = App.user() ? App.user().id : null;
    const visible = columns.map((col) => ({
      ...col,
      cards: filterMine && meId
        ? col.cards.filter((c) => c.assignee_id === meId)
        : col.cards,
    }));
    return visible.map(columnHtml).join('') + add;
  }

  /* --- Вспомогательные ---------------------------------------------------- */
  /* Максимум две самые горячие карточки текущего исполнителя мигают.
     Карточки с активным запросом на перенос и «погашенные» в этой сессии — нет. */
  function computeFlashIds() {
    const meId = App.user() ? App.user().id : null;
    const hot = [];
    if (meId) {
      columns.forEach((col) => col.cards.forEach((card) => {
        if (card.assignee_id !== meId) return;
        if (card.due_status !== 'overdue' && card.due_status !== 'urgent') return;
        if (card.has_pending_request) return;
        if (FlashDismiss.isDismissed(card.id, card)) return;
        hot.push(card);
      }));
    }
    hot.sort((a, b) => String(a.due_at || '').localeCompare(String(b.due_at || '')));
    flashIds = new Set(hot.slice(0, 2).map((card) => card.id));
  }

  function paint() {
    computeFlashIds();
    rootEl.querySelector('[data-board-title]').textContent = board.name;
    rootEl.querySelector('#board-columns').innerHTML = columnsHtml();
    setDocumentTitle(board.name);
  }

  function findColumn(columnId) {
    return columns.find((c) => c.id === columnId);
  }

  /* --- Действия ----------------------------------------------------------- */
  async function load() {
    const data = await Api.get(`/api/boards/${boardId}`);
    board = data.board;
    columns = data.columns;
  }

  async function renameBoard() {
    const name = await UI.promptText({
      title: 'Переименовать доску',
      label: 'Название доски',
      value: board.name,
      submitLabel: 'Сохранить',
    });
    if (!name || name === board.name) return;
    try {
      await Api.patch(`/api/boards/${boardId}`, { name });
      board.name = name;
      paint();
      UI.toast('Название сохранено');
    } catch (err) {
      UI.toast(err.message, 'error');
    }
  }

  async function removeBoard() {
    const yes = await UI.confirm({
      title: 'Удалить доску?',
      message: `Доска «${board.name}» и все её колонки и задачи будут удалены безвозвратно.`,
      confirmLabel: 'Удалить',
    });
    if (!yes) return;
    try {
      await Api.del(`/api/boards/${boardId}`);
      UI.toast('Доска удалена');
      App.navigate('#/boards');
    } catch (err) {
      UI.toast(err.message, 'error');
    }
  }

  async function addColumn() {
    const name = await UI.promptText({
      title: 'Новая колонка',
      label: 'Название колонки',
      placeholder: 'Например, Сделать',
      submitLabel: 'Создать',
    });
    if (!name) return;
    try {
      const col = await Api.post(`/api/boards/${boardId}/columns`, { name });
      columns.push({ ...col, cards: [] });
      paint();
      UI.toast('Колонка создана');
    } catch (err) {
      UI.toast(err.message, 'error');
    }
  }

  async function renameColumn(columnId) {
    const col = findColumn(columnId);
    if (!col) return;
    const name = await UI.promptText({
      title: 'Переименовать колонку',
      label: 'Название колонки',
      value: col.name,
      submitLabel: 'Сохранить',
    });
    if (!name || name === col.name) return;
    try {
      const updated = await Api.patch(`/api/columns/${columnId}`, { name });
      col.name = updated.name;
      paint();
      UI.toast('Название сохранено');
    } catch (err) {
      UI.toast(err.message, 'error');
    }
  }

  async function removeColumn(columnId) {
    const col = findColumn(columnId);
    if (!col) return;
    const yes = await UI.confirm({
      title: 'Удалить колонку?',
      message: `Колонка «${col.name}» и все задачи в ней будут удалены.`,
      confirmLabel: 'Удалить',
    });
    if (!yes) return;
    try {
      await Api.del(`/api/columns/${columnId}`);
      columns = columns.filter((c) => c.id !== columnId);
      paint();
      UI.toast('Колонка удалена');
    } catch (err) {
      UI.toast(err.message, 'error');
    }
  }

  async function addCard(columnId) {
    const title = await UI.promptText({
      title: 'Новая задача',
      label: 'Название задачи',
      placeholder: 'Например, Купить краску',
      submitLabel: 'Создать',
    });
    if (!title) return;
    try {
      const card = await Api.post(`/api/columns/${columnId}/cards`, { title });
      const col = findColumn(columnId);
      if (col) col.cards.push(card);
      paint();
      UI.toast('Задача создана');
    } catch (err) {
      UI.toast(err.message, 'error');
    }
  }

  /* Отправка результата перетаскивания на сервер. */
  async function persistMove({ cardId, toColumnId, toIndex, fromColumnId }) {
    try {
      await Api.post(`/api/boards/${boardId}/move`, {
        card_id: cardId,
        to_column: toColumnId,
        to_index: toIndex,
      });
      /* Локально меняем модель данных, чтобы порядок
         совпал с сервером без полного ререндера доски. */
      const from = findColumn(fromColumnId);
      const to = findColumn(toColumnId);
      if (from && to) {
        const idx = from.cards.findIndex((c) => c.id === cardId);
        if (idx >= 0) {
          const [moved] = from.cards.splice(idx, 1);
          to.cards.splice(Math.min(toIndex, to.cards.length), 0, moved);
        }
      }
    } catch (err) {
      UI.toast(`Не удалось сохранить перетаскивание: ${err.message}`, 'error');
      await load();
      paint();
    }
  }

  async function persistColumnMove(columnId, toIndex) {
    try {
      await Api.post(`/api/boards/${boardId}/move-column`, {
        column_id: columnId,
        to_index: toIndex,
      });
      const idx = columns.findIndex((c) => c.id === columnId);
      if (idx >= 0) {
        const [moved] = columns.splice(idx, 1);
        columns.splice(Math.min(toIndex, columns.length), 0, moved);
      }
    } catch (err) {
      UI.toast(`Не удалось сохранить перестановку: ${err.message}`, 'error');
      await load();
      paint();
    }
  }

  function wire() {
    rootEl.querySelector('[data-back]').addEventListener('click', () => App.navigate('#/boards'));
    rootEl.querySelector('[data-logout]').addEventListener('click', () => App.logout());

    rootEl.querySelectorAll('[data-filter]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        filterMine = btn.dataset.filter === 'mine';
        keepFilter = true; // перерисовка из-за фильтра — не сбрасываем его
        // Перерисовываем экран целиком, чтобы не дублировать обработчики и DnD.
        await render(rootEl, boardId);
      });
    });

    rootEl.querySelector('[data-board-menu]').addEventListener('click', (e) => {
      const items = [];
      if (isOwner()) {
        items.push({ label: 'Переименовать доску', onSelect: renameBoard });
        items.push({ label: 'Участники доски', onSelect: () => App.navigate(`#/b/${boardId}/members`) });
        items.push({ label: 'Журнал', onSelect: () => App.navigate(`#/b/${boardId}/log`) });
        items.push({ label: 'Удалить доску', danger: true, onSelect: removeBoard });
      } else {
        items.push({ label: 'Журнал', onSelect: () => App.navigate(`#/b/${boardId}/log`) });
      }
      UI.openMenu(e.currentTarget, items);
    });

    const columnsEl = rootEl.querySelector('#board-columns');

    columnsEl.addEventListener('click', (e) => {
      const addCol = e.target.closest('[data-add-column]');
      if (addCol && canEdit()) return addColumn();

      const addCardBtn = e.target.closest('[data-add-card]');
      if (addCardBtn && canEdit()) return addCard(Number(addCardBtn.dataset.addCard));

      const renameCol = e.target.closest('[data-rename-col]');
      if (renameCol && canEdit()) return renameColumn(Number(renameCol.dataset.renameCol));

      const colMenu = e.target.closest('[data-col-menu]');
      if (colMenu && canEdit()) {
        e.stopPropagation();
        const id = Number(colMenu.dataset.colMenu);
        return UI.openMenu(colMenu, [
          { label: 'Переименовать', onSelect: () => renameColumn(id) },
          { label: 'Добавить задачу', onSelect: () => addCard(id) },
          { label: 'Удалить колонку', danger: true, onSelect: () => removeColumn(id) },
        ]);
      }

      const openCard = e.target.closest('[data-open-card]');
      if (openCard) App.navigate(`#/c/${openCard.dataset.openCard}`);
    });

    /* Перетаскивание: карточки — по телу (мышь) или по ручке (палец),
       колонки — перетаскивание за свою шапку. */
    if (canEdit()) {
      DnD.attach({
        container: columnsEl,
        itemSelector: '.card',
        handleSelector: '[data-drag-handle]',
        axis: 'both',
        onDrop: (i) => persistMove({
          cardId: Number(i.itemId),
          fromColumnId: Number(i.fromParentId),
          toColumnId: Number(i.toParentId),
          toIndex: i.toIndex,
        }),
      });

      DnD.attach({
        container: columnsEl,
        itemSelector: '.column',
        handleSelector: '.column-head',
        axis: 'x',
        ignore: '.card',
        handleForMouse: true,
        onDrop: (i) => persistColumnMove(Number(i.itemId), i.toIndex),
      });
    }
  }

  /* --- Рендер ------------------------------------------------------------- */
  async function render(root, id) {
    stopPolling();
    // Вход на доску (в т.ч. после входа в аккаунт) — фильтр «Только мои» сброшен.
    if (!keepFilter) filterMine = false;
    keepFilter = false;
    boardId = id;
    rootEl = root;
    root.innerHTML = shell();

    try {
      await load();
    } catch (err) {
      setDocumentTitle('Доска');
      root.innerHTML = `
        <header class="topbar"><h1>Доска не загрузилась</h1></header>
        <div class="screen-error">
          ${esc(err.message)}
          <div><button type="button" class="btn btn-ghost btn-sm" data-retry>Повторить</button></div>
        </div>`;
      root.querySelector('[data-retry]').addEventListener('click', () => render(root, id));
      return;
    }

    paint();
    // синхронизация фильтра после перерисовки
    rootEl.querySelectorAll('[data-filter]').forEach((b) => b.classList.toggle('is-active', b.dataset.filter === (filterMine ? 'mine' : 'all')));
    wire();
    startPolling();
  }

  return { render };
})();