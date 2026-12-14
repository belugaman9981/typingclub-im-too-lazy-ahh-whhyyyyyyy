// ---- Settings you can tweak ----           
const WPM = 150;                // fallback pace, only used when the page shows no clear acknowledgement
const ACK_MS = 450;             // how long to wait for the page to confirm a key landed
const STABLE_MS = 40;           // pause before the double-check read (colour-sampled keys only)
const JITTER = 0.12;            // 0 = robotic, 0.5 = +/-50% random delay (fallback pace only)
const MISTAKE_EVERY_WORDS = 0;  // 0 = never type a wrong key on purpose
const MISTAKE_WORD_SPREAD = 5;  // randomize the interval by +/- this many words
const START_DELAY_MS = 400;     // wait after clicking before typing starts
const FIRST_CONTACT_REPLAY_MS = 8000;  // games that draw letters as they spawn: on start, also type letters drawn this recently
const GAME_RETRY_MS = 2500;      // games: if no new letter is drawn for this long, type the last letter again (same letter twice in a row is never redrawn). 0 = off
const GAME_MAX_RETRIES = 12;    // max retries in a row
const ALLOW_BLIND_ENTER = false;  // true = also press Enter blindly when stuck (this is what caused random Enters)
const PRESS_ENTER_WHEN_DONE = true; // press Enter when the page says "press Enter", or when everything is typed and there's nothing else to do
const AUTO_CONTINUE = true;     // when there is nothing to type, click Continue / Next / Start-style buttons and keep going
const IDLE_STOP_MS = 45000;     // (auto mode) stop after this long with nothing to type and no button to click
const MAX_RUN_MINUTES = 30;     // (auto mode) hard stop so it can never run forever
const GIVE_UP_AFTER_MS = 8000;  // stop if no highlighted key is seen for this long
// --------------------------------

const running = new Set();
const detachReasons = new Map();
chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId !== undefined) detachReasons.set(source.tabId, reason);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ===== functions that run INSIDE the page (every frame) =====

