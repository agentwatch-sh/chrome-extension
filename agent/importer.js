// The receiver's import (contract C6): a send replaces the site's cookies and
// page storage. Page storage needs a document of the site's origin, so the
// import opens a restore page: a URL of the origin that the debugger's Fetch
// domain answers itself, so the site never sees it. The page side is
// replacePageState (page-state.js). The storage export (exporter.js, C4
// export_storage) reads through the same restore tab (restoreRun).
//
// A failed step rejects with the step's name only; no error text and no
// errors entry ever holds a cookie value or a storage value.
//
// The import's rules (C5 session rules 6 and 7) allow its domain in the
// restore tab, whatever the lists hold, so the restore page and the site's
// own page load also for a domain on no list. They hold from the restore
// tab's creation until its first main-frame commit (or error) after the last
// step, at most RULES_END_MS later, and they go in every failure cleanup;
// the import ends only after they are gone. Every close of the import (the
// tabs of the origin, the restore tab) runs in the removal queue, by the
// receiver's close and with its window rule (removals.js).
import { toSetDetails, toRemoveDetails, inScope, dedupe } from "./lib/cookies.js";
import { normalizeEntry, covers } from "./lib/domains.js";
import { replacePageState } from "./page-state.js";
import { readStore, setBackDetails, takenBeside } from "./session-cookies.js";
import { tabUrl } from "./tabs.js";
import { receiver } from "./receiver.js";

// The link answers "timeout" at 115 s. Steps share 100 s; then the wait for
// the restore tab's commit and the rules' end get at most 4 s each, and in a
// failure each of the three cleanup calls (detach, close, the rules' end)
// gets at most 4 s, so an import or an export always ends before 112 s. Each
// step has 20 s, except the page's write or read, which has 60 s.
const STEP_MS = 20000;
export const PAGE_MS = 60000;
const WRITE_MS = PAGE_MS;
const RUN_MS = 100000;
const CLEANUP_MS = 4000;
const RULES_END_MS = 4000;

const RESTORE_HEADERS = [
  { name: "Content-Type", value: "text/html; charset=utf-8" },
  { name: "Cache-Control", value: "no-store" },
];
const RESTORE_BODY = '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><title>agentwatch</title>';

// One restore tab at a time (C6 step 5, C4 export_storage): each import or
// export starts after the one before it ended.
let queue = Promise.resolve();

export function oneRestoreAtATime(fn) {
  const run = queue.then(fn);
  queue = run.then(
    () => {},
    () => {},
  );
  return run;
}

export function importState(chrome, state, opts = {}) {
  return oneRestoreAtATime(() => runImport(chrome, state, opts));
}

function randomNonce() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// The worker's own check of the C2 fields it acts on; the daemon checks the
// whole payload before it sends.
function validState(state) {
  try {
    if (state === null || typeof state !== "object") return false;
    const entry = normalizeEntry(state.domain);
    if (!entry.ok || entry.entry !== state.domain) return false;
    const origin = new URL(state.origin);
    if (origin.protocol !== "http:" && origin.protocol !== "https:") return false;
    if (origin.origin !== state.origin) return false;
    if (!covers(state.domain, origin.hostname)) return false;
    if (new URL(state.url).origin !== state.origin) return false;
    if (!Array.isArray(state.cookies)) return false;
    return state.storage !== null && typeof state.storage === "object" && !Array.isArray(state.storage);
  } catch {
    return false;
  }
}

function cookieName(c) {
  return c !== null && typeof c === "object" && typeof c.name === "string" ? c.name : "?";
}

function scopedTo(c, domain) {
  try {
    return inScope(c, domain);
  } catch {
    return false;
  }
}

