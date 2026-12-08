import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { exportStorage, isRestorePage, MAX_EXPORT_BYTES, PAGE_OPTIONS } from "../agent/exporter.js";
import { importState } from "../agent/importer.js";
import { attachments } from "../agent/attach.js";
import { importRules } from "../agent/dnr.js";
import { FEATURES } from "../agent/link.js";
import { MAX_TO_DAEMON } from "../agent/wire.js";
import { mainOps } from "../agent/allowlist.js";
import { readPageState } from "../agent/lib/read-page.js";
import { makeFakeChrome as makeFake } from "./fake-chrome.mjs";
import { startReceiver, flush } from "./receiver-harness.mjs";

// The storage export (C4 export_storage, C6's restore page in reverse). The fake chrome has one window
// of the default context with a tab of another origin; windows.create gives a new window whose one tab
// has a target, so the receiver's close (C10) of the export's tab is Target.closeTarget.
const OTHER_TAB = { id: 99, windowId: 1, url: "https://other.localhost/" };
function makeFakeChrome({ tabs = [OTHER_TAB], windowId = 5, tabId = 71, incognito = false } = {}) {
  const f = makeFake();
  f.trackNewTabs = true;
  f.setTabs(tabs.map((t) => ({ ...t })));
  let n = 0;
  f.impl["windows.create"] = async (data) => {
    const tab = { id: tabId + n, windowId: windowId + n, url: data.url, incognito: incognito && n === 0, active: true };
    n += 1;
    f.tabs_.push({ ...tab });
    f.targets_.push({ id: "T" + tab.id, tabId: tab.id, type: "page", attached: false });
    return { id: tab.windowId, focused: false, incognito: tab.incognito, type: "normal", tabs: [tab] };
  };
  return f;
}
const closesOf = (f) => [
  ...f.callsTo("debugger.sendCommand").filter((a) => a[1] === "Target.closeTarget").map((a) => a[0].tabId),
  ...f.callsTo("tabs.remove").map((a) => a[0]),
];
const ruleCalls = (f) => f.callsTo("declarativeNetRequest.updateSessionRules").map(([d]) => d);

// Made-up values only. No error text, rejection or log line may ever hold SECRET.
const SECRET = "SENTINEL-not-a-real-value-7f3a";
const ORIGIN = "https://www.app.localhost";
const HOST = "www.app.localhost";
const NONCE = "0123456789abcdef";
const R = ORIGIN + "/__agentwatch_restore_" + NONCE + "__";
const BODY = '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><title>agentwatch</title>';

const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 10) => {
  for (let i = 0; i < n; i++) await tick();
};

const STORAGE = {
  local: { k: SECRET + "-local", z: "2", a: "1" },
  session: {},
  idb: [{
    name: "db", version: 3,
    stores: [{
      name: "s", keyPath: null, autoIncrement: false,
      indexes: [{ name: "i", keyPath: "a", unique: false, multiEntry: true }],
      records: [{ key: { t: "j", v: 1 }, value: { t: "obj", v: { z: { t: "j", v: SECRET + "-idb" }, a: { t: "j", v: 1 } } } }],
    }],
  }],
  caches: [],
};

const req = (over = {}) => ({ t: "req", id: "e1", op: "export_storage", origin: ORIGIN, max_bytes: MAX_EXPORT_BYTES, ...over });

function fakeTimers() {
  const list = [];
  return {
    list,
    setTimer: (fn, ms) => {
      const h = { fn, ms, cleared: false };
      list.push(h);
      return h;
    },
    clearTimer: (h) => {
      if (h) h.cleared = true;
    },
    pending: (ms) => list.filter((h) => !h.cleared && h.ms === ms),
  };
}
function opts(timers = fakeTimers()) {
  return { setTimer: timers.setTimer, clearTimer: timers.clearTimer, nonce: () => NONCE };
}

const noSecret = (x) => assert.ok(!JSON.stringify(x).includes("SENTINEL"), "a secret leaked: " + JSON.stringify(x));

async function rejectsWith(promise, message) {
  let err = null;
  try {
    await promise;
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof Error, "expected a rejection");
  assert.equal(err.message, message);
  noSecret(err.message);
  noSecret(String(err.stack).split("\n")[0]);
}