// Finds the highlighted (blue) key on the on-screen keyboard = next key to press.
// Red keys are error markers and are ignored.
function readState() {
  const stats = {
    url: location.href.slice(0, 70),
    singles: 0, highlighted: 0, red: 0, green: 0, cards: 0,
    canvases: document.querySelectorAll('canvas').length,
    iframes: document.querySelectorAll('iframe').length,
  };
  try {
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const text = (el) => (el.textContent || '').trim();
    const parse = (c) => {
      const m = (c || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null;
    };
    const hsl = ({ r, g, b }) => {
      r /= 255; g /= 255; b /= 255;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
      let h = 0, s = 0;
      if (mx !== mn) {
        const d = mx - mn;
        s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
        if (mx === r) h = (g - b) / d + (g < b ? 6 : 0);
        else if (mx === g) h = (b - r) / d + 2;
        else h = (r - g) / d + 4;
        h *= 60;
      }
      return { h, s, l };
    };
    const kind = (c) => {
      const p = parse(c);
      if (!p || p.a < 0.3) return null;
      const { h, s, l } = hsl(p);
      const isGreen = h >= 85 && h <= 170;
      if (s < 0.3 || l < 0.25 || l > (isGreen ? 0.97 : 0.92)) return null;
      if (h >= 185 && h <= 265) return 'blue';
      if (isGreen) return 'green';
      if (h <= 20 || h >= 335) return 'red';
      return null;
    };
    const addKinds = (el, set) => {
      const cs = getComputedStyle(el);
      for (const c of [cs.backgroundColor, cs.fill]) {
        const k = kind(c);
        if (!k) continue;
        set.add(k);
        if (k === 'blue') {
          const q = parse(c);
          set.strength = Math.max(set.strength || 0, q.a * (Math.max(q.r, q.g, q.b) - Math.min(q.r, q.g, q.b)));
        }
      }
    };
    // colours on the element, its parents, and everything painted under its centre
    const kindsFor = (el) => {
      const set = new Set();
      let n = el;
      for (let i = 0; i < 4 && n && n !== document.body; i++, n = n.parentElement) addKinds(n, set);
      const r = el.getBoundingClientRect();
      const stack = document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2) || [];
      for (const e of stack.slice(0, 8)) {
        if (e === document.documentElement || e === document.body) continue;
        const er = e.getBoundingClientRect();
        // a round glow/ripple around a pressed key (a circle bigger than a key) is not the lit key
        if (Math.abs(er.width - er.height) < 6 && er.width > 75) continue;
        addKinds(e, set);
      }
      return set;
    };
    const area = (el) => { const r = el.getBoundingClientRect(); return r.width * r.height; };

    // ---- EdClub "boxed" lessons: read the lesson text itself (spaces are blank boxes) ----
    // Done first: it is a plain DOM read (exact, no colour guessing) and it lets us skip the
    // expensive scan of every element on the page when the lesson exposes its text.
    let bx = null, boxedLines = 0;
    try {
      const lines = [...document.querySelectorAll('.boxed-line')]
        .filter((l) => parseFloat(getComputedStyle(l).opacity) > 0.5 && l.querySelector('.boxed-char'));
      boxedLines = lines.length;
      for (const line of lines) {
        const boxes = [...line.querySelectorAll('.boxed-char')];
        const chars = boxes.map((b) => { const t = (b.textContent || '').replace(/\u00a0/g, ' '); return t.trim() === '' ? ' ' : t.trim(); });
        // typed boxes have a green (correct) or pink (wrong) background; untyped boxes are white.
        // The cursor is only an underline, so the next character is the first box that is not typed.
        const typedKind = (b) => {
          const sp = b.parentElement;
          return kind(getComputedStyle(sp || b).backgroundColor) || kind(getComputedStyle(b).backgroundColor);
        };
        let cur = -1, typed = 0, reds = 0;
        for (let i = 0; i < boxes.length; i++) {
          const k = typedKind(boxes[i]);
          if (k === 'green' || k === 'red') { typed++; if (k === 'red') reds++; }
          else if (cur < 0) cur = i;
        }
        if (cur < 0) continue;          // this line is finished: the next visible line is the active one
        bx = {
          ch: chars[cur], cur, total: boxes.length, typed, reds,
          preview: chars.map((c, i) => (i === cur ? '[' + (c === ' ' ? '_' : c) + ']' : c === ' ' ? '_' : c)).join('').slice(0, 40),
        };
        break;
      }
    } catch (e) { stats.boxErr = String(e).slice(0, 80); }

    if (bx) {
      stats.singles = bx.total;      // keeps the per-frame cache in poll() working
      stats.green = bx.typed;
      stats.red = bx.reds;
      stats.chars = bx.ch === ' ' ? '(space)' : bx.ch;
      stats.box = bx.preview + ' untypedFrom=' + bx.cur + '/' + bx.total;
      return { ch: bx.ch, strength: 100, certain: true, stats };
    }
    if (boxedLines) {
      // every visible line is complete, so the lesson is over: do not fall back to colour guessing
      stats.singles = 1;
      return { ch: null, strength: 0, certain: false, stats };
    }

    const leaves = [...document.querySelectorAll('*')].filter((el) => el.children.length === 0 && vis(el));
    const singles = leaves.filter((el) => text(el).length === 1);
    stats.singles = singles.length;

    // the key cap = highest ancestor that still holds at most 2 single-char labels
    const capOf = (el) => {
      let best = el, n = el.parentElement;
      for (let i = 0; i < 4 && n && n !== document.body; i++, n = n.parentElement) {
        if (singles.filter((s) => n.contains(s)).length <= 2) best = n; else break;
      }
      return best;
    };

    let shift = false, wantSpace = false, wantEnter = false, wantTab = false;
    const spec = {};   // lit special keys -> how strongly lit
    for (const el of leaves) {
      const t = text(el).toLowerCase();
      if (t === 'shift' || t === 'space' || t === 'enter' || t === 'tab') {
        const k = kindsFor(el);
        if (!k.has('blue')) continue;
        spec[t] = Math.max(spec[t] || 0, k.strength || 0);
        if (t === 'tab') wantTab = true;
        if (t === 'shift') shift = true;
        if (t === 'space') wantSpace = true;
        if (t === 'enter') wantEnter = true;
      }
    }
    // Many keyboards draw the spacebar with no "space" text: find it as a wide, empty key
    if (!spec.space) {
      let bestSp = null;
      for (const el of document.querySelectorAll('*')) {
        // never mistake a text input / editable area for the spacebar
        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable) continue;
        if ((el.textContent || '').trim() !== '') continue;
        const r = el.getBoundingClientRect();
        if (r.width < 120 || r.height < 20 || r.height > 120 || r.width / r.height < 4) continue;
        if (!vis(el)) continue;
        if (!bestSp || r.width * r.height < bestSp.a) bestSp = { el, a: r.width * r.height };
      }
      if (bestSp) {
        const k = kindsFor(bestSp.el);
        if (k.has('blue')) { spec.space = k.strength || 0; wantSpace = true; }
      }
    }
    const specList = [['space', ' '], ['enter', '\n'], ['tab', '\t']].map(([k, c]) => [spec[k] || 0, c]).sort((a, b) => b[0] - a[0]);
    const specS = specList[0][0], specCh = specList[0][1];
    stats.special = Object.keys(spec).map((k) => k + ':' + Math.round(spec[k])).join(',');

    let hits = [];
    for (const el of singles) {
      const k = kindsFor(el);
      if (k.has('green')) stats.green++;
      if (k.has('red')) { stats.red++; continue; }
      if (k.has('blue')) hits.push({ el, box: capOf(el), strength: k.strength || 0 });
    }

    stats.highlighted = hits.length;
    stats.lit = hits.slice(0, 6).map((h) => text(h.el) + ':' + Math.round(h.strength));

    // Card rows (big square cards above the keyboard): the next char is on the first card not yet green.
    // A blank card is a space, so read the whole row, not only the cards that show a visible character.
    const cards = singles
      .filter((el) => { const r = capOf(el).getBoundingClientRect(); return r.width >= 55 && r.height >= 55; })
      .sort((a, b) => {
        const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
        return Math.round(ra.top / 40) - Math.round(rb.top / 40) || ra.left - rb.left;
      });
    stats.cards = cards.length;

    let rowCards = null;
    if (cards.length >= 3) {
      const cap0 = capOf(cards[0]);
      const w0 = cap0.getBoundingClientRect().width;
      const row = cap0.parentElement;
      if (row) {
        const kids = [...row.children].filter((k) => {
          const r = k.getBoundingClientRect();
          return r.width >= 55 && r.height >= 55 && Math.abs(r.width - w0) < w0 * 0.25;
        });
        if (kids.length >= cards.length) rowCards = kids;
      }
    }
    if (rowCards) {
      stats.green = rowCards.filter((c) => kindsFor(c).has('green')).length;
      stats.red = Math.max(stats.red, rowCards.filter((c) => kindsFor(c).has('red')).length);
      stats.blanks = rowCards.filter((c) => (c.textContent || '').trim() === '').length;
    }

    let ch = null, certain = false;
    if (cards.length >= 3) {
      const list = rowCards || cards;
      const next = list.find((el) => !kindsFor(el).has('green'));
      if (next && !kindsFor(next).has('red')) {      // a red card = a mistake is pending: don't type blindly
        let c = (next.textContent || '').trim();
        if (rowCards) {
          if (c === '') c = ' ';                                   // blank card = space
          else if (/^(space|\u2423|\u23b5|\u2420)$/i.test(c)) c = ' ';
          else if (c.length !== 1) c = null;
        }
        if (c != null) {
          const tx = getComputedStyle(next).textTransform;
          if (tx === 'uppercase') c = c.toUpperCase(); else if (tx === 'lowercase') c = c.toLowerCase();
          ch = c;
          certain = true;                // read straight from the lesson's own DOM
          stats.strength = 100;
          stats.chars = c === ' ' ? '(space)' : c;
        }
      }
    } else if (hits.length) {
      const maxS = Math.max(...hits.map((h) => h.strength));
      stats.strength = Math.round(maxS);
      if (maxS >= 60) {                       // ignore keys that are only faintly lit (mid-fade)
        const strong = hits.filter((h) => h.strength >= maxS * 0.85);
        const SH = { '!':'1','@':'2','#':'3','$':'4','%':'5','^':'6','&':'7','*':'8','(':'9',')':'0',
          '_':'-','+':'=','{':'[','}':']','|':'\\',':':';','"':"'",'<':',','>':'.','?':'/','~':'`' };
        const norm = (c) => (/[a-z]/i.test(c) ? c.toLowerCase() : c);
        const uniq = [...new Set(strong.map((h) => norm(text(h.el))))];
        stats.chars = uniq.join('').slice(0, 12);
        // two-label keys light up together: choose by meaning
        const usable = uniq.filter((c) =>
          shift ? !uniq.some((x) => SH[x] === c)
                : !(SH[c] && uniq.includes(SH[c])));
        if (usable.length === 1) {            // anything ambiguous -> type nothing, look again
          ch = usable[0];
          if (shift && /[a-z]/.test(ch)) ch = ch.toUpperCase();
          certain = maxS >= 90;               // a strong, single lit key is a reliable read
        }
      }
      // a special key (space/enter/tab) must be clearly the lit one to beat a letter;
      // a near-tie means "not sure", so type nothing and look again
      if (specS >= 60 && (maxS < 60 || specS > maxS * 1.6)) { ch = specCh; certain = specS >= 90; stats.strength = Math.round(specS); }
      else if (specS >= 60 && specS >= maxS * 0.85) ch = null;
    } else if (wantSpace && (spec.space || 0) >= 60) ch = ' ';
    else if (wantEnter) ch = '\n';
    else if (wantTab) ch = '\t';

    return { ch, strength: stats.strength || 0, certain, stats };
  } catch (e) {
    stats.error = String(e);
    return { ch: null, strength: 0, certain: false, stats };
  }
}

