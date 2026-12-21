/* =========================================================================
   members.js — экран «Участники доски» (только владелец).
   ========================================================================= */

const MembersScreen = (() => {
  function roleLabel(role) {
    return { owner: 'владелец', editor: 'редактор', viewer: 'наблюдатель' }[role] || role;
  }

  function initial(name) {
    const s = (name || '').trim();
    return s ? s[0].toUpperCase() : '?';
  }

  function renderShell(boardName) {
    return `
      <header class="topbar">
        <button type="button" class="iconbtn" data-back aria-label="Назад к доске">←</button>
        <h1>Участники доски «${esc(boardName || '')}»</h1>
        <div class="spacer"></div>
      </header>
      <div class="screen-body">
        <ul class="member-list" id="member-list"></ul>
        <footer class="screen-footer">
          <button type="button" class="btn btn-outline" id="add-member">+ Добавить участника</button>
          <p class="muted-note member-note">Добавлять можно только из заведённых пользователей.</p>
        </footer>
      </div>`;
  }

  function rowHtml(m) {
    const name = m.display_name || m.username;
    const isOwner = m.role === 'owner';
    const roleControl = isOwner
      ? `<span class="member-role-static">владелец</span>`
      : `
        <label class="sr-only" for="role-${m.user_id}">Роль</label>
        <select class="member-role-select" id="role-${m.user_id}" data-role="${m.user_id}">
          <option value="editor"${m.role === 'editor' ? ' selected' : ''}>редактор</option>
          <option value="viewer"${m.role === 'viewer' ? ' selected' : ''}>наблюдатель</option>
        </select>
        <button type="button" class="member-remove" data-remove="${m.user_id}" aria-label="Удалить участника">×</button>
      `;
    return `
      <li class="member-row" data-member="${m.user_id}">
        <div class="member-main">
          <span class="avatar" aria-hidden="true">${esc(initial(name))}</span>
          <span class="member-name">${esc(name)}</span>
        </div>
        <div class="member-controls">
          ${roleControl}
        </div>
      </li>`;
  }

  async function render(root, boardId) {
    setDocumentTitle('Участники доски');
    root.innerHTML = renderShell('…');
    const list = root.querySelector('#member-list');

    let board = null;
    async function load() {
      const [b, m] = await Promise.all([
        Api.get(`/api/boards/${boardId}`),
        Api.get(`/api/boards/${boardId}/members`),
      ]);
      board = b.board;
      root.querySelector('h1').textContent = `Участники доски «${board.name}»`;
      list.innerHTML = m.members.map(rowHtml).join('');
    }

    root.querySelector('[data-back]').addEventListener('click', () => App.navigate(`#/b/${boardId}`));

    root.querySelector('#add-member').addEventListener('click', async () => {
      try {
        const data = await Api.get(`/api/boards/${boardId}/member-candidates`);
        const candidates = data.users.filter((u) => !u.board_role);
        if (!candidates.length) {
          UI.toast('Нет пользователей для добавления');
          return;
        }
        // Выбор пользователя: простое окно через prompt невозможно для списка,
        // поэтому используем нативный выбор через динамическую модалку.
        openAddModal(boardId, candidates, load);
      } catch (err) {
        UI.toast(err.message, 'error');
      }
    });

    list.addEventListener('change', async (e) => {
      const sel = e.target.closest('[data-role]');
      if (!sel) return;
      const userId = Number(sel.dataset.role);
      try {
        await Api.patch(`/api/boards/${boardId}/members/${userId}`, { role: sel.value });
        UI.toast('Роль обновлена');
      } catch (err) {
        UI.toast(err.message, 'error');
        await load();
      }
    });

    list.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-remove]');
      if (!btn) return;
      const userId = Number(btn.dataset.remove);
      const name = btn.closest('.member-row').querySelector('.member-name').textContent;
      const yes = await UI.confirm({
        title: 'Удалить участника?',
        message: `Пользователь «${name}» потеряет доступ к этой доске.`,
        confirmLabel: 'Удалить',
      });
      if (!yes) return;
      try {
        await Api.del(`/api/boards/${boardId}/members/${userId}`);
        UI.toast('Участник удалён');
        await load();
      } catch (err) {
        UI.toast(err.message, 'error');
      }
    });

    try {
      await load();
    } catch (err) {
      if (err.status === 403) {
        root.innerHTML = `
          <header class="topbar"><h1>Участники доски</h1></header>
          <div class="screen-error">${esc(err.message)}
            <div><button type="button" class="btn btn-ghost btn-sm" onclick="location.hash='#/b/${boardId}'">К доске</button></div>
          </div>`;
        return;
      }
      throw err;
    }
  }

  function openAddModal(boardId, candidates, onDone) {
    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" aria-label="Добавить участника">
        <div class="modal-head"><h2>Добавить участника</h2></div>
        <div class="modal-body">
          <form id="add-member-form">
            <div class="field">
              <label for="member-user">Пользователь</label>
              <select id="member-user" name="user_id">
                ${candidates.map((u) => `<option value="${u.id}">${esc(u.display_name)} (${esc(u.username)})</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label for="member-role">Роль</label>
              <select id="member-role" name="role">
                <option value="editor">редактор</option>
                <option value="viewer" selected>наблюдатель</option>
              </select>
            </div>
            <div class="error" id="add-member-error" hidden></div>
            <div class="modal-actions" style="padding:0">
              <button type="button" class="btn btn-ghost" data-cancel>Отмена</button>
              <button type="submit" class="btn btn-primary">Добавить</button>
            </div>
          </form>
        </div>
      </div>`;
    document.getElementById('modal-root').appendChild(overlay);
    const close = () => overlay.remove();
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
    overlay.querySelector('[data-cancel]').addEventListener('click', close);
    overlay.querySelector('#add-member-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const user_id = Number(overlay.querySelector('#member-user').value);
      const role = overlay.querySelector('#member-role').value;
      const errBox = overlay.querySelector('#add-member-error');
      errBox.hidden = true;
      try {
        await Api.post(`/api/boards/${boardId}/members`, { user_id, role });
        close();
        UI.toast('Участник добавлен');
        await onDone();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      }
    });
  }

  return { render };
})();