function describeCall([path, args]) {
  if (path === "debugger.sendCommand") return path + " " + args[1];
  if (path === "scripting.executeScript") {
    const { files, func } = args[0];
    return path + " " + (files ? "files" : func === readPageState ? "readPageState" : func === isRestorePage ? "isRestorePage" : "func");
  }
  return path;
}
const names = (f) => f.calls.filter(([p]) => !p.startsWith("runtime.") && !p.startsWith("port.")).map(describeCall);

// The page globals of one call of fn: document.title, document.scripts and location.href.
function onPage({ title, scripts, href }, fn) {
  const saved = ["document", "location"].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  Object.defineProperty(globalThis, "document", { value: { title, scripts: { length: scripts } }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "location", { value: { href }, configurable: true, writable: true });
  try {
    return fn();
  } finally {
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
  }
}

// The page as the test gives it. read(args) is the reader's result (an object, given as one JSON string,
// as readPageState returns it), or a promise. The page check (isRestorePage) runs on the page that page
// gives, by default the restore page (the URL that the check expects); the codec answers as Chrome does.
function pageReader(f, read, page = null) {
  f.impl["scripting.executeScript"] = async (injection) => {
    if (injection.files) return [{ frameId: 0, result: undefined }];
    if (injection.func === isRestorePage) {
      const shown = page ?? { title: "agentwatch", scripts: 0, href: injection.args[0] };
      return [{ frameId: 0, result: onPage(shown, () => injection.func(...injection.args)) }];
    }
    const r = await read(injection.args, injection);
    return [{ frameId: 0, result: typeof r === "string" ? r : JSON.stringify(r) }];
  };
}

// Every console line of fn, so a test can check that none holds a value.
async function consoleOf(fn) {
  const lines = [];
  const saved = {};
  for (const k of ["log", "info", "warn", "error", "debug"]) {
    saved[k] = console[k];
    console[k] = (...a) => lines.push(a.map(String).join(" "));
  }
  try {
    return { value: await fn(), lines };
  } finally {
    Object.assign(console, saved);
  }
}

test("a good export runs C6's restore page in reverse, in order, and answers the origin's localStorage and IndexedDB, with no cache entry and no sessionStorage", async () => {
  const f = makeFakeChrome();
  const att = attachments(f.chrome);
  const during = [];
  pageReader(f, (args) => {
    during.push([att.isRestoreTab(71), att.restoreDomain(71)]);
    return { origin: args[1], storage: STORAGE, skipped: ["db2"] };
  });
  const { value: result, lines } = await consoleOf(() => exportStorage(f.chrome, req(), opts()));
  assert.deepEqual(result, { origin: ORIGIN, storage: STORAGE, skipped: ["db2"] });
  assert.deepEqual(Object.keys(result), ["origin", "storage", "skipped"]);
  // The page's own key order stays (the page gives one JSON string).
  assert.deepEqual(Object.keys(result.storage.local), ["k", "z", "a"]);
  assert.deepEqual(Object.keys(result.storage.idb[0].stores[0].records[0].value.v), ["z", "a"]);
  assert.deepEqual(result.storage.caches, []);
  assert.deepEqual(result.storage.session, {});
  noSecret(lines);

  const all = names(f);
  assert.deepEqual(all.slice(0, all.indexOf("debugger.detach") + 1), [
    "windows.create", // a new window that is not focused, never a tab of an open window
    "declarativeNetRequest.updateSessionRules", // the import's rules 6 and 7, for the origin's host in this tab
    "debugger.attach",
    "debugger.sendCommand Network.enable",
    "debugger.sendCommand Network.setBypassServiceWorker",
    "debugger.sendCommand Fetch.enable",
    "tabs.update",
    "debugger.sendCommand Fetch.fulfillRequest",
    "scripting.executeScript isRestorePage",
    "scripting.executeScript files",
    "scripting.executeScript readPageState",
    "debugger.sendCommand Fetch.disable",
    "debugger.detach",
  ]);
  assert.ok(all.indexOf("debugger.sendCommand Target.closeTarget") > all.indexOf("debugger.detach"), "the tab closes after the detach");
  assert.equal(all.at(-1), "declarativeNetRequest.updateSessionRules", "the rules go last, after the tab closed");

  assert.deepEqual(f.callsTo("windows.create"), [[{ url: "about:blank", focused: false }]]);
  assert.deepEqual(f.callsTo("tabs.create"), [], "no tab in an open window, and no about:blank: another tab stays");
  assert.deepEqual(f.callsTo("windows.getAll"), []);
  assert.deepEqual(f.callsTo("tabs.update"), [[71, { url: R }]]);
  assert.deepEqual(ruleCalls(f), [{ removeRuleIds: [6, 7], addRules: importRules(HOST, 71) }, { removeRuleIds: [6, 7] }]);
  assert.deepEqual(f.sessionRules_, []);

  const execs = f.callsTo("scripting.executeScript").map((a) => a[0]);
  assert.deepEqual(execs[0], { target: { tabId: 71 }, func: isRestorePage, args: [R] });
  assert.deepEqual(execs[1], { target: { tabId: 71 }, files: ["lib/codec.js"] });
  assert.deepEqual(execs[2], { target: { tabId: 71 }, func: readPageState, args: [MAX_EXPORT_BYTES, ORIGIN, { caches: false, session: false }] });
  assert.deepEqual(PAGE_OPTIONS, { caches: false, session: false });
  assert.deepEqual(during, [[true, HOST]], "the tab is the restore tab while the page reads, with the origin's host");

  // The tab closed, and its window with it (its only tab); the run left nothing behind.
  assert.deepEqual(closesOf(f), [71]);
  assert.equal(f.tabs_.some((t) => t.id === 71), false);
  assert.deepEqual(f.tabs_.map((t) => t.id), [99]);
  assert.equal(att.isRestoreTab(71), false);
  assert.equal(att.restoreOpening, false);
  assert.equal(f.chrome.debugger.onEvent.listeners.length, 0);
  assert.equal(f.chrome.webNavigation.onCompleted.listeners.length, 0);
});

test("the restore URL is answered by Fetch from the extension, so no request of it leaves; the service worker is bypassed first", async () => {
  const f = makeFakeChrome();
  pageReader(f, (args) => ({ origin: args[1], storage: STORAGE, skipped: [] }));
  await exportStorage(f.chrome, req(), opts());
  const commands = f.callsTo("debugger.sendCommand").filter(([t]) => t.tabId === 71);
  assert.deepEqual(commands[0], [{ tabId: 71 }, "Network.enable", {}]);
  assert.deepEqual(commands[1], [{ tabId: 71 }, "Network.setBypassServiceWorker", { bypass: true }]);
  assert.deepEqual(commands[2], [{ tabId: 71 }, "Fetch.enable", { patterns: [{ urlPattern: R, requestStage: "Request" }] }]);
  const [target, method, params] = commands[3];
  assert.deepEqual(target, { tabId: 71 });
  assert.equal(method, "Fetch.fulfillRequest");
  assert.equal(params.responseCode, 200);
  assert.deepEqual(params.responseHeaders, [
    { name: "Content-Type", value: "text/html; charset=utf-8" },
    { name: "Cache-Control", value: "no-store" },
  ]);
  assert.equal(Buffer.from(params.body, "base64").toString("utf8"), BODY);
  assert.deepEqual(f.callsTo("debugger.sendCommand").filter((a) => a[1] === "Fetch.continueRequest"), [], "the paused request of R never goes on to the site");
});

test("a fulfill that fails fails restore page, and the tab closes", async () => {
  const f = makeFakeChrome();
  f.impl["debugger.sendCommand"] = async (target, method) => {
    if (method === "Fetch.fulfillRequest") throw new Error("no");
    if (method === "Target.closeTarget") {
      f.closeTab(target.tabId);
      return { success: true };
    }
    return {};
  };
  await rejectsWith(exportStorage(f.chrome, req(), opts()), "restore page");
  assert.deepEqual(f.callsTo("scripting.executeScript"), [], "no read off the restore page");
  assert.deepEqual(closesOf(f), [71]);
  assert.deepEqual(f.sessionRules_, []);
});

test("with no other tab, the export's window is the browser's last: C10's window rule keeps it with an about:blank tab, and the export's tab closes", async () => {
  const f = makeFakeChrome({ tabs: [] });
  pageReader(f, (args) => ({ origin: args[1], storage: STORAGE, skipped: [] }));
  const result = await exportStorage(f.chrome, req(), opts());
  assert.equal(result.origin, ORIGIN);
  assert.deepEqual(f.callsTo("windows.create"), [[{ url: "about:blank", focused: false }]]);
  assert.deepEqual(f.callsTo("tabs.create"), [[{ windowId: 5, url: "about:blank", active: false }]]);
  assert.deepEqual(closesOf(f), [71]);
});

test("with an incognito window open, the export's tab still comes from windows.create of the default context; a tab that Chrome opens incognito fails open tab and closes", async () => {
  const f = makeFakeChrome({ tabs: [OTHER_TAB, { id: 9, windowId: 3, url: "https://other.localhost/", incognito: true }] });
  pageReader(f, (args) => ({ origin: args[1], storage: STORAGE, skipped: [] }));
  await exportStorage(f.chrome, req(), opts());
  assert.deepEqual(f.callsTo("windows.create"), [[{ url: "about:blank", focused: false }]]);
  assert.equal("incognito" in f.callsTo("windows.create")[0][0], false, "the default context");

  const g = makeFakeChrome({ incognito: true });
  await rejectsWith(exportStorage(g.chrome, req(), opts()), "open tab");
  assert.deepEqual(closesOf(g), [71]);
  assert.deepEqual(g.callsTo("tabs.update"), []);
  assert.deepEqual(g.callsTo("scripting.executeScript"), []);
  assert.equal(attachments(g.chrome).isRestoreTab(71), false);
});

test("a page reader that fails fails read storage: the tab detaches and closes, and the rules go", async () => {
  const f = makeFakeChrome();
  pageReader(f, async () => {
    throw new Error(SECRET);
  });
  await rejectsWith(exportStorage(f.chrome, req(), opts()), "read storage");
  assert.deepEqual(f.callsTo("debugger.detach"), [[{ tabId: 71 }]]);
  assert.deepEqual(closesOf(f), [71]);
  assert.equal(f.tabs_.some((t) => t.id === 71), false);
  assert.deepEqual(f.sessionRules_, []);
  assert.equal(attachments(f.chrome).isRestoreTab(71), false);
  assert.equal(f.chrome.debugger.onEvent.listeners.length, 0);
});

test("a page result that is not the reader's fails read storage, and a page of another origin fails restore page; the tab closes each time", async () => {
  for (const [result, step] of [
    ["not json", "read storage"],
    [{ origin: ORIGIN, storage: null, skipped: [] }, "read storage"],
    [{ origin: ORIGIN, storage: STORAGE, skipped: "db" }, "read storage"],
    [{ origin: "https://other.localhost" }, "restore page"],
  ]) {
    const f = makeFakeChrome();
    pageReader(f, () => result);
    await rejectsWith(exportStorage(f.chrome, req(), opts()), step);
    assert.deepEqual(closesOf(f), [71], step);
    assert.deepEqual(f.sessionRules_, []);
  }
});

test("a read that passes its 60 s fails read storage, and the tab closes; the other steps have 20 s and the run 100 s; every timer is cleared", async () => {
  const f = makeFakeChrome();
  const timers = fakeTimers();
  pageReader(f, () => new Promise(() => {}));
  const p = exportStorage(f.chrome, req(), opts(timers));
  await settle();
  const [readTimer] = timers.pending(60000);
  assert.ok(readTimer, "the read's 60 s");
  readTimer.fn();
  await rejectsWith(p, "read storage");
  assert.deepEqual(f.callsTo("debugger.detach"), [[{ tabId: 71 }]]);
  assert.deepEqual(closesOf(f), [71]);
  assert.deepEqual(f.sessionRules_, []);
  assert.deepEqual(timers.list.filter((h) => !h.cleared), []);

  const g = makeFakeChrome();
  const t2 = fakeTimers();
  pageReader(g, (args) => ({ origin: args[1], storage: STORAGE, skipped: [] }));
  await exportStorage(g.chrome, req(), opts(t2));
  assert.deepEqual(t2.list.filter((h) => !h.cleared), []);
  assert.deepEqual([...new Set(t2.list.map((h) => h.ms))].sort((a, b) => a - b), [4000, 20000, 60000, 100000]);
});

test("the whole export has one deadline of 100 s: the running step is named, and the tab closes", async () => {
  const f = makeFakeChrome();
  f.autoNavigate = false;
  const timers = fakeTimers();
  const p = exportStorage(f.chrome, req(), opts(timers));
  await settle();
  assert.equal(f.callsTo("tabs.update").length, 1);
  timers.pending(100000)[0].fn();
  await rejectsWith(p, "restore page");
  assert.equal(f.callsTo("debugger.detach").length, 1);
  assert.deepEqual(closesOf(f), [71]);
  assert.deepEqual(f.sessionRules_, []);
});

test("a window that comes after the open tab step's 20 s fails open tab, and its tab closes when it comes", async () => {
  const f = makeFakeChrome();
  const timers = fakeTimers();
  let resolveCreate;
  f.impl["windows.create"] = () => new Promise((r) => (resolveCreate = r));
  const p = exportStorage(f.chrome, req(), opts(timers));
  await settle();
  assert.equal(attachments(f.chrome).restoreOpening, true, "the eager attach of a new tab waits");
  timers.pending(20000)[0].fn();
  await rejectsWith(p, "open tab");
  assert.equal(attachments(f.chrome).restoreOpening, false);
  f.tabs_.push({ id: 77, windowId: 6, url: "about:blank" });
  f.targets_.push({ id: "T77", tabId: 77, type: "page", attached: false });
  resolveCreate({ id: 6, focused: false, incognito: false, tabs: [{ id: 77, windowId: 6, incognito: false }] });
  await settle();
  assert.deepEqual(closesOf(f), [77]);
  assert.equal(attachments(f.chrome).isRestoreTab(77), false);
});

test("tooLarge passes through as the reader gives it, with the origin, and the tab closes", async () => {
  for (const tooLarge of [
    { stage: "read", bytes: MAX_EXPORT_BYTES + 1, largest: { kind: "database", name: "big", bytes: 5000000 } },
    { stage: "estimate", bytes: 16 * MAX_EXPORT_BYTES + 1, largest: null },
  ]) {
    const f = makeFakeChrome();
    pageReader(f, (args) => ({ origin: args[1], tooLarge }));
    const result = await exportStorage(f.chrome, req(), opts());
    assert.deepEqual(result, { origin: ORIGIN, tooLarge });
    assert.deepEqual(Object.keys(result), ["origin", "tooLarge"]);
    assert.deepEqual(closesOf(f), [71]);
    assert.deepEqual(f.sessionRules_, []);
  }
});

test("a page that is not the restore page fails restore page before any read: a site's worker that answered R, a title, a script or another URL; the tab closes and the rules end", async () => {
  for (const page of [
    { title: "Site", scripts: 1, href: R },
    { title: "agentwatch", scripts: 1, href: R },
    { title: "", scripts: 0, href: R },
    { title: "agentwatch", scripts: 0, href: ORIGIN + "/" },
  ]) {
    const f = makeFakeChrome();
    const reads = [];
    pageReader(f, (args) => {
      reads.push(args);
      return { origin: args[1], storage: STORAGE, skipped: [] };
    }, page);
    await rejectsWith(exportStorage(f.chrome, req(), opts()), "restore page");
    assert.deepEqual(reads, [], "no read");
    assert.deepEqual(f.callsTo("scripting.executeScript").map(([i]) => i.func), [isRestorePage], "no codec and no reader in the page");
    assert.deepEqual(f.callsTo("debugger.detach"), [[{ tabId: 71 }]]);
    assert.deepEqual(closesOf(f), [71]);
    assert.deepEqual(f.sessionRules_, []);
    assert.equal(attachments(f.chrome).isRestoreTab(71), false);
  }
});

test("isRestorePage is the import's check: the title agentwatch, no script, the expected URL; it never throws", () => {
  assert.equal(onPage({ title: "agentwatch", scripts: 0, href: R }, () => isRestorePage(R)), true);
  assert.equal(onPage({ title: "agentwatch", scripts: 0, href: R }, () => isRestorePage(R + "x")), false);
  assert.equal(onPage({ title: "agentwatch ", scripts: 0, href: R }, () => isRestorePage(R)), false);
  assert.equal(onPage({ title: "agentwatch", scripts: 2, href: R }, () => isRestorePage(R)), false);
  const saved = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { get: () => { throw new Error("no"); }, configurable: true });
  try {
    assert.equal(isRestorePage(R), false);
  } finally {
    if (saved) Object.defineProperty(globalThis, "document", saved);
    else delete globalThis.document;
  }
  // Chrome sends only the function's source: it names no other function of its module.
  const src = isRestorePage.toString();
  for (const name of src.match(/[A-Za-z_$][\w$]*/g)) {
    assert.ok(["function", "isRestorePage", "expectedUrl", "try", "return", "document", "title", "scripts", "length", "location", "href", "catch", "false", "agentwatch"].includes(name), name);
  }
});

