// The storage export (contract C4 export_storage; C6, the export): C6's
// restore page in reverse, for one origin. The restore tab is the first tab
// of a new window that is not focused, in the default context; Fetch answers
// the restore URL, so no request reaches the site and its service worker is
// bypassed; readPageState (lib/read-page.js) reads the origin's localStorage
// and IndexedDB only; then the tab closes, also after a failure.
//
// The values go only into the answer: a failure rejects with the step's name
// or "bad request", and no error, name or log line holds a value or a field
// of the request.
import { readPageState } from "./lib/read-page.js";
import { oneRestoreAtATime, restoreRun, PAGE_MS } from "./importer.js";

export const MAX_EXPORT_BYTES = 8 * 1024 * 1024;
export const BAD_REQUEST = "bad request";
// The design's 6.2: never Cache Storage, never sessionStorage.
export const PAGE_OPTIONS = Object.freeze({ caches: false, session: false });

// An http: or https: origin exactly as the URL parser writes it: no path,
// query, fragment, user, default port or upper case.
function validOrigin(origin) {
  if (typeof origin !== "string") return false;
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && u.origin === origin;
  } catch {
    return false;
  }
}

function validRequest(req) {
  if (req === null || typeof req !== "object") return false;
  const max = req.max_bytes;
  return validOrigin(req.origin) && Number.isSafeInteger(max) && max >= 1 && max <= MAX_EXPORT_BYTES;
}

export function exportStorage(chrome, req, opts = {}) {
  if (!validRequest(req)) return Promise.reject(new Error(BAD_REQUEST));
  const { origin, max_bytes: maxBytes } = req;
  return oneRestoreAtATime(() => runExport(chrome, origin, maxBytes, opts));
}

// The answer from the reader's one JSON string, or {other: true} when the
// tab no longer shows the origin (nothing was read).
function answerOf(results, origin) {
  const s = Array.isArray(results) && results[0] ? results[0].result : null;
  if (typeof s !== "string") throw new Error("no page result");
  const read = JSON.parse(s);
  if (read === null || typeof read !== "object") throw new Error("no page result");
  if (read.origin !== origin) return { other: true };
  if (read.tooLarge !== null && typeof read.tooLarge === "object") return { origin, tooLarge: read.tooLarge };
  const { storage, skipped } = read;
  if (storage === null || typeof storage !== "object" || Array.isArray(storage) || !Array.isArray(skipped)) throw new Error("no page result");
  return { origin, storage, skipped };
}

async function runExport(chrome, origin, maxBytes, opts) {
  const run = restoreRun(chrome, origin, opts);
  const { ctx, step } = run;
  // The import's rules and C5's guard take the origin's host as the domain.
  const host = new URL(origin).hostname;
  try {
    const tabId = await step("open tab", (signal) => run.openTab(signal, null, host));
    await step("rules", () => run.addRules(host, tabId));
    await step("attach", () => run.att.attachRestore(tabId));
    ctx.attached = true;
    await step("fetch enable", () => run.enableFetch(tabId));
    await step("restore page", () => run.loadPage(tabId));
    await step("codec", () => chrome.scripting.executeScript({ target: { tabId }, files: ["lib/codec.js"] }));
    const answer = await step(
      "read storage",
      async () =>
        answerOf(
          await chrome.scripting.executeScript({ target: { tabId }, func: readPageState, args: [maxBytes, origin, { ...PAGE_OPTIONS }] }),
          origin,
        ),
      PAGE_MS,
    );
    if (answer.other) throw new Error("restore page");
    await step("detach", () => run.detach(tabId));
    // First the tab, then the rules (as act_end): no page of the export is
    // left when they go.
    await step("close tab", async () => {
      const done = await run.closeTab(tabId);
      if (!done.closed.includes(tabId)) throw new Error("close tab");
      ctx.closed = true;
    });
    await run.endRules();
    return answer;
  } catch (e) {
    await run.cleanup();
    throw e;
  } finally {
    run.end();
  }
}
