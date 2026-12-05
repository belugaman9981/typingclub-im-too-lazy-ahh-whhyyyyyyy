// Runs inside the game page (before the game starts) and records every
// single character the game draws with canvas text, so the extension can read it.
(() => {
  if (window.__atHooked) return;
  window.__atHooked = true;
  const log = (window.__atText = []);

  const wrap = (proto, name) => {
    if (!proto || typeof proto[name] !== 'function') return;
    const orig = proto[name];
    proto[name] = function (text, ...rest) {
      try {
        const s = String(text);
        if (s.trim().length === 1) {
          log.push({ t: performance.now(), s: s.trim() });
          if (log.length > 300) log.shift();
        }
      } catch (e) {}
      return orig.call(this, text, ...rest);
    };
  };

  for (const C of [window.CanvasRenderingContext2D, window.OffscreenCanvasRenderingContext2D]) {
    if (C) { wrap(C.prototype, 'fillText'); wrap(C.prototype, 'strokeText'); }
  }
})();