test("an answer that is within max_bytes but whose res passes the line limit answers tooLarge, never the error too large; one at the limit goes as it is", async () => {
  const resBytes = (answer, id = "e1") => Buffer.byteLength(JSON.stringify({ t: "res", id, ok: true, data: answer }));
  const withLocal = (n) => ({ local: { k: "x".repeat(n) }, session: {}, idb: [], caches: [] });
  const base = resBytes({ origin: ORIGIN, storage: withLocal(0), skipped: [] });
  // The storage itself is below max_bytes (the reader keeps it); the res is one byte above the line.
  const over = withLocal(MAX_TO_DAEMON - base + 1);
  assert.ok(Buffer.byteLength(JSON.stringify(over)) < MAX_EXPORT_BYTES);
  let f = makeFakeChrome();
  pageReader(f, (args) => ({ origin: args[1], storage: over, skipped: [] }));
  let result = await exportStorage(f.chrome, req(), opts());
  assert.deepEqual(result, { origin: ORIGIN, tooLarge: { stage: "read", bytes: MAX_TO_DAEMON + 1, largest: null } });
  assert.deepEqual(closesOf(f), [71]);
  // The res's own id counts.
  f = makeFakeChrome();
  const fit = withLocal(MAX_TO_DAEMON - base);
  pageReader(f, (args) => ({ origin: args[1], storage: fit, skipped: [] }));
  result = await exportStorage(f.chrome, req({ id: "e12" }), opts());
  assert.deepEqual(result.tooLarge, { stage: "read", bytes: MAX_TO_DAEMON + 1, largest: null });
  // At the line exactly: the storage goes.
  f = makeFakeChrome();
  pageReader(f, (args) => ({ origin: args[1], storage: fit, skipped: [] }));
  result = await exportStorage(f.chrome, req(), opts());
  assert.equal(resBytes(result), MAX_TO_DAEMON);
  assert.equal(result.storage.local.k.length, MAX_TO_DAEMON - base);
  // UTF-8 bytes, not code units.
  f = makeFakeChrome();
  const wide = { local: { k: "\u20ac".repeat(Math.ceil(MAX_TO_DAEMON / 3)) }, session: {}, idb: [], caches: [] };
  pageReader(f, (args) => ({ origin: args[1], storage: wide, skipped: [] }));
  result = await exportStorage(f.chrome, req(), opts());
  assert.equal(result.tooLarge.bytes, resBytes({ origin: ORIGIN, storage: wide, skipped: [] }));
});

