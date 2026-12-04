// ---- Settings you can tweak ----
const WPM = 40;               // average speed
const JITTER = 0.5;           // 0 = robotic, 0.5 = +/-50% random delay per key
const START_DELAY_MS = 1500;  // time to wait after clicking before typing starts
// CSS selector for the on-screen characters of the lesson.
// If nothing types, open DevTools on the lesson, inspect a letter you're
// supposed to type, and put its class here.
const SELECTOR = '.token, [class*="token"]';
// --------------------------------

const running = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readLessonText(selector) {
  const nodes = [...document.querySelectorAll(selector)];
  // Skip parents that contain other matched nodes so text isn't duplicated
  const leaves = nodes.filter((n) => !nodes.some((o) => o !== n && n.contains(o)));
  return leaves.map((n) => n.textContent).join('');
}

async function sendChar(target, ch) {
  if (ch === '\n') {
    const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { ...base, type: 'keyDown', text: '\r' });
    await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
    return;
  }
  await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
    type: 'keyDown', key: ch, text: ch, unmodifiedText: ch,
  });
  await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
}

chrome.action.onClicked.addListener(async (tab) => {
  const target = { tabId: tab.id };

  // Second click = stop
  if (running.has(tab.id)) {
    running.delete(tab.id);
    return;
  }

  running.add(tab.id);
  try {
    await chrome.debugger.attach(target, '1.3');
    await sleep(START_DELAY_MS);

    const [{ result }] = await chrome.scripting.executeScript({
      target,
      func: readLessonText,
      args: [SELECTOR],
    });

    const text = (result || '')
      .replace(/\u00a0/g, ' ')
      .replace(/[\u21b5\u23ce]/g, '\n'); // enter-symbols -> Enter

    if (!text) {
      console.warn('Auto Typer: no lesson text found. Adjust SELECTOR in background.js.');
      return;
    }

    const baseDelay = 60000 / (WPM * 5);
    for (const ch of text) {
      if (!running.has(tab.id)) break;
      await sendChar(target, ch);
      await sleep(baseDelay * (1 + (Math.random() * 2 - 1) * JITTER));
    }
  } catch (e) {
    console.error('Auto Typer error:', e);
  } finally {
    running.delete(tab.id);
    try { await chrome.debugger.detach(target); } catch (_) {}
  }
});