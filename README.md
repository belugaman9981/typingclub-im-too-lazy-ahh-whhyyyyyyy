# Auto Typer for TypingClub / EdClub

Clicks through typing lessons by reading what the page is asking for and sending real key
events through the Chrome DevTools protocol. Click the toolbar icon on a lesson to start,
click it again to stop (the badge shows **ON** while it runs).

## Install

1. Open `chrome://extensions`
2. Turn on **Developer mode**
3. **Load unpacked** → pick this folder
4. Open a lesson, click the extension icon

The first click attaches the debugger, so Chrome shows a yellow "is debugging this browser"
bar. That is expected. Closing the tab or clicking Cancel on that bar stops the run.

## How it decides what to type

In order of preference:

1. **Lesson text** — EdClub `.boxed-line` lessons expose the actual characters in the DOM,
   so they are read directly and exactly (no guessing). A blank box is a space.
2. **Card rows** — big square cards above the keyboard; the next character is the first card
   that is not yet green.
3. **Keyboard highlight** — colour sampling of the on-screen keyboard; blue is next, red is an
   error, green is done. Only used at full confidence: a faint, fading or ambiguous highlight
   reads as "not sure" and is retried instead of guessed.
4. **Canvas games** — `hook.js` records the characters the game draws on `<canvas>`.

## Speed

Typing is **acknowledgement driven**: after each key the script waits for the page to show the
keystroke landed (a card/box turns green, or the lit key moves on) and only then reads the next
character. Speed is therefore whatever the page can actually keep up with, instead of a fixed
delay that either wastes time or races ahead and types against the wrong position.

`WPM` only acts as a fallback pace for the cases where the page gives no visible confirmation
(the same character twice in a row, for example).

## Settings (`background.js`, top of file)

| Setting | Default | What it does |
| --- | --- | --- |
| `WPM` | `150` | Fallback pace when the page does not acknowledge a key |
| `ACK_MS` | `450` | How long to wait for that acknowledgement before falling back |
| `STABLE_MS` | `40` | Re-read delay for colour-sampled keys (skipped for DOM-read lessons) |
| `JITTER` | `0.12` | Random variation on the fallback pace |
| `MISTAKE_EVERY_WORDS` | `0` | Deliberate typos; `0` disables them entirely |
| `FIRST_CONTACT_REPLAY_MS` | `8000` | Games: replay letters drawn this recently when starting |
| `GAME_RETRY_MS` | `2500` | Games: re-send the last letter if nothing new is drawn |
| `PRESS_ENTER_WHEN_DONE` | `true` | Press Enter when the page asks for it |
| `AUTO_CONTINUE` | `true` | Click Continue / Next / Start buttons |
| `IDLE_STOP_MS` | `45000` | Stop after this long with nothing to do |
| `MAX_RUN_MINUTES` | `30` | Hard stop |

## Safety behaviour

* The script never types a character it is not reasonably sure about — it re-reads instead.
* If the page shows a new red error mark, the run stops instead of continuing to type into a
  lesson that is already marked wrong.
* Every keystroke is sent through `chrome.debugger`, which is what makes them indistinguishable
  from real key events. That permission is also why the yellow bar appears.