test("max_bytes goes to the reader as it came: 1 and 8 MiB are good", async () => {
  for (const max of [1, 4096, MAX_EXPORT_BYTES]) {
    const f = makeFakeChrome();
    const seen = [];
    pageReader(f, (args) => {
      seen.push(args);
      return { origin: args[1], storage: STORAGE, skipped: [] };
    });
    await exportStorage(f.chrome, req({ max_bytes: max }), opts());
    assert.deepEqual(seen, [[max, ORIGIN, { caches: false, session: false }]]);
  }
  assert.equal(MAX_EXPORT_BYTES, 8388608);
});

test("a bad origin or a bad max_bytes answers bad request before any chrome call", async () => {
  const badOrigins = [
    "https://www.app.localhost/", "https://www.app.localhost/path", "https://www.app.localhost?q=1",
    "https://www.app.localhost#f", "https://WWW.app.localhost", "https://www.app.localhost:443",
    "https://x" + "@" + HOST, " https://www.app.localhost", "file:///etc/hosts", "chrome://settings",
    "chrome-extension://abcdefghijklmnopabcdefghijklmnop", "ftp://www.app.localhost", "data:text/html,x", "about:blank",
    "", "www.app.localhost", 42, null, undefined, {}, ["https://www.app.localhost"], true,
    // The host is no normalized entry of C5, as an import's domain must be (agent/importer.js, validState).
    "http://localhost:3000", "http://localhost", "http://127.0.0.1:8080", "http://[::1]:8080", "https://www.app.localhost.",
    "https://a_b.app.localhost", "http://intranet",
  ];
  const badMax = [0, -1, MAX_EXPORT_BYTES + 1, 1.5, "100", "8388608", NaN, Infinity, null, undefined, true, [1], {}];
  const reqs = [
    ...badOrigins.map((origin) => req({ origin })),
    ...badMax.map((max_bytes) => req({ max_bytes })),
    { t: "req", id: "e1", op: "export_storage", max_bytes: 1 },
    { t: "req", id: "e1", op: "export_storage", origin: ORIGIN },
    null,
  ];
  for (const r of reqs) {
    const f = makeFakeChrome();
    await rejectsWith(exportStorage(f.chrome, r, opts()), "bad request");
    assert.deepEqual(f.calls, [], JSON.stringify(r));
  }
  // A port and a plain-http origin are origins too.
  for (const origin of ["https://www.app.localhost:8443", "http://www.app.localhost", "http://app.localhost:3000", "https://xn--bcher-kva.example"]) {
    const f = makeFakeChrome();
    pageReader(f, (args) => ({ origin: args[1], storage: STORAGE, skipped: [] }));
    const result = await exportStorage(f.chrome, req({ origin }), opts());
    assert.equal(result.origin, origin);
    assert.deepEqual(ruleCalls(f)[0], { removeRuleIds: [6, 7], addRules: importRules(new URL(origin).hostname, 71) });
  }
});

