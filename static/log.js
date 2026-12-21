/* =========================================================================
   log.js — экран «Журнал» действий по доске.
   Доступен всем участникам доски (чтение).
   ========================================================================= */

const LogScreen = (() => {
  function fmtTime(iso) {
    if (!iso) return '';
    // SQLite отдаёт UTC-время вида "YYYY-MM-DD HH:MM:SS"
    const s = String(iso).replace(' ', 'T');
    const d = new Date(s.endsWith('Z') ? s : s + 'Z');
    if (Number.isNaN(d.getTime())) return String(iso);

    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;

    const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    if (sameDay(d, now)) return time;

    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (sameDay(d, yesterday)) return 'вчера';

    const months = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
    return `${d.getDate()} ${months[d.getMonth()]}`;
  }

  function rowHtml(item) {
    const who = esc(item.user_name || 'Пользователь');
    const action = esc(item.action || '');
    const obj = esc(item.object_name || '');
    const when = esc(fmtTime(item.created_at));
    return `
      <li class="log-row">
        <div class="log-main">
          <span class="log-who">${who}</span>
          <span class="log-text">${action} ${obj}</span>
        </div>
        <div class="log-time">${when}</div>
      </li>`;
  }

  async function render(root, boardId) {
    setDocumentTitle('Журнал');
    root.innerHTML = `
      <header class="topbar">
        <button type="button" class="iconbtn" data-back aria-label="Назад к доске">←</button>
        <h1>Журнал доски</h1>
        <div class="spacer"></div>
      </header>
      <div class="screen-body">
        <ul class="log-list" id="log-list"></ul>
        <p class="muted-note member-note" id="log-note"></p>
      </div>`;

    root.querySelector('[data-back]').addEventListener('click', () => App.navigate(`#/b/${boardId}`));

    const list = root.querySelector('#log-list');
    const note = root.querySelector('#log-note');
    try {
      const data = await Api.get(`/api/boards/${boardId}/log`);
      if (data.board && data.board.name) {
        root.querySelector('h1').textContent = `Журнал доски «${data.board.name}»`;
        setDocumentTitle(`Журнал — ${data.board.name}`);
      }
      if (!data.items || data.items.length === 0) {
        list.innerHTML = '<li class="log-empty">Пока записей нет.</li>';
        note.textContent = '';
      } else {
        list.innerHTML = data.items.map(rowHtml).join('');
        note.textContent = 'Показаны последние 200 записей.';
      }
    } catch (err) {
      list.innerHTML = `<li class="log-empty">Не удалось загрузить журнал: ${esc(err.message)}</li>`;
      note.textContent = '';
    }
  }

  return { render };
})();