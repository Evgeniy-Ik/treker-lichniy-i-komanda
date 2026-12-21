/* =========================================================================
   api.js — тонкая обёртка над fetch для REST-API трекера.

   Все изменения уходят на сервер сразу (или с задержкой при «автосохранении»),
   поэтому данные всегда лежат в БД на сервере, а не в браузере: закрытие
   вкладки и перезагрузка ничего не теряют.
   ========================================================================= */

const Api = (() => {
  async function request(method, url, body) {
    const opts = { method, headers: {}, keepalive: true };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }

    let res;
    try {
      res = await fetch(url, opts);
    } catch {
      throw new Error('Нет связи с сервером — проверьте, запущен ли он');
    }

    if (res.status === 204) return null;

    let data = null;
    try { data = await res.json(); } catch { /* пустой ответ */ }

    if (!res.ok) {
      const err = new Error((data && data.error) || `Ошибка запроса (${res.status})`);
      err.status = res.status;
      if (res.status === 401 && !url.endsWith('/api/login') && !url.endsWith('/api/me')) {
        if (window.App && App.handleUnauthorized) App.handleUnauthorized();
      }
      throw err;
    }
    return data;
  }

  return {
    get: (url) => request('GET', url),
    post: (url, body) => request('POST', url, body),
    patch: (url, body) => request('PATCH', url, body),
    put: (url, body) => request('PUT', url, body),
    del: (url) => request('DELETE', url),
  };
})();

/* Отложенная отправка (автосохранение): склеивает серию изменений в один
   запрос, чтобы сервер не получал удар из десятков патчей при наборе текста. */
function debounce(fn, delay = 400) {
  let timer = null;
  let pending = null;
  const wrapped = (...args) => {
    pending = args;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const call = pending;
      pending = null;
      fn(...call);
    }, delay);
  };
  wrapped.flush = () => {
    if (pending) {
      clearTimeout(timer);
      const call = pending;
      pending = null;
      return fn(...call);
    }
    return Promise.resolve();
  };
  wrapped.cancel = () => {
    clearTimeout(timer);
    pending = null;
  };
  return wrapped;
}