test("an export and an import never run at once: each one waits until the one before it ended", async () => {
  const state = {
    v: 1, domain: "app.localhost", url: ORIGIN + "/home", origin: ORIGIN, cookies: [],
    storage: { local: {}, session: {}, idb: [], caches: [] },
  };
  // An import that runs: an export waits for it.
  const f1 = makeFakeChrome();
  let release;
  const gate = new Promise((r) => (release = r));
  f1.impl["cookies.getAll"] = async () => {
    await gate;
    return [];
  };
  const f2 = makeFakeChrome();
  pageReader(f2, (args) => ({ origin: args[1], storage: STORAGE, skipped: [] }));
  const p1 = importState(f1.chrome, state, opts());
  const p2 = exportStorage(f2.chrome, req(), opts());
  await settle();
  assert.ok(f1.calls.length > 0);
  assert.deepEqual(f2.calls, [], "the export waits for the import");
  release();
  await p1;
  assert.equal((await p2).origin, ORIGIN);

  // An export that runs: an import (and a second export) wait for it.
  const f3 = makeFakeChrome();
  let open;
  const opened = new Promise((r) => (open = r));
  const create = f3.impl["windows.create"];
  f3.impl["windows.create"] = async (data) => {
    await opened;
    return create(data);
  };
  pageReader(f3, (args) => ({ origin: args[1], storage: STORAGE, skipped: [] }));
  const f4 = makeFakeChrome();
  const f5 = makeFakeChrome();
  pageReader(f5, (args) => ({ origin: args[1], storage: STORAGE, skipped: [] }));
  const p3 = exportStorage(f3.chrome, req(), opts());
  const p4 = importState(f4.chrome, state, opts());
  const p5 = exportStorage(f5.chrome, req(), opts());
  await settle();
  assert.equal(f3.callsTo("windows.create").length, 1);
  assert.deepEqual(f4.calls, [], "the import waits for the export");
  assert.deepEqual(f5.calls, [], "a second export waits too");
  open();
  assert.equal((await p3).origin, ORIGIN);
  await p4;
  assert.equal((await p5).origin, ORIGIN);
  assert.ok(f4.callsTo("tabs.update").length === 1);
});

