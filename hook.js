// Runs inside the game page (before the game starts). Records the text the game.
// draws on canvases so the extension can read letters that are otherwise just pixels.
(() => {
  if (window.__atHooked) return;
  window.__atHooked = true;
  const log = (window.__atText = []);   // single characters, in drawing order
  const any = (window.__atAny = []);    // any text drawn (for diagnosis)
  window.__atCalls = 0;

  const wrap = (proto, name) => {
    if (!proto || typeof proto[name] !== 'function') return;
    const orig = proto[name];
    proto[name] = function (text, ...rest) {
      try {
        const s = String(text);
        const cv = this.canvas;
        const size = cv ? cv.width + 'x' + cv.height : '';
        window.__atCalls++;
        any.push(s.slice(0, 12) + '@' + size);
        if (any.length > 12) any.shift();
        if (s.trim().length === 1) {
          log.push({ t: performance.now(), s: s.trim(), c: size });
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