// C6 step 1: remove every cookie of the domain and its subdomains (also the
// partitioned ones), then set each sent cookie. One failed cookie is an
// errors entry; the import goes on. When the step has failed (its deadline),
// signal.aborted stops the work before its next chrome call.
//
// The removal takes only a cookie that the import's own scope holds (the set
// step's rule, inScope). A cookie of another domain that a getAll gives (a
// Chrome that does not filter one of the two reads by domain) stays, and
// outOfScope counts it: no errors entry and no name, since the import itself
// is right (board ab-dkr: an import must never clear the rest of the cookie
// store; the count is 0 when Chrome's reads filter by domain).
async function replaceCookies(chrome, state, signal) {
  const goOn = () => {
    if (signal.aborted) throw new Error("aborted");
  };
  const time = {
    within: (fn) => {
      goOn();
      return fn();
    },
  };
  const errors = [];
  goOn();
  const unpartitioned = await chrome.cookies.getAll({ domain: state.domain });
  goOn();
  const partitioned = await chrome.cookies.getAll({ domain: state.domain, partitionKey: {} });
  const found = dedupe([...unpartitioned, ...partitioned]);
  const doomed = found.filter((c) => scopedTo(c, state.domain));
  const outOfScope = found.length - doomed.length;
  // A removal also takes a same-name cookie that a request to its URL carries, for example one of a parent domain,
  // which no read above gives: the store's reads before and after find it (C6 step 1, the set-back).
  const before = doomed.length > 0 ? await readStore(chrome, time) : [];
  let removed = 0;
  for (const c of doomed) {
    goOn();
    try {
      if (await chrome.cookies.remove(toRemoveDetails(c))) removed += 1;
    } catch {
      errors.push("cookie " + cookieName(c) + ": not removed");
    }
  }
  if (doomed.length > 0) {
    let after = null;
    try {
      after = await readStore(chrome, time);
    } catch {
      // C6 step 1: no set-back then. One from the first read alone could overwrite a newer value that a page set.
    }
    for (const c of after === null ? [] : takenBeside(before, after, doomed)) {
      goOn();
      try {
        await chrome.cookies.set(setBackDetails(c));
      } catch {
        // C6 step 1: a set-back that fails is silent, as in cookies_remove.
      }
    }
  }
  let set = 0;
  for (const c of state.cookies) {
    const name = cookieName(c);
    if (!scopedTo(c, state.domain)) {
      errors.push("cookie " + name + ": out of scope");
      continue;
    }
    goOn();
    let ok = false;
    try {
      ok = Boolean(await chrome.cookies.set(toSetDetails(c)));
    } catch {
      ok = false;
    }
    if (ok) set += 1;
    else errors.push("cookie " + name + ": not set");
  }
  return { removed, outOfScope, set, errors };
}

function count(x) {
  return Number.isSafeInteger(x) && x >= 0 ? x : 0;
}

// The page's result, or {fatal: true} when the page found that it is not the
// restore page (it then touched nothing).
function pageCounts(results) {
  const r = Array.isArray(results) && results[0] ? results[0].result : null;
  if (r === null || typeof r !== "object") throw new Error("no page result");
  if (typeof r.fatal === "string") return { fatal: true };
  return {
    local: count(r.local),
    session: count(r.session),
    idb_databases: count(r.idb_databases),
    idb_records: count(r.idb_records),
    cache_entries: count(r.cache_entries),
    errors: Array.isArray(r.errors) ? r.errors.filter((e) => typeof e === "string") : [],
  };
}

// Injected into the restore page as the last step. The timeout lets the
// script return its result before the page unloads.
function leaveRestorePage(url) {
  setTimeout(() => location.replace(url), 0);
}

