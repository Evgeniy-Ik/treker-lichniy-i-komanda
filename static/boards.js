/* =========================================================================
   boards.js — экран 1: «Мои доски».
   Список досок, создание, переименование, удаление, переход в доску.
   ========================================================================= */

const BoardsScreen = (() => {
  let listEl = null;   // <ul> с досками (чтобы обновлять без полного ререндера)
  let footerEl = null;
  let pollTimer = null;
  let refreshing = false;
  let summary = null;      // /api/me/summary: горящие задачи и запросы
  let lastBoards = [];     // последний список досок (для проверки роли owner)

  function roleLabel(role) {
    return { owner: 'владелец', editor: 'редактор', viewer: 'наблюдатель' }[role] || role || '';
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => refresh({ silent: true }), 30000);
  }

  // Если ушли с экрана досок — останавливаем фоновое обновление.
  window.addEventListener('hashchange', () => {
    if (!location.hash.startsWith('#/boards')) stopPolling();
  });

  /* --- Шапка экрана --------------------------------------------------- */
  function shell() {
    const u = App.user();
    const admin = u && u.role === 'admin';
    const who = u ? esc(u.display_name || u.username) : '';
    return `
      <header class="topbar">
        <h1>Мои доски</h1>
        <div class="spacer"></div>
        <div class="topbar-actions">
          <button type="button" class="badge-btn is-hot" data-hot-badge hidden></button>
          <button type="button" class="badge-btn is-requests" data-req-badge hidden></button>
          <span class="topbar-user">Вы: ${who}</span>
          ${admin ? '<button type="button" class="btn btn-ghost btn-sm" data-users>Пользователи</button>' : ''}
          <button type="button" class="btn btn-ghost btn-sm" data-logout>Выйти</button>
        </div>
      </header>
      <div class="screen-body">
        <ul class="board-list" id="board-list"></ul>
        <footer class="screen-footer">
          <button type="button" class="btn btn-outline" id="new-board">+ Новая доска</button>
        </footer>
      </div>`;
  }

  /* --- Карточка доски ---------------------------------------------------- */
  function cardHtml(board) {
    const n = board.task_count;
    const word = plural(n, ['задача', 'задачи', 'задач']);
    const role = board.my_role ? `<span class="role-badge">${esc(roleLabel(board.my_role))}</span>` : '';
    return `
      <li class="board-card" data-id="${board.id}" style="background:${esc(board.color)}">
        <button type="button" class="board-open" data-open="${board.id}">
          <span class="board-card-top">
            <span class="title">${esc(board.name)}</span>
            ${role}
          </span>
          <span class="count">${word}: ${n}</span>
        </button>
        <button type="button" class="kebab" data-menu="${board.id}" data-role="${esc(board.my_role || '')}"
                aria-label="Действия с доской «${esc(board.name)}»"
                aria-haspopup="menu" aria-expanded="false">⋯</button>
      </li>`;
  }

  function emptyHtml() {
    return `
      <li class="empty">
        <strong>Досок пока нет</strong>
        Нажмите «Новая доска», чтобы начать работу.
      </li>`;
  }

  function errorHtml(message) {
    return `
      <li class="empty screen-error">
        <strong>Не удалось загрузить доски</strong>
        ${esc(message)}
        <div><button type="button" class="btn btn-ghost btn-sm" data-retry>Повторить</button></div>
      </li>`;
  }

  /* --- Загрузка данных --------------------------------------------------- */
  async function refresh(opts = {}) {
    const silent = !!opts.silent;
    if (refreshing) return;
    // Не мешаем открытым меню/модалкам (фоновое обновление).
    if (silent && document.querySelector('.modal-backdrop, .modal, .menu, .overlay')) return;
    refreshing = true;
    try {
      const [boardsRes, summaryRes] = await Promise.allSettled([
        Api.get('/api/boards'),
        Api.get('/api/me/summary'),
      ]);
      if (boardsRes.status === 'rejected') throw boardsRes.reason;
      const data = boardsRes.value;
      lastBoards = data.boards;
      if (summaryRes.status === 'fulfilled') summary = summaryRes.value;
      // Экран мог быть заменён другим рендером.
      if (!listEl || !listEl.isConnected) return;
      listEl.innerHTML = data.boards.length
        ? data.boards.map(cardHtml).join('')
        : emptyHtml();
      footerEl.hidden = false;
      applyBadges();
      maybeAutoSummary();
    } catch (err) {
      if (!silent && listEl && listEl.isConnected) {
        listEl.innerHTML = errorHtml(err.message);
        footerEl.hidden = true;
      }
      // При фоновом обновлении оставляем текущий список как есть.
    } finally {
      refreshing = false;
    }
  }

  /* --- Бейджи и сводка (этап 5) ------------------------------------------ */
  function hotCards(data) {
    return ((data && data.cards) || []).filter(
      (c) => c.due_status === 'urgent' || c.due_status === 'overdue'
    );
  }

  function applyBadges() {
    const hotBtn = document.querySelector('[data-hot-badge]');
    const reqBtn = document.querySelector('[data-req-badge]');
    if (!hotBtn || !reqBtn || !summary) return;

    const hot = hotCards(summary);
    hotBtn.hidden = hot.length === 0;
    hotBtn.textContent = `Горящие: ${hot.length}`;

    const isOwner = lastBoards.some((b) => b.my_role === 'owner');
    reqBtn.hidden = !isOwner;
    reqBtn.textContent = `Запросы: ${summary.pending_requests || 0}`;
  }

  function maybeAutoSummary() {
    if (!summary || !hotCards(summary).length) return;
    if (sessionStorage.getItem('summary_shown') === '1') return;
    sessionStorage.setItem('summary_shown', '1');
    openSummary(summary);
  }

  function summaryRowHtml(card, flash) {
    const cls = dueStatusClass(card.due_status);
    const pending = card.has_pending_request;
    return `
      <button type="button" class="summary-row${flash ? ' is-flashing' : ''}${cls ? ` ${cls}` : ''}"
              data-summary-card="${card.card_id}">
        <span class="summary-main">
          <span class="summary-title">${esc(card.title)}</span>
          <span class="summary-meta">${esc(card.board_name)} · ${esc(fmtDueAt(card.due_at))}</span>
          ${pending ? '<span class="summary-pending">Запрос отправлен</span>' : ''}
          <span class="due-status ${cls}">${esc(dueStatusText(card.due_status, card.due_at))}</span>
        </span>
      </button>`;
  }

  function openSummary(data) {
    const hot = hotCards(data);
    if (!hot.length) {
      UI.toast('Горящих задач нет');
      return;
    }
    // Мигают не больше двух верхних; карточки с запросом на перенос — без мигания.
    const flashIds = new Set();
    for (const card of hot) {
      if (flashIds.size >= 2) break;
      if (!card.has_pending_request) flashIds.add(card.card_id);
    }

    const overlay = document.createElement('div');
    overlay.className = 'overlay summary-overlay';
    overlay.innerHTML = `
      <section class="summary-sheet" role="dialog" aria-modal="true" aria-label="Горящие задачи">
        <header class="summary-head"><h2>Горящие задачи</h2></header>
        <div class="summary-list">${hot.map((c) => summaryRowHtml(c, flashIds.has(c.card_id))).join('')}</div>
        <footer class="summary-foot">
          <button type="button" class="btn btn-primary" data-summary-close>Понятно</button>
        </footer>
      </section>`;
    document.getElementById('modal-root').appendChild(overlay);

    const onKey = (e) => { if (e.key === 'Escape') close(); };
    const close = () => {
      document.removeEventListener('keydown', onKey);
      overlay.remove();
    };
    document.addEventListener('keydown', onKey);
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
    overlay.querySelectorAll('[data-summary-close]').forEach((b) => b.addEventListener('click', close));
    overlay.querySelectorAll('[data-summary-card]').forEach((b) => {
      b.addEventListener('click', () => {
        close();
        App.navigate(`#/c/${b.dataset.summaryCard}`);
      });
    });
  }

  /* --- Окно решений владельца --------------------------------------------- */
  function requestItemHtml(req) {
    const oldDue = req.old_due_at ? fmtDueAt(req.old_due_at) : 'без срока';
    return `
      <div class="request-box" data-req-card="${req.id}">
        <p class="request-title">Задача «${esc(req.card_title)}»</p>
        <p class="request-line">Доска: ${esc(req.board_name)} · Просит:
          <strong>${esc(req.requester_name || 'участник')}</strong></p>
        <p class="request-line">Было: ${esc(oldDue)}<br>Стало:
          <strong>${esc(fmtDueAt(req.new_due_at))}</strong></p>
        <p class="request-reason">Пояснение: ${esc(req.reason)}</p>
        <div class="request-actions">
          <button type="button" class="btn btn-primary btn-sm" data-approve>
            Продлить до ${esc(fmtDueAt(req.new_due_at))}
          </button>
          <button type="button" class="btn btn-danger btn-sm" data-reject>Отклонить</button>
        </div>
      </div>`;
  }

  async function openRequests() {
    let items = [];
    try {
      const data = await Api.get('/api/me/extension-requests');
      items = data.requests || [];
    } catch (err) {
      UI.toast(err.message, 'error');
      return;
    }

    UI.openModal({
      title: 'Запросы на перенос',
      wide: true,
      bodyHtml: '<div class="request-list" data-req-list></div>',
      onMount(overlay) {
        const listBox = overlay.querySelector('[data-req-list]');

        const renderList = () => {
          if (!items.length) {
            listBox.innerHTML = '<p class="muted-note">Новых запросов нет.</p>';
            return;
          }
          listBox.innerHTML = items.map(requestItemHtml).join('');
          listBox.querySelectorAll('[data-req-card]').forEach((node) => {
            const id = Number(node.dataset.reqCard);
            node.querySelector('[data-approve]')
              .addEventListener('click', () => decide(id, 'approve', renderList));
            node.querySelector('[data-reject]')
              .addEventListener('click', () => decide(id, 'reject', renderList));
          });
        };

        const decide = async (id, decision, rerender) => {
          try {
            await Api.post(`/api/extension-requests/${id}/decide`, { decision });
            const req = items.find((r) => r.id === id);
            items = items.filter((r) => r.id !== id);
            if (decision === 'approve' && req) {
              FlashDismiss.mark(req.card_id, { reason: 'owner' });
            }
            if (summary) {
              summary.pending_requests = Math.max(0, (summary.pending_requests || 0) - 1);
              applyBadges();
            }
            rerender();
            UI.toast(decision === 'approve' ? 'Срок продлён' : 'Запрос отклонён');
          } catch (err) {
            UI.toast(err.message, 'error');
          }
        };

        renderList();
      },
    });
  }

  /* --- Действия ---------------------------------------------------------- */
  async function createBoard() {
    const name = await UI.promptText({
      title: 'Новая доска',
      label: 'Название доски',
      placeholder: 'Например, Ремонт',
      submitLabel: 'Создать',
    });
    if (!name) return;

    try {
      const board = await Api.post('/api/boards', { name });
      /* Готовую карточку сразу в DOM — стиль без полного ререндера. */
      const li = document.createElement('div');
      li.innerHTML = cardHtml(board);
      const node = li.firstElementChild;
      if (listEl.querySelector('.empty')) listEl.innerHTML = '';
      listEl.appendChild(node);
      UI.toast(`Доска «${board.name}» создана`);
    } catch (err) {
      UI.toast(err.message, 'error');
    }
  }

  async function renameBoard(id, currentName) {
    const name = await UI.promptText({
      title: 'Переименовать доску',
      label: 'Название доски',
      value: currentName,
      submitLabel: 'Сохранить',
    });
    if (!name || name === currentName) return;

    try {
      await Api.patch(`/api/boards/${id}`, { name });
      const node = listEl.querySelector(`.board-card[data-id="${id}"] .title`);
      if (node) node.textContent = name;
      UI.toast('Название сохранено');
    } catch (err) {
      UI.toast(err.message, 'error');
    }
  }

  async function removeBoard(id, name) {
    const yes = await UI.confirm({
      title: 'Удалить доску?',
      message: `Доска «${name}» и все её колонки и задачи будут удалены безвозвратно.`,
      confirmLabel: 'Удалить',
    });
    if (!yes) return;

    try {
      await Api.del(`/api/boards/${id}`);
      listEl.querySelector(`.board-card[data-id="${id}"]`)?.remove();
      if (!listEl.querySelector('.board-card')) listEl.innerHTML = emptyHtml();
      UI.toast(`Доска «${name}» удалена`);
    } catch (err) {
      UI.toast(err.message, 'error');
    }
  }

  function openMenuFor(kebab, id) {
    const name = kebab.closest('.board-card').querySelector('.title').textContent;
    const role = kebab.dataset.role || '';
    const items = [
      { label: 'Открыть доску', onSelect: () => App.navigate(`#/b/${id}`) },
    ];
    if (role === 'owner') {
      items.push({ label: 'Переименовать', onSelect: () => renameBoard(id, name) });
      items.push({ label: 'Удалить', danger: true, onSelect: () => removeBoard(id, name) });
    }
    UI.openMenu(kebab, items);
  }
  /* --- Рендер экрана ----------------------------------------------------- */
  async function render(root) {
    stopPolling();
    setDocumentTitle('Мои доски');
    root.innerHTML = shell();
    listEl = root.querySelector('#board-list');
    footerEl = root.querySelector('.screen-footer');

    root.querySelector('#new-board').addEventListener('click', createBoard);
    const usersBtn = root.querySelector('[data-users]');
    if (usersBtn) usersBtn.addEventListener('click', () => App.navigate('#/users'));
    root.querySelector('[data-logout]').addEventListener('click', () => App.logout());

    root.querySelector('[data-hot-badge]')
      .addEventListener('click', () => { if (summary) openSummary(summary); });
    root.querySelector('[data-req-badge]')
      .addEventListener('click', openRequests);

    listEl.addEventListener('click', (e) => {
      const kebab = e.target.closest('[data-menu]');
      if (kebab) { e.stopPropagation(); openMenuFor(kebab, kebab.dataset.menu); return; }

      const open = e.target.closest('[data-open]');
      if (open) App.navigate(`#/b/${open.dataset.open}`);

      if (e.target.closest('[data-retry]')) refresh();
    });

    await refresh();
    startPolling();
  }

  return { render };
})();