test("a failed end of the rules fails the export with end rules, after its tab closed", async () => {
  const f = makeFakeChrome();
  pageReader(f, (args) => ({ origin: args[1], storage: STORAGE, skipped: [] }));
  let n = 0;
  f.impl["declarativeNetRequest.updateSessionRules"] = async (d) => {
    n += 1;
    if (!d.addRules) throw new Error("busy");
  };
  await rejectsWith(exportStorage(f.chrome, req(), opts()), "end rules");
  assert.deepEqual(closesOf(f), [71]);
  assert.equal(n, 2, "no second removal after the failed one");
});

test("a close that fails fails close tab; the rules still go", async () => {
  const f = makeFakeChrome();
  pageReader(f, (args) => ({ origin: args[1], storage: STORAGE, skipped: [] }));
  f.impl["tabs.query"] = async () => {
    throw new Error("no");
  };
  await rejectsWith(exportStorage(f.chrome, req(), opts()), "close tab");
  assert.deepEqual(f.sessionRules_, []);
  assert.deepEqual(f.callsTo("debugger.detach"), [[{ tabId: 71 }]], "detached before the close");
});

test("channel main routes export_storage to exportStorage; the link waits 115 s for it; the hello has the feature", async () => {
  const src = readFileSync(new URL("../agent/allowlist.js", import.meta.url), "utf8");
  assert.match(src, /import \{ exportStorage \} from "\.\/exporter\.js";/);
  assert.match(src, /export_storage: \(req\) => exportStorage\(chrome, req\)/);
  assert.equal(typeof mainOps(makeFake().chrome).export_storage, "function");
  assert.ok(FEATURES.includes("export_storage"));
  const link = readFileSync(new URL("../agent/link.js", import.meta.url), "utf8");
  assert.match(link, /const TIMEOUT_MS = \{ import: 115000, export_storage: 115000 \};/);
});