// Where to click so the lesson (maybe an iframe) gets keyboard focus.
function focusPoint() {
  let best = null, bestArea = 0;
  for (const f of document.querySelectorAll('iframe')) {
    const r = f.getBoundingClientRect();
    const a = r.width * r.height;
    if (a > bestArea) { bestArea = a; best = r; }
  }
  if (best && bestArea > 40000) {
    return { x: best.left + best.width / 2, y: best.top + Math.min(best.height / 2, 200) };
  }
  return { x: innerWidth / 2, y: innerHeight / 3 };
}


// Describes the markup around the letter "a" so the highlight can be identified.
function dumpDom() {
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const leaves = [...document.querySelectorAll('*')].filter(
    (el) => el.children.length === 0 && vis(el) && (el.textContent || '').trim().toLowerCase() === 'a');
  if (!leaves.length) return null;
  const out = [location.hostname + ': ' + leaves.length + ' element(s) with text "a"'];
  leaves.slice(0, 4).forEach((el, k) => {
    let n = el;
    for (let i = 0; i < 5 && n && n !== document.body; i++, n = n.parentElement) {
      const cs = getComputedStyle(n), r = n.getBoundingClientRect();
      out.push('#' + k + ' L' + i + ' <' + n.tagName.toLowerCase() + ' class="' + String(n.getAttribute('class') || '').slice(0, 50) +
        '"> bg=' + cs.backgroundColor + ' img=' + (cs.backgroundImage === 'none' ? '-' : cs.backgroundImage.slice(0, 40)) +
        ' shadow=' + (cs.boxShadow === 'none' ? '-' : cs.boxShadow.slice(0, 40)) + ' op=' + cs.opacity +
        ' pos=' + Math.round(r.left) + ',' + Math.round(r.top));
    }
  });
  return out.join('\n');
}

// Describes how a game frame is built (canvas? engine globals? text?).
function gameProbe() {
  const out = { url: location.href.slice(0, 60) };
  out.canvases = [...document.querySelectorAll('canvas')].map((c) => c.width + 'x' + c.height).slice(0, 3);
  out.imgs = document.images.length;
  out.svgs = document.querySelectorAll('svg').length;
  out.elements = document.querySelectorAll('*').length;
  let shadows = 0;
  for (const el of document.querySelectorAll('*')) if (el.shadowRoot) shadows++;
  out.shadows = shadows;
  out.text = ((document.body && document.body.innerText) || '').replace(/\s+/g, ' ').slice(0, 60);
  out.globals = ['Phaser', 'PIXI', 'createjs', 'game', 'Game', 'cc', 'THREE', 'BABYLON', 'Howl', 'jQuery']
    .filter((k) => { try { return typeof window[k] !== 'undefined'; } catch (e) { return false; } });
  out.hooked = !!window.__atHooked;
  out.logged = (window.__atText || []).length;
  out.last = (window.__atText || []).slice(-6).map((e) => e.s + '@' + e.c).join(' ');
  out.calls = window.__atCalls || 0;
  out.ctx = [...document.querySelectorAll('canvas')].slice(0, 2).map((c) => {
    try { return c.getContext('2d') ? '2d' : c.getContext('webgl2') ? 'webgl2' : c.getContext('webgl') ? 'webgl' : '?'; }
    catch (e) { return '?'; }
  });
  out.recent = (window.__atAny || []).slice(-6).join(' ');
  return out;
}

// Runs in the game's own JS world: returns letters drawn since sinceT.
function readGameLog(sinceT) {
  const log = window.__atText;
  if (!log) return { hooked: false, entries: [], now: 0 };
  return { hooked: true, now: performance.now(), entries: log.filter((e) => e.t > sinceT) };
}

function showHud(msg) {
  const old = document.getElementById('__at_toast');
  if (old) old.remove();
  const d = document.createElement('div');
  d.id = '__at_toast';
  d.style.cssText = 'position:fixed;left:12px;top:70px;z-index:2147483647;max-width:760px;pointer-events:none;opacity:.9;' +
    'background:#111;color:#0f0;font:12px/1.4 monospace;padding:10px 12px;border-radius:6px;white-space:pre-wrap;';
  d.textContent = msg;
  document.documentElement.appendChild(d);
  setTimeout(() => d.remove(), 6000);
}

