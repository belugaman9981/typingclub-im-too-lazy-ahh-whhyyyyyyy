// ---- Settings you can tweak ----
const WPM = 40;               // average speed
const JITTER = 0.5;           // 0 = robotic, 0.5 = +/-50% random delay per key
const START_DELAY_MS = 1000;  // wait after clicking before typing starts
const SELECTOR = '.token, [class*="token"]'; // tried first; fallback is automatic
// --------------------------------

const running = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Runs inside the lesson page. Returns the text to type + a point to click.
function readLesson(selector) {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const leavesOf = (nodes) =>
    nodes.filter((n) => !nodes.some((o) => o !== n && n.contains(o)));

  let nodes = leavesOf([...document.querySelectorAll(selector)].filter(visible));
  let method = 'selector';

  if (!nodes.length) {
    // Fallback: visible single-character leaf elements; take the topmost row
    // (the lesson cards sit above the on-screen keyboard).
    const singles = [...document.querySelectorAll('body *')].filter(
      (el) => el.children.length === 0 && el.textContent.trim().length === 1 && visible(el)
    );
    if (singles.length) {
      const minTop = Math.min(...singles.map((e) => e.getBoundingClientRect().top));
      nodes = singles
        .filter((e) => Math.abs(e.getBoundingClientRect().top - minTop) < 40)
        .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
      method = 'fallback-top-row';
    }
  }

  const first = nodes[0] && nodes[0].getBoundingClientRect();
  return {
    method,
    count: nodes.length,
    text: nodes.map((n) => n.textContent).join(''),
    x: first ? first.left + first.width / 2 : window.innerWidth / 2,
    y: first ? first.top + first.height / 2 : window.innerHeight / 3,
  };
}


// Runs in the page: counts the key events the page really receives.
function installProbe() {
  if (window.__atProbe) { window.__atProbe.n = 0; window.__atProbe.trusted = 0; window.__atProbe.last = ''; return; }
  const p = (window.__atProbe = { n: 0, trusted: 0, last: '' });
  window.addEventListener('keydown', (e) => {
    p.n++; if (e.isTrusted) p.trusted++;
    const t = e.target || {};
    p.last = e.key + ' (keyCode ' + e.keyCode + ') -> ' + (t.tagName || '?') + (t.className ? '.' + String(t.className).slice(0, 40) : '');
  }, true);
}

// Runs in the page: shows a status box for 30 seconds.
function showToast(msg) {
  const old = document.getElementById('__at_toast');
  if (old) old.remove();
  const d = document.createElement('div');
  d.id = '__at_toast';
  d.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483647;max-width:560px;' +
    'background:#111;color:#0f0;font:13px/1.4 monospace;padding:10px 12px;border-radius:6px;white-space:pre-wrap;';
  d.textContent = msg;
  d.onclick = () => d.remove();
  document.documentElement.appendChild(d);
  setTimeout(() => d.remove(), 30000);
  return window.__atProbe ? { n: window.__atProbe.n, trusted: window.__atProbe.trusted, last: window.__atProbe.last } : null;
}
function readProbe() {
  return window.__atProbe ? { n: window.__atProbe.n, trusted: window.__atProbe.trusted, last: window.__atProbe.last } : { n: -1, trusted: 0, last: '' };
}

const SHIFTED = { '!':'1','@':'2','#':'3','$':'4','%':'5','^':'6','&':'7','*':'8','(':'9',')':'0',
  '_':'-','+':'=','{':'[','}':']','|':'\\',':':';','"':"'",'<':',','>':'.','?':'/','~':'`' };
const VK = { ';':186,'=':187,',':188,'-':189,'.':190,'/':191,'`':192,'[':219,'\\':220,']':221,"'":222,' ':32 };
const CODE = { ' ':'Space',';':'Semicolon','=':'Equal',',':'Comma','-':'Minus','.':'Period',
  '/':'Slash','`':'Backquote','[':'BracketLeft','\\':'Backslash',']':'BracketRight',"'":'Quote' };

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
  if (ch === '\n') {
    const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    await send(target, 'Input.dispatchKeyEvent', { ...base, type: 'keyDown', text: '\r' });
    await send(target, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
    return;
  }
  const { shift, vk, code } = describe(ch);
  const base = {
    key: ch, code,
    windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
    modifiers: shift ? 8 : 0,
  };
  await send(target, 'Input.dispatchKeyEvent', { ...base, type: 'keyDown', text: ch, unmodifiedText: ch });
  await send(target, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
}

chrome.action.onClicked.addListener(async (tab) => {
  const target = { tabId: tab.id };

  if (running.has(tab.id)) { running.delete(tab.id); return; } // second click = stop
  running.add(tab.id);

  try {
    await chrome.debugger.attach(target, '1.3');
    // Make the page think it has focus even though the toolbar was just clicked
    await send(target, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    await sleep(START_DELAY_MS);

    const [{ result }] = await chrome.scripting.executeScript({
      target, func: readLesson, args: [SELECTOR],
    });
    await chrome.scripting.executeScript({ target, func: installProbe });
    console.log('Auto Typer found:', result.method, result.count, JSON.stringify(result.text));

    const text = (result.text || '')
      .replace(/\u00a0/g, ' ')
      .replace(/[\u21b5\u23ce]/g, '\n');
    if (!text) {
      console.warn('Auto Typer: no lesson text found.');
      await chrome.scripting.executeScript({ target, func: showToast, args: ['Auto Typer: NO lesson text found (method: ' + result.method + ').'] });
      return;
    }

    // Click the lesson area so the page's typing input has focus
    const mouse = { x: result.x, y: result.y, button: 'left', clickCount: 1 };
    await send(target, 'Input.dispatchMouseEvent', { ...mouse, type: 'mousePressed' });
    await send(target, 'Input.dispatchMouseEvent', { ...mouse, type: 'mouseReleased' });
    await sleep(300);

    const baseDelay = 60000 / (WPM * 5);
    let sent = 0;
    for (const ch of text) {
      if (!running.has(tab.id)) break;
      await sendChar(target, ch);
      sent++;
      await sleep(baseDelay * (1 + (Math.random() * 2 - 1) * JITTER));
    }
    const [{ result: probe }] = await chrome.scripting.executeScript({ target, func: readProbe });
    await chrome.scripting.executeScript({
      target, func: showToast,
      args: ['Auto Typer report\n' +
        'method: ' + result.method + '\n' +
        'found ' + result.count + ' chars: ' + JSON.stringify(text.slice(0, 40)) + '\n' +
        'keys sent: ' + sent + '\n' +
        'page received: ' + probe.n + ' keydowns (' + probe.trusted + ' trusted)\n' +
        'last key seen: ' + (probe.last || 'none') + '\n(click this box to close)'],
    });
  } catch (e) {
    console.error('Auto Typer error:', e);
  } finally {
    running.delete(tab.id);
    try { await send(target, 'Emulation.setFocusEmulationEnabled', { enabled: false }); } catch (_) {}
    try { await chrome.debugger.detach(target); } catch (_) {}
  }
});