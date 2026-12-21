// close_all (C4, the close before a stop): the service's last request before
// it stops this Chrome. Chrome writes its cookie and site-data changes in
// batches, and a SIGTERM drops the batch that it has not written yet; once
// the profile's last window closes, Chrome writes them (measured on Chromium
// 156: C4). So every window goes, of each type, normal and incognito, with
// chrome.windows.remove itself: never through the removal queue, whose window
// rule keeps a tab open. A Chrome with no normal window of the default context
// (a start with --no-startup-window) has no such window to close, so the close
// first opens one there (minimized on a Mac, best effort, so that no window
// shows).
// A page's beforeunload dialog can hold a remove, so the answer comes
// CLOSE_ALL_MS after the request at the latest. On Linux a headed Chrome
// exits after its last window, often before the answer can go.
import { call } from "./attach.js";

// Below the link's answer "timeout" of a main request (link.js, 9 s); the service's own wait covers the rest.
export const CLOSE_ALL_MS = 2000;
// windows.getAll gives only normal and popup windows when no type is named.
export const WINDOW_TYPES = Object.freeze(["normal", "popup", "panel", "app", "devtools"]);
export const OPENED_WINDOW = Object.freeze({ url: "about:blank", focused: false });

const OVER = Symbol("over");

// {listed: <false when windows.getAll had not answered by the bound>, windows: <windows to close: the found ones and the
// one to open>, closed: <removes that Chrome answered in time with no error>, opened: <1 when the close opened a window
// first, else 0>}. So closed < windows, or listed false, says that the close may have written nothing.
export async function closeAll(chrome, opts = {}) {
  const setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer || ((h) => clearTimeout(h));
  const isMac = opts.isMac || (() => Promise.resolve(false));
  let handle;
  const over = new Promise((resolve) => {
    handle = setTimer(() => resolve(OVER), CLOSE_ALL_MS);
  });
  try {
    const all = await Promise.race([call(() => chrome.windows.getAll({ windowTypes: [...WINDOW_TYPES] })), over]);
    if (all === OVER) return { listed: false, windows: 0, closed: 0, opened: 0 };
    const found = Array.isArray(all) ? all : [];
    const ids = [...new Set(found.map((w) => w && w.id).filter(Number.isInteger))];
    let opened = 0, missing = 0;
    // Only a normal window of the default context: closing a popup, an app or a devtools window ends no profile browser.
    if (!found.some((w) => w && Number.isInteger(w.id) && w.type === "normal" && w.incognito !== true)) {
      const opening = openWindow(chrome, isMac);
      const made = await Promise.race([opening.catch(() => null), over]);
      if (made === OVER) {
        // Chrome can still give the window after the bound: it closes then, and no one waits for it.
        opening.then((w) => (w && Number.isInteger(w.id) ? call(() => chrome.windows.remove(w.id)) : null)).catch(() => {});
        return { listed: true, windows: ids.length + 1, closed: 0, opened: 0 };
      }
      if (made && Number.isInteger(made.id) && !ids.includes(made.id)) {
        ids.push(made.id);
        opened = 1;
      } else missing = 1;
    }
    let closed = 0;
    const removes = ids.map((id) => call(() => chrome.windows.remove(id)).then(() => {
      closed += 1;
    }, () => {}));
    await Promise.race([Promise.all(removes), over]);
    return { listed: true, windows: ids.length + missing, closed, opened };
  } finally {
    clearTimer(handle);
  }
}

// The fetch window's best-effort rule (C10), with one update and no reads: the window closes right after.
async function openWindow(chrome, isMac) {
  const mac = await isMac().catch(() => false);
  const win = await call(() => chrome.windows.create(mac ? { ...OPENED_WINDOW, state: "minimized" } : { ...OPENED_WINDOW }));
  if (mac && win && Number.isInteger(win.id) && win.state !== "minimized") {
    await call(() => chrome.windows.update(win.id, { state: "minimized" }))
      .catch(() => console.warn("agentwatch receiver: the window that close_all opened did not minimize"));
  }
  return win;
}
