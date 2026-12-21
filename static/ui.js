/* =========================================================================
   ui.js — общие элементы интерфейса: экранирование, модальные окна,
   подтверждения, ввод текста и всплывающие уведомления.
   ========================================================================= */

/* Экранирование пользовательского текста перед вставкой в HTML. */
function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* Склонение «задача / задачи / задач». */
function plural(n, forms) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return forms[2];
  if (b > 1 && b < 5) return forms[1];
  if (b === 1) return forms[0];
  return forms[2];
}

/* Обратный отсчёт/заголовок документа. */
function setDocumentTitle(title) {
  document.title = title ? `${title} · Личный трекер` : 'Личный трекер задач';
}

/* --- Сроки (этап 5) ------------------------------------------------------
   Сервер присылает due_at и готовый due_status; клиент только показывает
   статус и считает «осталось/просрочено» для текста.                        */
const DUE_MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

function parseDueAt(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(value || ''));
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
}

/* «28 дек, 18:00» */
function fmtDueAt(value) {
  const d = parseDueAt(value);
  if (!d) return value ? String(value) : '';
  return `${d.getDate()} ${DUE_MONTHS[d.getMonth()]}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function humanMinutes(minutes) {
  const m = Math.max(1, Math.round(minutes));
  if (m < 60) return `${m} ${plural(m, ['минута', 'минуты', 'минут'])}`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} ${plural(h, ['час', 'часа', 'часов'])}`;
  const d = Math.round(h / 24);
  return `${d} ${plural(d, ['день', 'дня', 'дней'])}`;
}

/* Класс оформления по статусу сервера. */
function dueStatusClass(status) {
  return { overdue: 'is-overdue', urgent: 'is-urgent', warn: 'is-warn' }[status] || '';
}

/* «Просрочено на 2 часа» / «Осталось 40 минут». */
function dueStatusText(status, dueAt) {
  const due = parseDueAt(dueAt);
  if (!due) return '';
  const diff = Math.round((due.getTime() - Date.now()) / 60000);
  if (status === 'overdue') return `Просрочено на ${humanMinutes(Math.max(1, -diff))}`;
  if (status === 'urgent' || status === 'warn') return `Осталось ${humanMinutes(diff)}`;
  return '';
}

/* Метка «не мигать» на время сессии браузера (sessionStorage). */
const FlashDismiss = (() => {
  const key = (id) => `flash_dismissed_${id}`;

  function mark(id, data = {}) {
    try { sessionStorage.setItem(key(id), JSON.stringify(data)); } catch { /* приватный режим */ }
  }

  function clear(id) {
    try { sessionStorage.removeItem(key(id)); } catch { /* приватный режим */ }
  }

  function read(id) {
    try { return JSON.parse(sessionStorage.getItem(key(id)) || 'null'); } catch { return null; }
  }

  /* Если запрос на перенос отклонён (pending исчез, срок не изменился),
     мигание возвращается — метку снимаем. */
  function isDismissed(id, card) {
    const mark_ = read(id);
    if (!mark_) return false;
    if (mark_.reason === 'request' && !card.has_pending_request && card.due_at === mark_.dueAt) {
      clear(id);
      return false;
    }
    return true;
  }

  return { mark, clear, isDismissed };
})();