// Runs in a frame: clicks a visible "continue"-style button, returns its label (or null).
function clickContinue() {
  const OK = /^(continue|next|next lesson|next step|next activity|start|start lesson|begin|play|play game|let'?s go|go|ok|okay|done|finish|got it|i'?m ready|ready)\W*$/i;
  const nodes = [...document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]')];
  for (const el of nodes) {
    const r = el.getBoundingClientRect();
    if (r.width < 20 || r.height < 16 || r.bottom < 0 || r.top > innerHeight) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
    const label = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim();
    if (!label || label.length > 24 || !OK.test(label)) continue;
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (top && !el.contains(top) && !top.contains(el)) continue;   // covered by something else
    el.click();
    return label;
  }
  return null;
}

// Runs in a frame: true if visible text asks the user to press Enter (but not to restart/retry).
function wantsEnter() {
  const txt = ((document.body && document.body.innerText) || '').replace(/\s+/g, ' ');
  const m = txt.match(/press\s+(?:the\s+)?(?:enter|return)(?:\s+key)?(?:\s+to\s+([a-z ]{0,25}))?/i);
  if (!m) return false;
  return !/again|restart|retry|redo|replay|repeat/i.test(m[1] || '');
}

function installProbe() {
  if (window.__atProbe) { Object.assign(window.__atProbe, { n: 0, trusted: 0, last: '' }); return; }
  const p = (window.__atProbe = { n: 0, trusted: 0, last: '' });
  window.addEventListener('keydown', (e) => {
    p.n++; if (e.isTrusted) p.trusted++;
    const t = e.target || {};
    p.last = e.key + ' (keyCode ' + e.keyCode + ') -> ' + (t.tagName || '?') + (t.className ? '.' + String(t.className).slice(0, 40) : '');
  }, true);
}
function ensureProbe() { if (!window.__atProbe) installProbe(); }
function readProbe() {
  return window.__atProbe ? { n: window.__atProbe.n, trusted: window.__atProbe.trusted, last: window.__atProbe.last } : { n: 0, trusted: 0, last: '' };
}
function showToast(msg) {
  const old = document.getElementById('__at_toast');
  if (old) old.remove();
  const d = document.createElement('div');
  d.id = '__at_toast';
  d.style.cssText = 'position:fixed;left:12px;top:12px;z-index:2147483647;max-width:760px;max-height:70vh;overflow:auto;' +
    'background:#111;color:#0f0;font:12px/1.4 monospace;padding:10px 12px;border-radius:6px;white-space:pre-wrap;';
  d.textContent = msg;
  d.onclick = () => d.remove();
  document.documentElement.appendChild(d);
  setTimeout(() => d.remove(), 60000);
}

// ===== key sending (real key events via the debugger protocol) =====

const SHIFTED = { '!':'1','@':'2','#':'3','$':'4','%':'5','^':'6','&':'7','*':'8','(':'9',')':'0',
  '_':'-','+':'=','{':'[','}':']','|':'\\',':':';','"':"'",'<':',','>':'.','?':'/','~':'`' };
const VK = { ';':186,'=':187,',':188,'-':189,'.':190,'/':191,'`':192,'[':219,'\\':220,']':221,"'":222,' ':32 };
const CODE = { ' ':'Space',';':'Semicolon','=':'Equal',',':'Comma','-':'Minus','.':'Period',
  '/':'Slash','`':'Backquote','[':'BracketLeft','\\':'Backslash',']':'BracketRight',"'":'Quote' };
const NEARBY_KEYS = {
  q: 'wa', w: 'qeas', e: 'wrsd', r: 'etdf', t: 'ryfg', y: 'tugh', u: 'yihj', i: 'uojk', o: 'ipkl', p: 'ol',
  a: 'qwsz', s: 'awedxz', d: 'serfxc', f: 'drtgvc', g: 'ftyhbv', h: 'gyujnb', j: 'huikmn', k: 'jiolm', l: 'kop',
  z: 'asx', x: 'zscd', c: 'xdfv', b: 'vghn', v: 'cfgb', n: 'bhjm', m: 'njk',
};

function makeSubtleMistake(ch) {
  const lower = ch.toLowerCase();
  const choices = NEARBY_KEYS[lower];
  if (!choices) return ch;
  const wrong = choices[Math.floor(Math.random() * choices.length)];
  return ch === lower ? wrong : wrong.toUpperCase();
}

function nextMistakeWordTarget(words) {
  const low = Math.max(1, MISTAKE_EVERY_WORDS - MISTAKE_WORD_SPREAD);
  const high = MISTAKE_EVERY_WORDS + MISTAKE_WORD_SPREAD;
  return words + low + Math.floor(Math.random() * (high - low + 1));
}

function describe(ch) {
  let shift = false, base = ch;
  if (/[A-Z]/.test(ch)) { shift = true; base = ch.toLowerCase(); }
  else if (SHIFTED[ch]) { shift = true; base = SHIFTED[ch]; }
  let vk = 0, code = '';
  if (/[a-z]/.test(base)) { vk = base.toUpperCase().charCodeAt(0); code = 'Key' + base.toUpperCase(); }
  else if (/[0-9]/.test(base)) { vk = base.charCodeAt(0); code = 'Digit' + base; }
  else { vk = VK[base] || 0; code = CODE[base] || ''; }
  return { shift, vk, code };
}

const send = (target, method, params) => chrome.debugger.sendCommand(target, method, params);

