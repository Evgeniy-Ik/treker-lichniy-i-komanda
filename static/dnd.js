/* =========================================================================
   dnd.js — перетаскивание карточек и колонок.

   Реализация на Pointer Events, а не на HTML5 drag&drop: нативный DnD
   не работает на сенсорных экранах. Один и тот же код едет и мышью,
   и пальцем.

   Как это устроено:
     1. pointerdown запоминает элемент и координаты («ожидание»);
     2. после порога движения (мышь) или долгого нажатия (палец)
        создаётся «призрак» — копия элемента, которая едет за курсором;
     3. оригинал становится пунктирной заглушкой и физически переставляется
        в DOM — так видно, куда карточка ляжет;
     4. при отпускании позиция читается из DOM и уходит на сервер одним
        запросом; при ошибке доска перечитывается.
   ========================================================================= */

const DnD = (() => {
  /* Клик, произошедший сразу после перетаскивания, не должен открывать
     карточку. Гасим его на фазе захвата в течение короткого окна. */
  let guardUntil = 0;
  window.addEventListener('click', (e) => {
    if (Date.now() < guardUntil) {
      e.stopPropagation();
      e.preventDefault();
      guardUntil = 0;
    }
  }, true);

  const SCROLL_EDGE = 70;   // зона авто-прокрутки у края, в px
  const SCROLL_STEP = 16;   // шаг авто-прокрутки за кадр

  function attach({ container, itemSelector, handleSelector, axis, ignore, handleForMouse, onDrop }) {
    let state = null;

    /* --- Нажатие -------------------------------------------------------- */
    function onPointerDown(e) {
      if (state) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      /* Нажатие внутри чужого перетаскиваемого элемента (например, колонка
         должна игнорировать клики по карточкам) — не наш элемент. */
      if (ignore && e.target.closest(ignore)) return;

      /* Опционально мышью тащим только за ручку (для колонок — за шапку),
         чтобы не воровать клики у кнопок внутри элемента. */
      if (handleForMouse && e.pointerType === 'mouse' && !e.target.closest(handleSelector)) return;

      const item = e.target.closest(itemSelector);
      if (!item || !container.contains(item)) return;

      const fromParentId = parent_id(item);

      state = {
        item,
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        startX: e.clientX,
        startY: e.clientY,
        x: e.clientX,
        y: e.clientY,
        active: false,
        moved: false,
        onHandle: !!e.target.closest(handleSelector),
        fromParentId,
        fromIndex: indexOfItem(item),
        toParentId: fromParentId,
        toIndex: indexOfItem(item),
        ghost: null,
        timer: null,
        raf: 0,
      };

      /* С пальца вне ручки тянем только после долгого нажатия (300 мс),
         чтобы жест «скролл» работал как раньше. */
      if (state.pointerType !== 'mouse' && !state.onHandle) {
        state.timer = setTimeout(() => {
          if (state && !state.active && !state.moved) activate();
        }, 300);
      }

      window.addEventListener('pointermove', onPointerMove, { passive: false });
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', cancel);
      document.addEventListener('touchmove', onTouchMove, { passive: false });
    }

    /* Прокрутку страницы блокируем только когда элемент уже тащится. */
    function onTouchMove(e) {
      if (state && state.active) e.preventDefault();
    }

    /* --- Движение ------------------------------------------------------- */
    function onPointerMove(e) {
      if (!state || e.pointerId !== state.pointerId) return;
      state.x = e.clientX;
      state.y = e.clientY;

      if (!state.active) {
        const dist = Math.hypot(state.x - state.startX, state.y - state.startY);
        if (state.pointerType === 'mouse') {
          if (dist > 6) activate();
        } else if (state.onHandle) {
          /* Ручка сделана для перетаскивания (touch-action: none) —
             тянем сразу, без долгого нажатия. */
          if (dist > 4) activate();
        } else if (dist > 12) {
          state.moved = true;          // палец ушёл в скролл — жест отменяем
          cancel();
        }
        return;
      }

      if (e.cancelable) e.preventDefault();
      moveGhost();
      retarget();
      scheduleScroll();
    }

    function onPointerUp(e) {
      if (!state || e.pointerId !== state.pointerId) return;
      if (state.active) {
        finish();
      } else {
        cleanup();
      }
    }

    function cancel() {
      if (!state) return;
      /* Жест прерван системой (например, жестом «назад»): если элемент уже
         был переставлен — сохраняем его новое место, иначе просто выходим. */
      if (state.active) finish();
      else cleanup();
    }

    /* --- Активация ------------------------------------------------------ */
    function activate() {
      if (!state || state.active) return;
      state.active = true;
      clearTimeout(state.timer);

      const rect = state.item.getBoundingClientRect();
      state.ghost = state.item.cloneNode(true);
      state.ghost.classList.add('drag-ghost');
      state.ghost.classList.remove('is-placeholder');
      state.ghost.style.width = `${rect.width}px`;
      state.ghost.style.height = `${rect.height}px`;
      document.body.appendChild(state.ghost);

      /* Смещение считаем от текущей позиции указателя, чтобы призрак
         не «прыгал» относительно пальца после порога движения. */
      state.offsetX = state.x - rect.left;
      state.offsetY = state.y - rect.top;
      state.item.classList.add('is-placeholder');
      moveGhost();
      scheduleScroll();

      if (navigator.vibrate && navigator.userActivation?.hasBeenActive) {
        try { navigator.vibrate(10); } catch { /* нет вибромотора */ }
      }
    }

    function moveGhost() {
      if (!state.ghost) return;
      state.ghost.style.left = `${state.x - state.offsetX}px`;
      state.ghost.style.top = `${state.y - state.offsetY}px`;
    }

    /* --- Куда положим ---------------------------------------------------- */
    function parent_id(item) {
      const zone = item.closest('[data-dropzone]');
      return zone ? zone.dataset.dropzone : null;
    }

    function indexOfItem(item) {
      const parent = item.parentElement;
      if (!parent) return 0;
      return [...parent.children].filter((n) => n.matches && n.matches(itemSelector)).indexOf(item);
    }

    function retarget() {
      const under = document.elementFromPoint(state.x, state.y);
      if (!under) return;

      if (axis === 'x') {
        /* Колонки: вставляем до/после колонки, над которой курсор. */
        const columns = [...container.children].filter((n) => n.classList.contains('column'));
        const target = under.closest('.column');
        const addBtn = container.querySelector('.column-add');
        if (target && target !== state.item) {
          const r = target.getBoundingClientRect();
          const after = state.x > r.left + r.width / 2;
          container.insertBefore(state.item, after ? target.nextElementSibling : target);
        } else if (!target && under.closest('#board-columns')) {
          container.insertBefore(state.item, addBtn);
        }
        state.toIndex = indexOfItem(state.item);
        return;
      }

      /* Карточки: ищем колонку под курсором и позицию внутри неё. */
      const zone = under.closest('[data-dropzone]');
      if (!zone) return;

      const cards = [...zone.querySelectorAll('.card')].filter((c) => c !== state.item);
      let index = cards.length;
      for (let i = 0; i < cards.length; i++) {
        const r = cards[i].getBoundingClientRect();
        if (state.y < r.top + r.height / 2) { index = i; break; }
      }
      const ref = cards[index] || null;
      if (state.item.parentElement !== zone || state.item.nextElementSibling !== ref) {
        zone.insertBefore(state.item, ref);
      }
      state.toParentId = zone.dataset.dropzone;
      state.toIndex = index;
    }

    /* --- Автопрокрутка во время перетаскивания -------------------------- */
    function scheduleScroll() {
      if (state.raf) return;
      const step = () => {
        if (!state || !state.active) { if (state) state.raf = 0; return; }
        let scrolled = false;

        const scroller = container.closest('.board-scroll');
        if (scroller) {
          const r = scroller.getBoundingClientRect();
          if (state.x < r.left + SCROLL_EDGE) { scroller.scrollLeft -= SCROLL_STEP; scrolled = true; }
          else if (state.x > r.right - SCROLL_EDGE) { scroller.scrollLeft += SCROLL_STEP; scrolled = true; }
        }

        if (axis !== 'x') {
          const zone = state.item.closest('[data-dropzone]');
          if (zone) {
            const r = zone.getBoundingClientRect();
            if (state.y < r.top + 48) { zone.scrollTop -= SCROLL_STEP; scrolled = true; }
            else if (state.y > r.bottom - 48) { zone.scrollTop += SCROLL_STEP; scrolled = true; }
          }
        }

        if (scrolled) retarget();
        state.raf = scrolled ? requestAnimationFrame(step) : 0;
      };
      state.raf = requestAnimationFrame(step);
    }

    /* --- Завершение ------------------------------------------------------ */
    function finish() {
      const info = {
        itemId: state.item.dataset.card || state.item.dataset.column,
        fromParentId: state.fromParentId,
        toParentId: state.toParentId,
        fromIndex: state.fromIndex,
        toIndex: state.toIndex,
      };
      const changed = info.fromParentId !== info.toParentId || info.fromIndex !== info.toIndex;

      removeGhost();
      state.item.classList.remove('is-placeholder');
      guardUntil = Date.now() + 300;
      cleanup();

      if (changed && onDrop) onDrop(info);
    }

    function removeGhost() {
      if (state && state.ghost) { state.ghost.remove(); state.ghost = null; }
    }

    function cleanup() {
      if (!state) return;
      clearTimeout(state.timer);
      if (state.raf) cancelAnimationFrame(state.raf);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', cancel);
      document.removeEventListener('touchmove', onTouchMove);
      state = null;
    }

    container.addEventListener('pointerdown', onPointerDown);
  }

  return { attach };
})();
