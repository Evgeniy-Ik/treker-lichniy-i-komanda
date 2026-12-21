/* =========================================================================
   app.js — точка входа: хеш-роутер между экранами и мелкие обработчики.

   Маршруты:
     #/login          - вход
     #/boards         - список досок
     #/b/<id>         - доска (колонки и карточки)
     #/b/<id>/members - участники доски
     #/b/<id>/log     - журнал доски
     #/c/<id>         - карточка задачи
     #/users          - пользователи (администратор)

   При смене экрана перерисовываем корень целиком. Это упрощает код:
   одному экрану не нужно знать о состоянии других.
   ========================================================================= */
const App = (() => {
  const root = () => document.getElementById('app');
  let currentUser = null;

  const ROUTES = [
    { test: (h) => /^#\/login$/.test(h), run: () => LoginScreen.render(root()), public: true },
    { test: (h) => /^#\/users$/.test(h), run: () => UsersScreen.render(root()), admin: true },
    { test: (h) => /^#\/boards$/.test(h), run: () => BoardsScreen.render(root()) },
    { test: (h) => /^#\/b\/\d+\/members$/.test(h), run: (h) => MembersScreen.render(root(), idOf(h)) },
    { test: (h) => /^#\/b\/\d+\/log$/.test(h), run: (h) => LogScreen.render(root(), idOf(h)) },
    { test: (h) => /^#\/b\/\d+$/.test(h), run: (h) => BoardScreen.render(root(), idOf(h)) },
    { test: (h) => /^#\/c\/\d+$/.test(h), run: (h) => CardScreen.render(root(), idOf(h)) },
  ];

  function idOf(hash) {
    return Number(hash.match(/\d+/)[0]);
  }

  function user() {
    return currentUser;
  }

  function setUser(u) {
    currentUser = u;
  }

  async function refreshUser() {
    try {
      const data = await Api.get('/api/me');
      currentUser = data.user;
    } catch {
      currentUser = null;
    }
    return currentUser;
  }

  /* Метки сессии (сводка при входе и гашение мигания) привязаны к тому,
     кто вошёл. При выходе/истечении сессии убираем их, чтобы следующий
     пользователь в этом же окне получил свою сводку и мигание. */
  function resetSessionFlags() {
    try {
      sessionStorage.removeItem('summary_shown');
      Object.keys(sessionStorage)
        .filter((key) => key.startsWith('flash_dismissed_'))
        .forEach((key) => sessionStorage.removeItem(key));
    } catch { /* приватный режим */ }
  }

  async function logout() {
    try { await Api.post('/api/logout', {}); } catch { /* даже при ошибке чистим локально */ }
    resetSessionFlags();
    currentUser = null;
    navigate('#/login');
  }

  function handleUnauthorized() {
    if ((location.hash || '') === '#/login') return;
    resetSessionFlags();
    currentUser = null;
    location.hash = '#/login';
  }

  async function render() {
    const hash = location.hash || '#/boards';
    const route = ROUTES.find((r) => r.test(hash));

    // Гейт авторизации: без входа — только экран входа.
    if (!currentUser) {
      await refreshUser();
    }
    if (!currentUser && !(route && route.public)) {
      location.hash = '#/login';
      return;
    }
    if (currentUser && route && route.public) {
      location.hash = '#/boards';
      return;
    }
    if (route && route.admin && (!currentUser || currentUser.role !== 'admin')) {
      location.hash = '#/boards';
      return;
    }

    try {
      if (route) {
        await route.run(hash);
      } else {
        await BoardsScreen.render(root());
      }
    } catch (err) {
      if (err && err.status === 401) {
        handleUnauthorized();
        return;
      }
      console.error(err);
      setDocumentTitle('Ошибка');
      root().innerHTML = `
        <header class="topbar"><h1>Что-то пошло не так</h1></header>
        <div class="screen-error">
          ${esc(err.message || 'Неизвестная ошибка')}
          <div><button type="button" class="btn btn-ghost btn-sm"
                  onclick="location.hash='#/boards'; location.reload()">К списку досок</button></div>
        </div>`;
    }
  }

  function navigate(hash) {
    if (location.hash === hash) {
      render();          // тот же адрес — рендерим заново вручную
    } else {
      location.hash = hash;   // иначе сработает hashchange
    }
  }

  window.addEventListener('hashchange', () => {
    render();
    window.scrollTo(0, 0);
  });

  /* Сохраняем несохранённые правки перед закрытием вкладки (автосохранение). */
  window.addEventListener('beforeunload', () => {
    if (window.CardScreen && CardScreen.flush) CardScreen.flush();
  });

  document.addEventListener('DOMContentLoaded', render);
  if (document.readyState !== 'loading') render();

  return { render, navigate, user, setUser, refreshUser, logout, handleUnauthorized };
})();