test("through the receiver's link: an export answers its data in one res of channel main, and a bad request answers bad request", async () => {
  const { f, sendMain, resOf } = await startReceiver({
    tabs: [OTHER_TAB],
    chromeEdit: (g) => {
      g.trackNewTabs = true;
      g.impl["windows.create"] = async (data) => {
        const tab = { id: 71, windowId: 5, url: data.url, incognito: false, active: true };
        g.tabs_.push({ ...tab });
        g.targets_.push({ id: "T71", tabId: 71, type: "page", attached: false });
        return { id: 5, focused: false, incognito: false, type: "normal", tabs: [tab] };
      };
    },
  });
  f.pageRead = { storage: STORAGE, skipped: [] };
  sendMain(req({ id: "x1" }));
  for (let i = 0; i < 50 && resOf("x1").length === 0; i++) await flush();
  assert.deepEqual(resOf("x1"), [{ t: "res", id: "x1", ok: true, data: { origin: ORIGIN, storage: STORAGE, skipped: [] } }]);
  const big = { local: { k: "x".repeat(MAX_TO_DAEMON) }, session: {}, idb: [], caches: [] };
  f.pageRead = { storage: big, skipped: [] };
  sendMain(req({ id: "x3" }));
  for (let i = 0; i < 50 && resOf("x3").length === 0; i++) await flush();
  const [x3] = resOf("x3");
  assert.equal(x3.ok, true, "never the error too large");
  assert.deepEqual(Object.keys(x3.data), ["origin", "tooLarge"]);
  assert.equal(x3.data.tooLarge.stage, "read");
  f.pageRead = { storage: STORAGE, skipped: [] };
  sendMain(req({ id: "x2", origin: ORIGIN + "/" }));
  for (let i = 0; i < 10 && resOf("x2").length === 0; i++) await flush();
  assert.deepEqual(resOf("x2"), [{ t: "res", id: "x2", ok: false, error: "bad request" }]);
});
