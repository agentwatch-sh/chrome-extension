// close_all (C4, the close before a stop): the service's last request before
// it stops this Chrome. Chrome writes its cookie and site-data changes in
// batches, and a SIGTERM drops the batch that it has not written yet; once
// the profile's last window closes, Chrome writes them (measured on Chromium
// 156: C4). So every window goes, of each type, normal and incognito, with
// chrome.windows.remove itself: never through the removal queue, whose window
// rule keeps a tab open. A page's beforeunload dialog can hold a remove, so the
// answer comes CLOSE_ALL_MS after the request at the latest. On Linux a headed
// Chrome exits after its last window, often before the answer can go.
import { call } from "./attach.js";

// Below the link's answer "timeout" of a main request (link.js, 9 s); the service's own wait covers the rest.
export const CLOSE_ALL_MS = 2000;
// windows.getAll gives only normal and popup windows when no type is named.
export const WINDOW_TYPES = Object.freeze(["normal", "popup", "panel", "app", "devtools"]);

const OVER = Symbol("over");

// {windows: <windows found>, closed: <removes that Chrome answered in time with no error>}.
export async function closeAll(chrome, opts = {}) {
  const setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer || ((h) => clearTimeout(h));
  let handle;
  const over = new Promise((resolve) => {
    handle = setTimer(() => resolve(OVER), CLOSE_ALL_MS);
  });
  try {
    const all = await Promise.race([call(() => chrome.windows.getAll({ windowTypes: [...WINDOW_TYPES] })), over]);
    if (all === OVER) return { windows: 0, closed: 0 };
    const ids = [...new Set((Array.isArray(all) ? all : []).map((w) => w && w.id).filter(Number.isInteger))];
    let closed = 0;
    const removes = ids.map((id) => call(() => chrome.windows.remove(id)).then(() => {
      closed += 1;
    }, () => {}));
    await Promise.race([Promise.all(removes), over]);
    return { windows: ids.length, closed };
  } finally {
    clearTimer(handle);
  }
}
