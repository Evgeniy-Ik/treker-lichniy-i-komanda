/* =========================================================================
   users.js — экран «Пользователи» (только администратор).
   Саморегистрации нет. Учётки создаёт администратор.
   ========================================================================= */

const UsersScreen = (() => {
  function shell() {
    return `
      <header class="topbar">
        <button type="button" class="iconbtn" data-back aria-label="Назад к доскам">←</button>
        <h1>Пользователи</h1>
        <div class="spacer"></div>
        <button type="button" class="btn btn-outline btn-sm" id="new-user">+ Новый пользователь</button>
      </header>
      <div class="screen-body">
        <ul class="member-list" id="user-list"></ul>
        <p class="muted-note member-note">Саморегистрации нет. Учётные записи заводит администратор.</p>
      </div>`;
  }

  function initial(name) {
    const s = (name || '').trim();
    return s ? s[0].toUpperCase() : '?';
  }

  function userRow(u) {
    const me = App.user() && App.user().id === u.id;
    const name = u.display_name || u.username;
    const status = !u.is_active ? '<span class="user-status">отключён</span>' : '';
    const meta = me ? `<span class="member-role-static">это вы · ${u.role === 'admin' ? 'администратор' : 'пользователь'}</span>` : '';
    return `
      <li class="member-row${!u.is_active ? ' is-disabled' : ''}" data-user="${u.id}">
        <div class="member-main">
          <span class="avatar" aria-hidden="true">${esc(initial(name))}</span>
          <div>
            <div class="member-name">${esc(name)} ${status}</div>
            <div class="user-meta">${esc(u.username)}</div>
          </div>
        </div>
        <div class="member-controls">
          ${meta}
          <button type="button" class="btn btn-ghost btn-sm" data-pass="${u.id}">Пароль</button>
          ${!me ? `<button type="button" class="btn btn-ghost btn-sm" data-toggle="${u.id}" data-active="${u.is_active ? '1' : '0'}">${u.is_active ? 'Отключить' : 'Включить'}</button>` : ''}
        </div>
      </li>`;
  }

  async function render(root) {
    setDocumentTitle('Пользователи');
    root.innerHTML = shell();
    const list = root.querySelector('#user-list');

    async function refresh() {
      const data = await Api.get('/api/users');
      list.innerHTML = data.users.map(userRow).join('');
    }

    root.querySelector('[data-back]').addEventListener('click', () => App.navigate('#/boards'));

    root.querySelector('#new-user').addEventListener('click', async () => {
      const username = await UI.promptText({
        title: 'Новый пользователь',
        label: 'Имя пользователя (логин)',
        submitLabel: 'Далее',
        placeholder: 'Например: petya',
      });
      if (!username) return;
      const displayName = await UI.promptText({
        title: 'Новый пользователь',
        label: 'Отображаемое имя',
        value: username,
        submitLabel: 'Далее',
      });
      if (!displayName) return;
      const password = await UI.promptText({
        title: 'Новый пользователь',
        label: 'Пароль (минимум 4 символа)',
        submitLabel: 'Создать',
        inputType: 'password',
      });
      if (!password) return;
      try {
        await Api.post('/api/users', { username, display_name: displayName, password });
        UI.toast('Пользователь создан');
        await refresh();
      } catch (err) {
        UI.toast(err.message, 'error');
      }
    });

    list.addEventListener('click', async (e) => {
      const passBtn = e.target.closest('[data-pass]');
      if (passBtn) {
        const id = Number(passBtn.dataset.pass);
        const password = await UI.promptText({
          title: 'Смена пароля',
          label: 'Новый пароль (минимум 4 символа)',
          submitLabel: 'Сохранить',
          inputType: 'password',
        });
        if (!password) return;
        try {
          await Api.patch(`/api/users/${id}`, { password });
          UI.toast('Пароль обновлён');
        } catch (err) {
          UI.toast(err.message, 'error');
        }
        return;
      }
      const toggleBtn = e.target.closest('[data-toggle]');
      if (toggleBtn) {
        const id = Number(toggleBtn.dataset.toggle);
        const isActive = toggleBtn.dataset.active === '1';
        const yes = await UI.confirm({
          title: isActive ? 'Отключить пользователя?' : 'Включить пользователя?',
          message: isActive
            ? 'Пользователь не сможет войти, но его данные останутся.'
            : 'Пользователь снова сможет войти.',
          confirmLabel: isActive ? 'Отключить' : 'Включить',
          danger: isActive,
        });
        if (!yes) return;
        try {
          await Api.patch(`/api/users/${id}`, { is_active: !isActive });
          UI.toast(`Пользователь ${isActive ? 'отключён' : 'включён'}`);
          await refresh();
        } catch (err) {
          UI.toast(err.message, 'error');
        }
      }
    });

    await refresh();
  }

  return { render };
})();