async function sendChar(target, ch) {
  if (ch === '\t') {
    const base = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 };
    await send(target, 'Input.dispatchKeyEvent', { ...base, type: 'rawKeyDown' });
    await send(target, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
    return;
  }
  if (ch === '\n') {
    const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    await send(target, 'Input.dispatchKeyEvent', { ...base, type: 'keyDown', text: '\r' });
    await send(target, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
    return;
  }
  const { shift, vk, code } = describe(ch);
  const base = { key: ch, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: shift ? 8 : 0 };
  await send(target, 'Input.dispatchKeyEvent', { ...base, type: 'keyDown', text: ch, unmodifiedText: ch });
  await sleep(12);   // brief hold; the character is inserted on keyDown, so this stays short for speed
  await send(target, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
}


async function focusClick(target, tabId) {
  try {
    const [{ result: pt }] = await chrome.scripting.executeScript({ target: { tabId }, func: focusPoint });
    const m = { x: pt.x, y: pt.y, button: 'left', clickCount: 1 };
    await send(target, 'Input.dispatchMouseEvent', { ...m, type: 'mousePressed' });
    await send(target, 'Input.dispatchMouseEvent', { ...m, type: 'mouseReleased' });
  } catch (_) {}
}

// Runs fn; if the debugger got detached (e.g. page navigated), re-attach once and retry.
async function withReattach(target, tabId, fn) {
  try {
    return await fn();
  } catch (e) {
    const why = detachReasons.get(tabId);
    if (!/not attached|detached/i.test(String(e))) throw e;
    if (why === 'canceled_by_user') throw new Error('debugging was cancelled from the yellow banner (Cancel / X)');
    if (!running.has(tabId)) throw e;
    await chrome.debugger.attach(target, '1.3');
    detachReasons.delete(tabId);
    await send(target, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    await sleep(800);
    await focusClick(target, tabId);
    return await fn();
  }
}

// Runs func in every frame separately, so one frame that can't be injected doesn't break the rest.
async function injectEach(tabId, func, args, world) {
  let frames = [];
  try { frames = (await chrome.webNavigation.getAllFrames({ tabId })) || []; } catch (_) {}
  if (!frames.length) frames = [{ frameId: 0 }];
  const out = [];
  await Promise.all(frames.map(async (f) => {
    try {
      const opts = { target: { tabId, frameIds: [f.frameId] }, func, args: args || [] };
      if (world) opts.world = world;
      const [r] = await chrome.scripting.executeScript(opts);
      if (r) out.push(r);
    } catch (e) {
      out.push({ frameId: f.frameId, error: String(e).slice(0, 90) });
    }
  }));
  return out;
}


async function hud(tabId, typedLog, sent) {
  try {
    const res = await injectEach(tabId, gameProbe, [], 'MAIN');
    const lines = res
      .filter((r) => r.result && (r.result.canvases.length || r.result.calls))
      .map((r) => ' - ' + r.result.url.replace(/^https?:\/\//, '').slice(0, 40) +
        ' | canvas ' + JSON.stringify(r.result.canvases) + ' ' + JSON.stringify(r.result.ctx) + ' | hook ' + (r.result.hooked ? 'on' : 'OFF') +
        ' | text calls ' + r.result.calls + ' | letters ' + r.result.logged + ' | last ' + JSON.stringify(r.result.last));
    let keys = 'none';
    try {
      await injectEach(tabId, ensureProbe);
      const pr = await injectEach(tabId, readProbe);
      const got = pr.filter((r) => r.result && r.result.n > 0).map((r) =>
        'frame ' + r.frameId + ': ' + r.result.n + ' keys' + (r.result.last ? ' [' + r.result.last.slice(0, 40) + ']' : ''));
      if (got.length) keys = got.join(' ; ');
    } catch (_) {}
    const msg = 'Auto Typer LIVE  (keys sent: ' + sent + ')\nkeys received by page: ' + keys + '\ntyped: ' + JSON.stringify(typedLog.slice(-30)) + '\n' +
      (lines.join('\n') || ' (no canvas / hook output seen in any frame)');
    await chrome.scripting.executeScript({ target: { tabId }, func: showHud, args: [msg] });
  } catch (_) {}
}

const gameFrames = new Map();   // tabId -> { frameId, lastT } for frames where the hook sees letters
let lastGameScan = 0;

// Some games draw each letter twice in a row (e.g. letter + shadow). Detect that pattern:
// every run of the same character has an even length.
function pairsOk(list) {
  let i = 0;
  while (i < list.length) {
    let j = i;
    while (j < list.length && list[j].s === list[i].s) j++;
    if ((j - i) % 2) return false;
    i = j;
  }
  return true;
}
// Turn raw draw records into the letters to type.
function emitLetters(g, entries) {
  if (g.paired) {
    // whole level drawn up front, each letter twice in a row: take every second record
    const list = g.pend ? [g.pend, ...entries] : entries.slice();
    g.pend = list.length % 2 ? list.pop() : null;
    return list.filter((_, i) => i % 2 === 0);
  }
  // letters appear one at a time, but the game may draw the same letter several times
  // within a split second (shadow / outline / refresh): count those as one letter
  const out = [];
  for (const e of entries) {
    if (g.seenS === e.s && e.t - g.seenT < 400) { g.seenT = e.t; continue; }
    g.seenS = e.s; g.seenT = e.t;
    out.push(e);
  }
  return out;
}

// Returns the letters the game has drawn since we last looked.
async function pollGame(tabId) {
  let g = gameFrames.get(tabId);
  if (!g) {
    if (Date.now() - lastGameScan < 1500) return [];
    lastGameScan = Date.now();
    const res = await injectEach(tabId, readGameLog, [-1], 'MAIN');
    const hit = res
      .filter((r) => r.result && r.result.hooked && r.result.entries.length)
      .sort((x, y) => y.result.entries.length - x.result.entries.length)[0];
    if (!hit) return [];
    const all = hit.result.entries;
    // the most recent burst of drawing (gaps under 2s)
    let i = all.length - 1;
    while (i > 0 && all[i].t - all[i - 1].t < 2000) i--;
    const burst = all.slice(i);
    // A big burst = the whole level was drawn up front (balloons): type the full list in order.
    // Otherwise letters appear as they spawn: only replay the recent ones.
    let seed = burst.length >= 10
      ? burst
      : all.filter((e) => hit.result.now - e.t < FIRST_CONTACT_REPLAY_MS);
    if (!seed.length) seed = all.slice(-1);   // nothing recent: the letter waiting on screen is the last one drawn
    const g2 = { frameId: hit.frameId, lastT: all[all.length - 1].t, paired: seed.length >= 6 && pairsOk(seed), pend: null, seenS: null, seenT: -1e9 };
    gameFrames.set(tabId, g2);
    return emitLetters(g2, seed);
  }
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [g.frameId] }, func: readGameLog, args: [g.lastT], world: 'MAIN',
    });
    if (!r || !r.result || !r.result.hooked) { gameFrames.delete(tabId); return []; }
    const entries = r.result.entries;
    if (entries.length) g.lastT = entries[entries.length - 1].t;
    return emitLetters(g, entries);
  } catch (e) {
    gameFrames.delete(tabId);
    return [];
  }
}