const UI = (() => {
  const modalRoot = () => document.getElementById('modal-root');
  const toastRoot = () => document.getElementById('toast-root');

  /* --- Уведомления ------------------------------------------------------ */
  function toast(message, type = 'info') {
    const node = document.createElement('div');
    node.className = `toast${type === 'error' ? ' error' : ''}`;
    node.textContent = message;
    toastRoot().appendChild(node);
    setTimeout(() => node.remove(), 3200);
  }

  /* --- Базовое модальное окно ------------------------------------------
     Показывает разметку, возвращает объект с методом close(). Закрывается
     по Esc и по клику на подложку; фокус переводится внутрь окна.          */
  function openModal({ title, bodyHtml, onMount, wide = false }) {
    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.innerHTML = `
      <div class="modal${wide ? ' modal-wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <div class="modal-head"><h2>${esc(title)}</h2></div>
        <div class="modal-body">${bodyHtml}</div>
      </div>`;
    modalRoot().appendChild(overlay);

    const close = () => {
      document.removeEventListener('keydown', onKey);
      overlay.remove();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); close(); }
    };
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) close();
    });
    document.addEventListener('keydown', onKey);

    const api = { close, root: overlay };
    if (onMount) onMount(overlay, api);

    const focusable = overlay.querySelector('input, textarea, select, button');
    if (focusable) focusable.focus();
    return api;
  }

  /* --- Ввод одного значения (создание/переименование) ------------------- */
  function promptText({ title, label, value = '', submitLabel = 'Сохранить', placeholder = '', inputType = 'text' }) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      const modal = openModal({
        title,
        bodyHtml: `
          <form class="prompt-form">
            <div class="field">
              <label for="prompt-input">${esc(label)}</label>
              <input id="prompt-input" name="value" type="${inputType === 'password' ? 'password' : 'text'}" maxlength="120"
                     value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off">
              <div class="error" hidden></div>
            </div>
            <div class="modal-actions" style="padding:0">
              <button type="button" class="btn btn-ghost" data-act="cancel">Отмена</button>
              <button type="submit" class="btn btn-primary">${esc(submitLabel)}</button>
            </div>
          </form>`,
        onMount(overlay) {
          const form = overlay.querySelector('form');
          const input = overlay.querySelector('#prompt-input');
          const errorBox = overlay.querySelector('.error');

          overlay.querySelector('[data-act="cancel"]')
            .addEventListener('click', () => { modal.close(); finish(null); });

          form.addEventListener('submit', (e) => {
            e.preventDefault();
            const result = input.value.trim();
            if (!result) {
              errorBox.textContent = 'Введите название';
              errorBox.hidden = false;
              input.focus();
              return;
            }
            modal.close();
            finish(result);
          });

          input.addEventListener('input', () => { errorBox.hidden = true; });
        },
      });

      /* Esc/клик по подложке закрывают окно через openModal — ловим это
         через MutationObserver-подход проще: перехватываем снятие элемента. */
      const observer = new MutationObserver(() => {
        if (!document.body.contains(modal.root)) {
          observer.disconnect();
          finish(null);
        }
      });
      observer.observe(modalRoot(), { childList: true });
    });
  }

  /* --- Подтверждение действия (например, удаления) ---------------------- */
  function confirm({ title, message, confirmLabel = 'Удалить', danger = true }) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      const modal = openModal({
        title,
        bodyHtml: `
          <p style="margin:0 0 18px">${esc(message)}</p>
          <div class="modal-actions" style="padding:0">
            <button type="button" class="btn btn-ghost" data-act="cancel">Отмена</button>
            <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}"
                    data-act="ok">${esc(confirmLabel)}</button>
          </div>`,
        onMount(overlay) {
          overlay.querySelector('[data-act="cancel"]')
            .addEventListener('click', () => { modal.close(); finish(false); });
          overlay.querySelector('[data-act="ok"]')
            .addEventListener('click', () => { modal.close(); finish(true); });
        },
      });

      const observer = new MutationObserver(() => {
        if (!document.body.contains(modal.root)) {
          observer.disconnect();
          finish(false);
        }
      });
      observer.observe(modalRoot(), { childList: true });
    });
  }

  /* --- Контекстное меню (⋯) -------------------------------------------- */
  function openMenu(anchor, items) {
    document.querySelectorAll('.menu').forEach((m) => m.remove());

    const menu = document.createElement('div');
    menu.className = 'menu';
    menu.setAttribute('role', 'menu');
    items.forEach(({ label, danger, onSelect }) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.className = danger ? 'danger' : '';
      btn.addEventListener('click', () => {
        close();
        onSelect();
      });
      menu.appendChild(btn);
    });

    /* Меню позиционируется внутри карточки (родитель имеет position:relative). */
    anchor.parentElement.appendChild(menu);
    anchor.setAttribute('aria-expanded', 'true');

    const close = () => {
      document.removeEventListener('mousedown', onOutside, true);
      document.removeEventListener('keydown', onKey, true);
      menu.remove();
      anchor.setAttribute('aria-expanded', 'false');
    };
    const onOutside = (e) => {
      if (!menu.contains(e.target) && e.target !== anchor) close();
    };
    const onKey = (e) => { if (e.key === 'Escape') close(); };

    setTimeout(() => {
      document.addEventListener('mousedown', onOutside, true);
      document.addEventListener('keydown', onKey, true);
    }, 0);

    menu.querySelector('button')?.focus();
    return close;
  }

  return { toast, openModal, promptText, confirm, openMenu };
})();