// A run of the restore tab (C6 steps 2 to 5) for the import, and for the
// storage export (exporter.js): its deadlines, its steps, the tab, the
// restore page and the cleanup. origin: the restore page's origin.
export function restoreRun(chrome, origin, opts) {
  const setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer || ((h) => clearTimeout(h));
  const nonce = opts.nonce || randomNonce;
  const restoreUrl = origin + "/__agentwatch_restore_" + nonce() + "__";

  // The restore tab is never a bridge tab (C10): attach.js knows it from
  // when its id is known until the run ends. From before tabs.create (or
  // windows.create) until then, a flag makes the eager attach of a new tab
  // wait (known clears it).
  const r = receiver(chrome);
  const att = r.att;
  const ctx = { tabId: null, tabPending: null, attached: false, ruled: false, closed: false, listeners: [], known: () => {} };
  const listen = (event, fn) => {
    event.addListener(fn);
    ctx.listeners.push([event, fn]);
  };

  let runHandle;
  const runDeadline = new Promise((_, reject) => {
    runHandle = setTimer(() => reject(new Error("deadline")), RUN_MS);
  });
  runDeadline.catch(() => {});

  // fn gets a signal; signal.aborted is true once the step has failed, so
  // work that is still running can stop.
  const step = async (name, fn, ms = STEP_MS) => {
    let handle;
    const signal = { aborted: false };
    const stepDeadline = new Promise((_, reject) => {
      handle = setTimer(() => reject(new Error("deadline")), ms);
    });
    const work = Promise.resolve().then(() => fn(signal));
    work.catch(() => {}); // a late failure after the deadline is ignored
    try {
      return await Promise.race([work, stepDeadline, runDeadline]);
    } catch {
      signal.aborted = true;
      throw new Error(name);
    } finally {
      clearTimer(handle);
    }
  };

  // Best effort: errors are ignored, and a call that hangs is left behind.
  // True when fn ended in time with no error.
  const bounded = (fn, ms = CLEANUP_MS) => {
    let handle;
    const limit = new Promise((resolve) => {
      handle = setTimer(() => resolve(false), ms);
    });
    const work = Promise.resolve().then(fn).then(() => true, () => false);
    return Promise.race([work, limit]).finally(() => clearTimer(handle));
  };
  // The receiver's close of the restore tab, in the removal queue.
  const closeTab = (tabId) => r.removals.closeOwn({ ids: [tabId] });
  // The end of the import's rules; a failure fails the run (its tab then closes).
  const endRules = async () => {
    ctx.ruled = false;
    if (!(await bounded(() => r.rules.removeImport()))) throw new Error("end rules");
  };

  // props null: the first tab of windows.create.
  const openTab = async (signal, props, domain) => {
    ctx.known = att.openingRestore();
    try {
      ctx.tabPending = props === null
        ? Promise.resolve(chrome.windows.create({ url: "about:blank", focused: false })).then((win) => (win && Array.isArray(win.tabs) ? win.tabs[0] : null))
        : chrome.tabs.create(props);
      const tab = await ctx.tabPending;
      if (!tab || typeof tab.id !== "number") throw new Error("no tab");
      ctx.tabId = tab.id;
      // A restore tab in an incognito window would read or write the page
      // storage of the act's context: the step fails, and the tab closes.
      if (tab.incognito === true) throw new Error("incognito");
      // A tab that came after the deadline is closed, and the run has ended.
      if (!signal.aborted) att.markRestore(tab.id, domain);
      return tab.id;
    } finally {
      ctx.known();
    }
  };

  // The import's rules (C5 rules 6 and 7), before the restore page's navigation.
  const addRules = async (domain, tabId) => {
    ctx.ruled = true;
    await r.rules.addImport(domain, tabId);
  };

  // Set by the restore page step; a failed fulfill fails that step.
  let restoreFailed = () => {};

  // A service worker of the site must not answer the restore page.
  // Chromium applies the bypass only for a client that enabled the Network
  // domain (measured on Chromium 156: without Network.enable the site's
  // worker answered the restore page).
  const enableFetch = async (tabId) => {
    const target = { tabId };
    listen(chrome.debugger.onEvent, (source, method, params) => {
      if (!source || source.tabId !== tabId || method !== "Fetch.requestPaused" || !params) return;
      const url = params.request && params.request.url;
      if (url === restoreUrl) {
        Promise.resolve()
          .then(() =>
            chrome.debugger.sendCommand(target, "Fetch.fulfillRequest", {
              requestId: params.requestId,
              responseCode: 200,
              responseHeaders: RESTORE_HEADERS,
              body: btoa(RESTORE_BODY),
            }))
          .catch(() => restoreFailed());
      } else {
        Promise.resolve()
          .then(() => chrome.debugger.sendCommand(target, "Fetch.continueRequest", { requestId: params.requestId }))
          .catch(() => {});
      }
    });
    await chrome.debugger.sendCommand(target, "Network.enable", {});
    await chrome.debugger.sendCommand(target, "Network.setBypassServiceWorker", { bypass: true });
    await chrome.debugger.sendCommand(target, "Fetch.enable", {
      patterns: [{ urlPattern: restoreUrl, requestStage: "Request" }],
    });
  };

  const loadPage = (tabId) =>
    new Promise((resolve, reject) => {
      const ours = (d) => d && d.tabId === tabId && d.frameId === 0 && d.url === restoreUrl;
      restoreFailed = () => reject(new Error("not fulfilled"));
      listen(chrome.webNavigation.onCompleted, (d) => {
        if (ours(d)) resolve();
      });
      listen(chrome.webNavigation.onErrorOccurred, (d) => {
        if (ours(d)) reject(new Error("navigation failed"));
      });
      Promise.resolve()
        .then(() => chrome.tabs.update(tabId, { url: restoreUrl }))
        .catch(() => reject(new Error("update failed")));
    });

  const detach = async (tabId) => {
    await chrome.debugger.sendCommand({ tabId }, "Fetch.disable");
    // The detach ends this client's Network domain (and with it the service
    // worker bypass) and its Fetch domain.
    await att.detachRestore(tabId);
    ctx.attached = false;
  };

  const cleanup = async () => {
    if (ctx.attached) await bounded(() => att.detachRestore(ctx.tabId));
    if (ctx.tabId !== null) {
      if (!ctx.closed) await bounded(() => closeTab(ctx.tabId));
    } else if (ctx.tabPending) {
      // The tab came after its step's deadline: close it when it comes.
      Promise.resolve(ctx.tabPending)
        .then((tab) => (tab && typeof tab.id === "number" ? closeTab(tab.id) : null))
        .catch(() => {});
    }
    if (ctx.ruled) await bounded(() => r.rules.removeImport());
  };

  const end = () => {
    ctx.known(); // a tabs.create or windows.create that passed its deadline
    for (const [event, fn] of ctx.listeners) event.removeListener(fn);
    if (ctx.tabId !== null) att.clearRestore(ctx.tabId);
    clearTimer(runHandle);
  };

  return { restoreUrl, r, att, ctx, listen, step, bounded, closeTab, endRules, openTab, addRules, enableFetch, loadPage, detach, cleanup, end };
}

