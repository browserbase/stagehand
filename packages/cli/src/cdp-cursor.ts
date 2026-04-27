/** Port of Page.ensureCursorScript() for __v3Cursor (browse cursor command). */
export const CURSOR_OVERLAY_SCRIPT = `(() => {
  const ID = '__v3_cursor_overlay__';
  const state = { el: null, last: null };
  try {
    if (!window.__v3Cursor || !window.__v3Cursor.__installed) {
      const api = {
        __installed: false,
        move(x, y) {
          if (state.el) {
            state.el.style.left = Math.max(0, x) + 'px';
            state.el.style.top = Math.max(0, y) + 'px';
          } else {
            state.last = [x, y];
          }
        },
        show() { if (state.el) state.el.style.display = 'block'; },
        hide() { if (state.el) state.el.style.display = 'none'; },
      };
      window.__v3Cursor = api;
    }
  } catch (e) {}

  function install() {
    try {
      if (state.el) return;
      let el = document.getElementById(ID);
      if (!el) {
        const root = document.documentElement || document.body || document.head;
        if (!root) { setTimeout(install, 50); return; }
        el = document.createElement('div');
        el.id = ID;
        el.style.position = 'fixed';
        el.style.left = '0px';
        el.style.top = '0px';
        el.style.width = '16px';
        el.style.height = '24px';
        el.style.zIndex = '2147483647';
        el.style.pointerEvents = 'none';
        el.style.userSelect = 'none';
        el.style.mixBlendMode = 'normal';
        el.style.contain = 'layout style paint';
        el.style.willChange = 'transform,left,top';
        el.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="24" viewBox="0 0 16 24"><path d="M1 0 L1 22 L6 14 L15 14 Z" fill="black" stroke="white" stroke-width="0.7"/></svg>';
        root.appendChild(el);
      }
      state.el = el;
      try { window.__v3Cursor.__installed = true; } catch (e) {}
      if (state.last) {
        window.__v3Cursor.move(state.last[0], state.last[1]);
        state.last = null;
      }
    } catch (e) {}
  }

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    install();
  } else {
    document.addEventListener('DOMContentLoaded', install, { once: true });
    setTimeout(install, 100);
  }
})();`;