const lessonFrames = new Map();   // tabId -> frameId of the lesson (so we read one frame, not all)
let pollMs = 0, pollN = 0;

async function poll(tabId) {
  const cached = lessonFrames.get(tabId);
  const target = cached !== undefined ? { tabId, frameIds: [cached] } : { tabId, allFrames: true };
  const t = Date.now();
  let res = [];
  try {
    res = cached !== undefined
      ? await chrome.scripting.executeScript({ target, func: readState })
      : (await injectEach(tabId, readState)).filter((r) => r.result);
  } catch (e) {
    lessonFrames.delete(tabId);
    return { ch: null, strength: 0, certain: false, stats: [{ error: String(e) }] };
  }
  pollMs += Date.now() - t; pollN++;
  const stats = res.map((r) => r.result && r.result.stats).filter(Boolean);
  // a frame holds the lesson if it has plenty of single characters, or if it exposes the
  // lesson text directly (a short boxed line can have only a handful of characters)
  const isLesson = (r) => !!(r && r.result && r.result.stats && (r.result.stats.singles > 20 || r.result.stats.box));
  if (cached === undefined) {
    const best = res
      .filter(isLesson)
      .sort((x, y) => y.result.stats.singles - x.result.stats.singles)[0];
    if (best) lessonFrames.set(tabId, best.frameId);
  } else if (!isLesson(res[0])) {
    lessonFrames.delete(tabId);      // lesson frame changed: search all frames next time
  }
  const hit = res.find((r) => r.result && r.result.ch);
  return {
    ch: hit ? hit.result.ch : null, strength: hit ? hit.strength : 0,
    certain: hit ? hit.result.certain === true : false, stats,
    green: Math.max(0, ...stats.map((x) => (x && x.green) || 0)),
    cards: Math.max(0, ...stats.map((x) => (x && x.cards) || 0)),
  };
}

// ===== main =====

