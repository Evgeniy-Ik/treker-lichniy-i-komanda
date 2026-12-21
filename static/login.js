/* =========================================================================
   login.js — экран входа (без саморегистрации).
   ========================================================================= */

const LoginScreen = (() => {
  function render(root) {
    setDocumentTitle('Вход');
    root.innerHTML = `
      <header class="topbar">
        <h1>Личный трекер задач</h1>
      </header>
      <div class="screen-body auth-body">
        <section class="auth-card" aria-labelledby="login-title">
          <h2 id="login-title" class="auth-title">Вход</h2>
          <p class="auth-note">Войдите, чтобы продолжить</p>
          <form class="card-form" id="login-form" novalidate>
            <div class="field">
              <label for="login-username">Имя</label>
              <input id="login-username" name="username" type="text" autocomplete="username" maxlength="60">
            </div>
            <div class="field">
              <label for="login-password">Пароль</label>
              <input id="login-password" name="password" type="password" autocomplete="current-password" maxlength="200">
            </div>
            <div class="error" id="login-error" hidden></div>
            <div class="auth-actions">
              <button type="submit" class="btn btn-primary btn-block" id="login-submit">Войти</button>
            </div>
          </form>
        </section>
      </div>`;

    const form = root.querySelector('#login-form');
    const username = root.querySelector('#login-username');
    const password = root.querySelector('#login-password');
    const errorBox = root.querySelector('#login-error');
    const submit = root.querySelector('#login-submit');

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      errorBox.hidden = true;
      errorBox.textContent = '';
      submit.disabled = true;
      try {
        const data = await Api.post('/api/login', {
          username: username.value.trim(),
          password: password.value,
        });
        App.setUser(data.user);
        App.navigate('#/boards');
      } catch (err) {
        errorBox.textContent = err.message || 'Неверное имя или пароль';
        errorBox.hidden = false;
      } finally {
        submit.disabled = false;
      }
    });

    username.focus();
  }

  return { render };
})();