async function runImport(chrome, state, opts) {
  if (!validState(state)) throw new Error("invalid state");
  const run = restoreRun(chrome, state.origin, opts);
  const { restoreUrl, r, att, ctx, listen, step, bounded, endRules } = run;

  try {
    // Tabs of the origin hold the state being replaced (an open IndexedDB
    // connection blocks its deletion). They close before the cookie swap, so
    // no page of the origin can write a cookie between the swap and the close.
    // Only tabs of the default context: an incognito tab (the act window of
    // the stored sign-ins) holds none of its state (C6).
    const ofOrigin = (tabs) => tabs.filter((t) => {
      const u = tabUrl(t);
      return u !== null && u.origin === state.origin && t.incognito !== true;
    });
    let afterClose = [];
    const tabsClosed = await step("close tabs", async () => {
      const done = await r.removals.closeOwn({ select: (tabs) => ofOrigin(tabs).map((t) => t.id) });
      // A close that has not ended in the item's wait (a page that a dialog
      // holds) fails the step, and so does a tab of the origin that is still
      // open after the item (a close that ended with an error can leave it).
      if (done.error || done.pending.length > 0) throw new Error("close tabs");
      const got = await chrome.tabs.query({});
      const again = Array.isArray(got) ? got : [];
      if (ofOrigin(again).length > 0) throw new Error("close tabs");
      afterClose = again;
      return done.closed.length;
    });

    const cookies = await step("cookies", (signal) => replaceCookies(chrome, state, signal));

    const tabId = await step("open tab", async (signal) => {
      // A tab of a popup or app window does not count, as for the bridge's
      // tabs.create (receiver.js). With an incognito tab open, tabs.create
      // names a window (else Chrome can open the tab in the incognito window
      // when it has the focus). With no normal window of the default context,
      // tabs.create fails with "No current window" (a Chrome started with
      // --no-startup-window; Chromium 158 tabs_api.cc), or its current window
      // is the act's incognito window, so a new window comes instead
      // (measured on macOS 27.2.1, Chrome 158, 2026-12-08: a window of
      // windows.create with focused false from the worker takes no front).
      const wins = await chrome.windows.getAll({ windowTypes: ["normal"] });
      const normal = new Set((Array.isArray(wins) ? wins : []).filter((w) => w && w.incognito !== true && Number.isInteger(w.id)).map((w) => w.id));
      const regular = afterClose.filter((t) => t && t.incognito !== true && normal.has(t.windowId));
      const newWindow = regular.length === 0;
      const restoreWindow = afterClose.some((t) => t && t.incognito === true) && !newWindow ? regular.at(-1).windowId : null;
      const props = restoreWindow === null ? { url: "about:blank", active: true } : { url: "about:blank", active: true, windowId: restoreWindow };
      return run.openTab(signal, newWindow ? null : props, state.domain);
    });

    await step("rules", () => run.addRules(state.domain, tabId));

    await step("attach", () => att.attachRestore(tabId));
    ctx.attached = true;

    await step("fetch enable", () => run.enableFetch(tabId));

    await step("restore page", () => run.loadPage(tabId));

    await step("codec", () => chrome.scripting.executeScript({ target: { tabId }, files: ["lib/codec.js"] }));

    const page = await step(
      "write storage",
      async () =>
        pageCounts(
          await chrome.scripting.executeScript({
            target: { tabId },
            func: replacePageState,
            args: [JSON.stringify(state.storage), restoreUrl],
          }),
        ),
      WRITE_MS,
    );
    if (page.fatal) throw new Error("restore page");

    await step("detach", () => run.detach(tabId));

    // The rules end at the restore tab's first main-frame commit or error
    // after the last step (not matched to state.url: a redirect commits
    // another URL), at most RULES_END_MS after it. The navigation starts in a
    // timer after the script returns, so the listener comes first.
    let committed;
    const commit = new Promise((resolve) => (committed = resolve));
    const mainFrame = (d) => {
      if (d && d.tabId === tabId && d.frameId === 0) committed();
    };
    listen(chrome.webNavigation.onCommitted, mainFrame);
    listen(chrome.webNavigation.onErrorOccurred, mainFrame);
    await step("navigate", () =>
      chrome.scripting.executeScript({ target: { tabId }, func: leaveRestorePage, args: [state.url] }));
    await bounded(() => commit, RULES_END_MS);
    await endRules();

    return {
      cookies_removed: cookies.removed,
      cookies_out_of_scope: cookies.outOfScope,
      cookies_set: cookies.set,
      tabs_closed: tabsClosed,
      local: page.local,
      session: page.session,
      idb_databases: page.idb_databases,
      idb_records: page.idb_records,
      cache_entries: page.cache_entries,
      errors: [...cookies.errors, ...page.errors],
    };
  } catch (e) {
    // e is always an Error with a step's name: every statement that can throw
    // runs in a step (or is endRules), and a page that is not the restore
    // page fails "restore page".
    await run.cleanup();
    throw e;
  } finally {
    run.end();
  }
}