chrome.action.onClicked.addListener(async (tab) => {
  const target = { tabId: tab.id };
  if (running.has(tab.id)) { running.delete(tab.id); return; } // second click = stop
  running.add(tab.id);
  try {
    chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#1b8a3a' });
    chrome.action.setBadgeText({ tabId: tab.id, text: 'ON' });
  } catch (_) {}

  let sent = 0, lastCh = '', reason = '', lastStats = [], typedLog = '';
  try {
    detachReasons.delete(tab.id);
    lessonFrames.delete(tab.id);
    gameFrames.delete(tab.id);
    lastGameScan = 0;
    pollMs = 0; pollN = 0;
    await chrome.debugger.attach(target, '1.3');
    await send(target, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    await sleep(START_DELAY_MS);

    try { await injectEach(tab.id, installProbe); } catch (_) {}

    // click the lesson area so it has focus
    try {
      const [{ result: pt }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: focusPoint });
      const m = { x: pt.x, y: pt.y, button: 'left', clickCount: 1 };
      await send(target, 'Input.dispatchMouseEvent', { ...m, type: 'mousePressed' });
      await send(target, 'Input.dispatchMouseEvent', { ...m, type: 'mouseReleased' });
    } catch (_) {}
    await sleep(300);

    const baseDelay = 60000 / (WPM * 5);
    const typingStart = Date.now();
    let lastFound = Date.now();
    let redStreak = 0;
    let redBase = null;   // red marks already on screen when we start (old mistakes) don't count
    let wordsTyped = 0;
    let nextMistakeWord = nextMistakeWordTarget(0);
    const mistakes = [];
    const typeExpectedChar = async (expected) => {
      let actual = expected;
      if (MISTAKE_EVERY_WORDS > 0 && wordsTyped >= nextMistakeWord && /[a-z]/i.test(expected)) {
        actual = makeSubtleMistake(expected);
        if (actual !== expected) {
          mistakes.push(expected + '>' + actual);
          nextMistakeWord = nextMistakeWordTarget(wordsTyped);
          redBase = null;   // accept the red mark caused by this intentional typo as the new baseline
        }
      }
      await withReattach(target, tab.id, () => sendChar(target, actual));
      sent++;
      lastTypeAt = Date.now();
      lastCh = actual;
      typedLog += actual;
      if (/[\s]/.test(expected)) wordsTyped++;
      return actual;
    };
    let lastHud = 0;
    let lastTypeAt = 0;
    let lastAck = true;   // did the page visibly confirm the last keypress?
    let lastGameCh = '', lastGameTypeAt = 0, retries = 0;
    const trace = [];   // what the page showed right after each of the first keys
    let greenSeen = false;
    const clickedLog = [];
    let lastClick = 0;
    // Click a Continue/Next/Start-style button if one is on screen. Returns true if one was clicked.
    const tryContinue = async () => {
      if (!AUTO_CONTINUE || Date.now() - lastClick < 2500) return false;
      lastClick = Date.now();
      const res = await injectEach(tab.id, clickContinue);
      const label = res.map((r) => r.result).filter(Boolean)[0];
      if (!label) return false;
      clickedLog.push(label);
      lastFound = Date.now();
      lessonFrames.delete(tab.id); gameFrames.delete(tab.id);   // the screen is about to change
      redBase = null; redStreak = 0;
      try { await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } }); } catch (_) {}
      await sleep(1500);
      return true;
    };
    // true while the lesson line still has untyped characters -> never press Enter then
    const lessonUnfinished = (stats) => (stats || []).some((s) => {
      const m = s && s.box && String(s.box).match(/untypedFrom=(\d+)\/(\d+)/);
      return m && +m[1] < +m[2];
    });
    let enterLog = 0, lastEnter = 0, blindEnters = 0;
    // Press Enter if the page asks for it; if blindOk, also a few blind presses when all done.
    const tryEnter = async (blindOk) => {
      if (!PRESS_ENTER_WHEN_DONE || Date.now() - lastEnter < 2500) return false;
      const res = await injectEach(tab.id, wantsEnter);
      const asked = res.some((r) => r.result === true);
      if (!asked && !(blindOk && blindEnters < 3)) return false;
      lastEnter = Date.now();
      if (!asked) blindEnters++;
      await withReattach(target, tab.id, () => sendChar(target, '\n'));
      enterLog++; typedLog += '\u23ce';
      lastFound = Date.now();
      lessonFrames.delete(tab.id); gameFrames.delete(tab.id);   // the screen may change
      redBase = null; redStreak = 0;
      await sleep(1200);
      return true;
    };
    try {
    while (running.has(tab.id)) {
      const t0 = Date.now();
      if (AUTO_CONTINUE && Date.now() - typingStart > MAX_RUN_MINUTES * 60000) { reason = 'time limit (' + MAX_RUN_MINUTES + ' min)'; break; }

      if (Date.now() - lastHud > 5000) { lastHud = Date.now(); await hud(tab.id, typedLog, sent); }

      // Games: type each letter the game draws (read via the canvas-text hook)
      const gameLetters = await pollGame(tab.id);
      if (gameLetters.length) {
        for (const e of gameLetters) {
          if (!running.has(tab.id)) break;
          await typeExpectedChar(e.s);
          lastFound = Date.now(); blindEnters = 0; lastGameCh = e.s; lastGameTypeAt = Date.now(); retries = 0;
          await sleep(baseDelay * (1 + (Math.random() * 2 - 1) * JITTER));
        }
        continue;
      }
      if (gameFrames.has(tab.id)) {            // game frame found: wait for the next letter
        if (await tryContinue()) continue;
        if (Date.now() - lastFound > 1500 && await tryEnter(false)) continue;
        const gg = gameFrames.get(tab.id);
        if (GAME_RETRY_MS > 0 && gg && !gg.paired && lastGameCh && retries < GAME_MAX_RETRIES &&
            Date.now() - lastGameTypeAt > GAME_RETRY_MS) {
          // unchanged text isn't redrawn, so the same letter twice in a row is invisible to the hook
          await typeExpectedChar(lastGameCh);
          lastGameTypeAt = Date.now(); lastFound = Date.now(); retries++;
          continue;
        }
        const gameIdle = AUTO_CONTINUE ? IDLE_STOP_MS : 30000;
        if (Date.now() - lastFound > gameIdle) { reason = 'no new letters from the game for ' + gameIdle / 1000 + 's'; break; }
        await sleep(30);
        continue;
      }

      const st = await poll(tab.id);
      lastStats = st.stats;
      const redNow = Math.max(0, ...st.stats.map((x) => (x && x.red) || 0));
      if (redBase === null || redNow < redBase) redBase = redNow;
      if (redNow > redBase) {
        if (++redStreak > 6) { reason = 'NEW red error marks appeared - stopped to protect the lesson'; break; }
        await sleep(250);
        continue;
      }
      redStreak = 0;
      if (!st.ch) {
        const idleFor = Date.now() - lastFound;
        if (idleFor > 1500 && await tryContinue()) continue;
        if (idleFor > 1500 && !lessonUnfinished(st.stats) && await tryEnter(ALLOW_BLIND_ENTER && ((st.cards || 0) >= 3 || idleFor > 4000))) continue;
        const idleLimit = AUTO_CONTINUE ? IDLE_STOP_MS : GIVE_UP_AFTER_MS;
        if (Date.now() - lastFound > idleLimit) { reason = 'nothing to type for ' + idleLimit / 1000 + 's (and no Continue/Next button found)'; break; }
        // something is lit but not decidable yet (mid-fade): look again quickly instead of idling
        const busy = st.stats.some((s) => s && (s.highlighted || 0) > 0);
        await sleep(busy ? 40 : 250);
        continue;
      }
      lastFound = Date.now();
      // Only the colour-sampled keyboard needs a stability re-read: reads that come from the
      // lesson's own DOM (text boxes, card rows) are already unambiguous.
      let ch = st.ch;
      if (!st.certain) {
        await sleep(STABLE_MS);
        const st2 = await poll(tab.id);
        // skip if the key changed or its brightness is still changing (mid-fade)
        if (st2.ch !== st.ch || Math.abs(st2.strength - st.strength) > 0.04 * Math.max(st.strength, 1)) continue;
        ch = st2.ch;
      }
      const g0 = st.green || 0;
      const rd0 = Math.max(0, ...st.stats.map((x) => (x && x.red) || 0));
      const isSpace = ch === ' ' || ch === '\n' || ch === '\t';
      // A space (and most games) never turn anything green, so only the lit key moving away can
      // confirm those; a lesson with a card row confirms every character by colour.
      const ackCap = isSpace ? 200 : (st.cards >= 3 || st.certain ? ACK_MS : 150);

      // Reading the same character again while the page never confirmed the previous one is
      // almost always the same highlight still lit (the spacebar is the worst offender). Wait
      // instead of sending it twice; a real repeat is still typed once the window expires.
      if (ch === lastCh && !lastAck && Date.now() - lastTypeAt < Math.max(400, ackCap + 120)) {
        await sleep(60);
        continue;
      }

      await typeExpectedChar(ch);
      blindEnters = 0;

      // Wait for the page to acknowledge the key before reading again: this is what keeps it
      // from racing ahead and typing the next character against the wrong position.
      const tAck = Date.now();
      let acked = false, p = null, redP = rd0;
      while (running.has(tab.id) && Date.now() - tAck < ackCap) {
        await sleep(16);
        p = await poll(tab.id);
        redP = Math.max(0, ...p.stats.map((x) => (x && x.red) || 0));
        if (redP > redBase) break;                       // wrong key: the guard above deals with it
        if ((p.green || 0) > g0) { greenSeen = true; acked = true; break; }
        if (p.ch && p.ch !== ch) { acked = true; break; }
      }
      if (p && p.green > 0) greenSeen = true;
      lastAck = acked;
      trace.push(JSON.stringify(ch) + ' -> ack ' + (acked ? (Date.now() - tAck) + 'ms' : 'timeout') +
        ', green ' + g0 + '>' + (p ? p.green : '?') + ', red ' + redP);
      if (trace.length > 14) trace.shift();

      // Nothing to confirm (the same character twice in a row, or a slow frame): fall back to
      // time-based pacing instead of running ahead of the page.
      if (!acked) await sleep(Math.max(0, baseDelay * (1 + (Math.random() * 2 - 1) * JITTER) - (Date.now() - t0)));
    }
    } catch (e) {
      // clicking Cancel / X on the yellow banner is a normal way to stop: still show the report
      if (/cancelled from the yellow banner/.test(String(e))) reason = 'you clicked Cancel / X on the yellow banner';
      else throw e;
    }
    if (!reason) reason = 'stopped by you';

    // report
    let n = 0, trusted = 0, last = '';
    try {
      const probes = await injectEach(tab.id, readProbe);
      for (const p of probes) { if (!p.result) continue; n += p.result.n; trusted += p.result.trusted; if (p.result.last) last = p.result.last; }
    } catch (_) {}
    const frames = lastStats.slice(0, 6).map((s) =>
      ' - ' + (s.error ? 'error: ' + s.error : s.url + ' | single-char elements: ' + s.singles +
      ' | highlighted: ' + s.highlighted + (s.byRarity !== undefined ? ' (by style: ' + s.byRarity + ')' : '') + ' | red skipped: ' + s.red + (s.chars ? ' | lit labels: ' + JSON.stringify(s.chars) : '') + (s.special ? ' | lit special keys: ' + s.special : '') + (s.lit ? ' | lit now: ' + JSON.stringify(s.lit) : '') + (s.box ? ' | lesson: ' + s.box : '') + (s.boxErr ? ' | box error: ' + s.boxErr : '') + (s.boxDump ? '\n    box styles:\n      ' + s.boxDump : '') + (s.blanks !== undefined ? ' | blank cards: ' + s.blanks : '') + ' | canvas: ' + s.canvases + ' | iframes: ' + s.iframes)).join('\n');
    let extra = '';
    if (sent === 0 || gameFrames.has(tab.id) || /red error/.test(reason)) {
      try {
        const dumps = await injectEach(tab.id, dumpDom);
        const txt = dumps.map((d) => d.result).filter(Boolean).join('\n');
        if (txt) extra = '\nDOM dump:\n' + txt.slice(0, 3500);
      } catch (_) {}
      try {
        const gp = await injectEach(tab.id, gameProbe, [], 'MAIN');
        const errs = gp.filter((d) => d.error).map((d) => ' - frame ' + d.frameId + ' not inspectable: ' + d.error);
        const lines = gp.map((d) => d.result).filter(Boolean).map((r) =>
          ' - ' + r.url + ' | canvas ' + JSON.stringify(r.canvases) + ' | imgs ' + r.imgs + ' | svg ' + r.svgs +
          ' | shadow ' + r.shadows + ' | els ' + r.elements + ' | globals ' + JSON.stringify(r.globals) +
          ' | text ' + JSON.stringify(r.text) +
          ' | hook ' + (r.hooked ? 'ON, text calls ' + r.calls + ', single chars ' + r.logged + ', last ' + JSON.stringify(r.last) + ', recent ' + JSON.stringify(r.recent) : 'off'));
        extra += '\nGame probe:\n' + lines.concat(errs).join('\n');
      } catch (_) {}
    }
    await chrome.scripting.executeScript({
      target: { tabId: tab.id }, func: showToast,
      args: ['Auto Typer report\n' +
        'keys sent: ' + sent + ' (last: ' + JSON.stringify(lastCh) + ')\n' +
        'typed (last 40): ' + JSON.stringify(typedLog.slice(-40)) + '\n' +
        'subtle mistakes: ' + JSON.stringify(mistakes) + '\n' +
        'buttons clicked: ' + JSON.stringify(clickedLog) + '\n' +
        'enter presses: ' + enterLog + '\n' +
        'after each key: ' + (trace.join(' | ') || 'n/a') + '\n' +
        'speed: ' + (sent ? Math.round(sent / 5 / ((Date.now() - typingStart) / 60000)) : 0) + ' WPM overall, avg page read: ' + (pollN ? Math.round(pollMs / pollN) : 0) + ' ms\n' +
        'ended: ' + reason + '\n' +
        'page received: ' + n + ' keydowns (' + trusted + ' trusted)\n' +
        'last key seen: ' + (last || 'none') + '\n' +
        'frames:\n' + frames + extra + '\n(click this box to close)'],
    });
  } catch (e) {
    console.error('Auto Typer error:', e);
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id }, func: showToast,
        args: ['Auto Typer stopped after ' + sent + ' keys (last: ' + JSON.stringify(lastCh) + ')\n' +
          'Error: ' + e + '\nDetach reason: ' + (detachReasons.get(tab.id) || 'none') + '\n(click this box to close)'],
      });
    } catch (_) {}
  } finally {
    running.delete(tab.id);
    try { chrome.action.setBadgeText({ tabId: tab.id, text: '' }); } catch (_) {}
    try { await send(target, 'Emulation.setFocusEmulationEnabled', { enabled: false }); } catch (_) {}
    try { await chrome.debugger.detach(target); } catch (_) {}
  }
});