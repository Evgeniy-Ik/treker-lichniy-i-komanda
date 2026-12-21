/* =========================================================================
   card.js — экран 3: карточка задачи.

   Поля формы: название, описание, срок, приоритет, колонка.
   Автосохранение: любое изменение уходит на сервер через debounce (400 мс),
   кнопка «Сохранить» дублирует мгновенную отправку, а beforeunload
   в app.js вызывает flush(), чтобы последнее изменение не потерялось.
   ========================================================================= */

const CardScreen = (() => {
  let cardId = null;
  let card = null;
  let columns = [];
  let members = [];
  let rootEl = null;
  let readOnly = false;
  let pendingRequest = null;   // активный запрос на перенос (если есть)

  let pending = {};        // накопленные правки, ещё не отправленные
  let inFlight = null;     // текущий запрос (для flush)
  let status = 'idle';     // idle | saving | saved | error

  /* --- Шапка ---------------------------------------------------------- */
  function shell() {
    return `
      <header class="topbar">
        <button type="button" class="iconbtn" data-back aria-label="Назад к доске">←</button>
        <h1>Карточка задачи</h1>
        <div class="spacer"></div>
        <button type="button" class="btn btn-ghost btn-sm" data-logout>Выйти</button>
      </header>
      <div class="screen-body">
        <form class="card-form" id="card-form" novalidate>
          <div class="field">
            <label for="f-title">Название</label>
            <input id="f-title" name="title" type="text" maxlength="200" autocomplete="off">
            <div class="error" hidden></div>
          </div>

          <div class="field">
            <label for="f-desc">Описание</label>
            <textarea id="f-desc" name="description" maxlength="10000"
                      placeholder="Здесь можно добавить детали…"></textarea>
          </div>

          <div class="field-row">
            <div class="field">
              <label for="f-due">Срок</label>
              <input id="f-due" name="due_at_date" type="date">
            </div>
            <div class="field">
              <label for="f-due-time">Время</label>
              <input id="f-due-time" name="due_at_time" type="time">
            </div>
            <div class="field">
              <label for="f-prio">Приоритет</label>
              <select id="f-prio" name="priority">
                <option value="low">Низкий</option>
                <option value="medium">Средний</option>
                <option value="high">Высокий</option>
              </select>
            </div>
          </div>

          <div class="field">
            <label for="f-col">Колонка</label>
            <select id="f-col" name="column_id"></select>
          </div>

          <div class="field">
            <label for="f-assignee">Кто делает</label>
            <select id="f-assignee" name="assignee_id"></select>
            <p class="field-hint">Нет нужного человека? Владелец может добавить участника в меню «⋯» доски → «Участники доски».</p>
          </div>

          <p class="autosave-hint" data-status role="status">Изменения сохраняются автоматически</p>

          <div data-request-area></div>

          <div class="card-actions">
            <button type="submit" class="btn btn-primary" data-save>Сохранить</button>
            <button type="button" class="btn btn-danger" data-delete>Удалить</button>
          </div>
        </form>
      </div>`;
  }

  /* --- Статус автосохранения --------------------------------------------- */
  function setStatus(next) {
    status = next;
    const node = rootEl?.querySelector('[data-status]');
    if (!node) return;
    node.dataset.state = next;
    node.textContent = {
      idle: 'Изменения сохраняются автоматически',
      saving: 'Сохранение…',
      saved: 'Сохранено',
      error: 'Не удалось сохранить — правки не потеряны',
      readonly: 'Только просмотр',
    }[next] || node.textContent;
  }

  /* --- Отправка ----------------------------------------------------------- */
  async function doSave() {
    const patch = pending;
    pending = {};
    if (!Object.keys(patch).length) return;

    setStatus('saving');
    try {
      inFlight = Api.patch(`/api/cards/${cardId}`, patch);
      const updated = await inFlight;
      card = { ...card, ...updated };
      if (!Object.keys(pending).length) setStatus('saved');
    } catch (err) {
      /* Возвращаем правки обратно: следующая попытка их подхватит. */
      pending = { ...patch, ...pending };
      setStatus('error');
      UI.toast(err.message, 'error');
    } finally {
      inFlight = null;
    }
  }

  /* Отложенная отправка: склеивает серию правок в один PATCH. */
  const send = debounce(doSave, 400);

  function markDirty(patch) {
    if (readOnly) return;
    Object.assign(pending, patch);
    send();
  }

  /* Принудительная отправка (перед закрытием / явным «Сохранить»). */
  function flush() {
    if (readOnly) return Promise.resolve();
    send.cancel();
    const request = Object.keys(pending).length ? doSave() : Promise.resolve();
    return inFlight ? Promise.all([request, inFlight]) : request;
  }

  /* --- Действия ----------------------------------------------------------- */
  async function removeCard() {
    const yes = await UI.confirm({
      title: 'Удалить задачу?',
      message: `Задача «${card.title}» будет удалена безвозвратно.`,
    });
    if (!yes) return;
    try {
      await Api.del(`/api/cards/${cardId}`);
      UI.toast('Задача удалена');
      App.navigate(`#/b/${card.board_id}`);
    } catch (err) {
      UI.toast(err.message, 'error');
    }
  }

  /* --- Запрос на перенос срока (этап 5) ---------------------------------- */
  function isAssignee() {
    const me = App.user();
    return !!(me && card && card.assignee_id === me.id);
  }

  function requestAreaHtml() {
    if (!card) return '';
    const owner = card.board_role === 'owner';

    if (owner) {
      if (!pendingRequest) return '';
      const p = pendingRequest;
      const oldDue = p.old_due_at ? fmtDueAt(p.old_due_at) : 'без срока';
      return `
        <div class="request-box">
          <p class="request-title">Запрос на перенос срока</p>
          <p class="request-line">Просит: <strong>${esc(p.requester_name || 'участник')}</strong></p>
          <p class="request-line">Было: ${esc(oldDue)}<br>Стало: <strong>${esc(fmtDueAt(p.new_due_at))}</strong></p>
          <p class="request-reason">Пояснение: ${esc(p.reason)}</p>
          <div class="request-actions">
            <button type="button" class="btn btn-primary btn-sm" data-approve>
              Продлить до ${esc(fmtDueAt(p.new_due_at))}
            </button>
            <button type="button" class="btn btn-danger btn-sm" data-reject>Отклонить</button>
          </div>
        </div>`;
    }

    if (pendingRequest) {
      return '<p class="request-pending">Запрос отправлен, ждём решения</p>';
    }
    if (!card.due_at) return '';
    return '<button type="button" class="btn btn-ghost" data-request-extend>Запросить перенос</button>';
  }

  function renderRequestArea() {
    const box = rootEl?.querySelector('[data-request-area]');
    if (!box) return;
    box.innerHTML = requestAreaHtml();
    box.querySelector('[data-request-extend]')?.addEventListener('click', openExtendModal);
    box.querySelector('[data-approve]')?.addEventListener('click', () => decideRequest('approve'));
    box.querySelector('[data-reject]')?.addEventListener('click', () => decideRequest('reject'));
  }

  function openExtendModal() {
    const base = card.due_at || '';
    const defDate = base ? base.slice(0, 10) : '';
    const defTime = base ? base.slice(11, 16) : '18:00';
    UI.openModal({
      title: 'Запросить перенос',
      bodyHtml: `
        <p class="muted-note">Владелец доски решит, продлевать ли срок.</p>
        <div class="field-row">
          <div class="field">
            <label for="ext-date">Новая дата</label>
            <input id="ext-date" type="date" value="${esc(defDate)}">
          </div>
          <div class="field">
            <label for="ext-time">Время</label>
            <input id="ext-time" type="time" value="${esc(defTime)}">
          </div>
        </div>
        <div class="field">
          <label for="ext-reason">Пояснение</label>
          <textarea id="ext-reason" maxlength="500" placeholder="Почему нужен новый срок"></textarea>
          <div class="error" data-ext-error hidden></div>
        </div>
        <div class="modal-actions" style="padding:0">
          <button type="button" class="btn btn-ghost" data-cancel>Отмена</button>
          <button type="button" class="btn btn-primary" data-send>Отправить</button>
        </div>`,
      onMount(overlay, api) {
        const dateEl = overlay.querySelector('#ext-date');
        const timeEl = overlay.querySelector('#ext-time');
        const reasonEl = overlay.querySelector('#ext-reason');
        const errorBox = overlay.querySelector('[data-ext-error]');
        const sendBtn = overlay.querySelector('[data-send]');

        overlay.querySelector('[data-cancel]').addEventListener('click', () => api.close());

        sendBtn.addEventListener('click', async () => {
          errorBox.hidden = true;
          const reason = reasonEl.value.trim();
          if (!dateEl.value) {
            errorBox.textContent = 'Укажите новую дату';
            errorBox.hidden = false;
            return;
          }
          if (!reason) {
            errorBox.textContent = 'Заполните пояснение';
            errorBox.hidden = false;
            reasonEl.focus();
            return;
          }
          const time = timeEl.value || '18:00';
          const dueAt = `${dateEl.value}T${time}`;
          // «Перенос» не может сократить срок: новая дата должна быть позже.
          if (card.due_at && dueAt <= card.due_at) {
            errorBox.textContent = 'Новый срок должен быть позже текущего срока задачи';
            errorBox.hidden = false;
            return;
          }
          sendBtn.disabled = true;
          try {
            pendingRequest = await Api.post(`/api/cards/${cardId}/extend-request`, {
              new_due_at: dueAt,
              reason,
            });
            // Пока запрос ждёт решения — карточка не мигает.
            FlashDismiss.mark(cardId, { reason: 'request', dueAt: card.due_at });
            api.close();
            renderRequestArea();
            UI.toast('Запрос отправлен');
          } catch (err) {
            errorBox.textContent = err.message;
            errorBox.hidden = false;
            sendBtn.disabled = false;
          }
        });
      },
    });
  }

  async function decideRequest(decision) {
    if (!pendingRequest) return;
    try {
      await Api.post(`/api/extension-requests/${pendingRequest.id}/decide`, { decision });
      if (decision === 'approve') {
        card.due_at = pendingRequest.new_due_at;
        card.due_date = pendingRequest.new_due_at.slice(0, 10);
        const dueInput = rootEl.querySelector('#f-due');
        const timeInput = rootEl.querySelector('#f-due-time');
        if (dueInput) dueInput.value = card.due_at.slice(0, 10);
        if (timeInput) timeInput.value = card.due_at.slice(11, 16);
        FlashDismiss.mark(cardId, { reason: 'owner' });
        UI.toast('Срок продлён');
      } else {
        UI.toast('Запрос отклонён');
      }
      pendingRequest = null;
      renderRequestArea();
    } catch (err) {
      UI.toast(err.message, 'error');
    }
  }

  function validateTitle(input, errorBox) {
    const value = input.value.trim();
    if (!value) {
      errorBox.textContent = 'Название не может быть пустым';
      errorBox.hidden = false;
      input.focus();
      return null;
    }
    errorBox.hidden = true;
    return value;
  }

  /* --- Заполнение формы ----------------------------------------------------- */
  function fill() {
    const form = rootEl.querySelector('#card-form');
    const title = rootEl.querySelector('#f-title');
    const desc = rootEl.querySelector('#f-desc');
    const due = rootEl.querySelector('#f-due');
    const dueTime = rootEl.querySelector('#f-due-time');
    const prio = rootEl.querySelector('#f-prio');
    const col = rootEl.querySelector('#f-col');
    const assignee = rootEl.querySelector('#f-assignee');

    title.value = card.title || '';
    desc.value = card.description || '';
    const dueAt = card.due_at || '';
    due.value = dueAt ? dueAt.slice(0, 10) : '';
    dueTime.value = dueAt ? dueAt.slice(11, 16) : '';
    prio.value = card.priority || 'medium';
    col.innerHTML = columns.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
    col.value = String(card.column_id);

    const currentAssignee = card.assignee_id ? String(card.assignee_id) : '';
    const assigneeOptions = ['<option value="">Не назначено</option>']
      .concat(members.map((m) => `<option value="${m.id}">${esc(m.display_name)}</option>`));
    // Если исполнитель есть, но не в списке (редкий случай) — покажем его.
    if (currentAssignee && !members.some((m) => String(m.id) === currentAssignee)) {
      assigneeOptions.push(`<option value="${esc(currentAssignee)}">${esc(card.assignee_name || 'Участник')}</option>`);
    }
    assignee.innerHTML = assigneeOptions.join('');
    assignee.value = currentAssignee;

    renderRequestArea();

    if (readOnly) {
      [title, desc, due, dueTime, prio, col, assignee].forEach((el) => { el.disabled = true; });
      rootEl.querySelector('[data-save]').hidden = true;
      rootEl.querySelector('[data-delete]').hidden = true;
      setStatus('readonly');
      return;
    }

    // Срок меняет только владелец доски; редактору поля показываем, но не даём править.
    const canSetDue = card.board_role === 'owner';
    due.disabled = !canSetDue;
    dueTime.disabled = !canSetDue;

    const errorBox = form.querySelector('.field .error');

    title.addEventListener('input', () => {
      const value = title.value.trim();
      if (value) { errorBox.hidden = true; markDirty({ title: value }); }
      // Исполнитель начал печатать — мигание на доске гаснет до конца сессии.
      if (isAssignee()) FlashDismiss.mark(cardId, { reason: 'typing' });
    });
    title.addEventListener('blur', () => validateTitle(title, errorBox));

    desc.addEventListener('input', () => {
      markDirty({ description: desc.value });
      if (isAssignee()) FlashDismiss.mark(cardId, { reason: 'typing' });
    });

    // Срок: дата + время; дата без времени — 18:00, пустая дата — срока нет.
    const duePatch = () => {
      if (!due.value) {
        dueTime.value = '';
        return { due_at: null };
      }
      if (!dueTime.value) dueTime.value = '18:00';
      return { due_at: `${due.value}T${dueTime.value}` };
    };
    due.addEventListener('change', () => markDirty(duePatch()));
    dueTime.addEventListener('change', () => markDirty(duePatch()));

    prio.addEventListener('change', () => markDirty({ priority: prio.value }));
    col.addEventListener('change', () => markDirty({ column_id: Number(col.value) }));
    assignee.addEventListener('change', () => {
      markDirty({ assignee_id: assignee.value ? Number(assignee.value) : null });
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const value = validateTitle(title, errorBox);
      if (!value) return;
      Object.assign(pending, { title: value });
      await flush();
      if (status !== 'error') UI.toast('Сохранено');
    });
  }

  async function render(root, id) {
    cardId = id;
    rootEl = root;
    setDocumentTitle('Карточка задачи');
    root.innerHTML = shell();
    pending = {};
    status = 'idle';

    rootEl.querySelector('[data-logout]').addEventListener('click', () => App.logout());
    rootEl.querySelector('[data-back]').addEventListener('click', () => {
      const target = card ? `#/b/${card.board_id}` : '#/boards';
      flush();
      App.navigate(target);
    });
    rootEl.querySelector('[data-delete]').addEventListener('click', removeCard);

    try {
      const data = await Api.get(`/api/cards/${id}`);
      card = data.card;
      columns = data.columns || [];
      members = data.members || [];
      pendingRequest = card.pending_request || null;
      readOnly = !(card.board_role === 'owner' || card.board_role === 'editor');
      setDocumentTitle(card.title || 'Карточка задачи');
      fill();
    } catch (err) {
      setDocumentTitle('Задача');
      root.innerHTML = `
        <header class="topbar"><h1>Задача не загрузилась</h1></header>
        <div class="screen-error">
          ${esc(err.message)}
          <div><button type="button" class="btn btn-ghost btn-sm" data-retry>Повторить</button></div>
        </div>`;
      root.querySelector('[data-retry]').addEventListener('click', () => render(root, id));
    }
  }

  return { render, flush };
})();