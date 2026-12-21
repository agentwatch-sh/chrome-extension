import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { CLOSE_ALL_MS, OPENED_WINDOW, WINDOW_TYPES, closeAll } from "../agent/close-all.js";
import { mainOps } from "../agent/allowlist.js";
import { OPS } from "../agent/bridge.js";
import { FEATURES } from "../agent/link.js";
import { makeFakeChrome } from "./fake-chrome.mjs";
import { callsSince, flush, startReceiver } from "./receiver-harness.mjs";

// close_all (C4, the close before a stop): every window of the Chrome closes, normal and incognito, with no removal
// queue and no window rule, and the answer comes by CLOSE_ALL_MS. Only channel main reaches it.
const NORMAL = { id: 7, windowId: 1, url: "https://staging.example.com/home" };
const INCOGNITO = { id: 8, windowId: 2, incognito: true, url: "about:blank" };
const SECOND = { id: 9, windowId: 1, url: "https://staging.example.com/other" };

function fakeTimers() {
  const timers = [];
  return {
    timers,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      if (t) t.cleared = true;
    },
    fire: async (ms) => {
      for (const t of timers.filter((x) => !x.cleared && x.ms === ms)) {
        t.cleared = true;
        t.fn();
      }
      await flush();
    },
  };
}

test("close_all removes every window of each type, normal and incognito, each once and all at once, with no tab close and no new window", async () => {
  const f = makeFakeChrome();
  f.setTabs([NORMAL, INCOGNITO, SECOND]);
  const clock = fakeTimers();
  assert.deepEqual(await closeAll(f.chrome, clock), { listed: true, windows: 2, closed: 2, opened: 0 });
  assert.deepEqual(f.callsTo("windows.getAll"), [[{ windowTypes: [...WINDOW_TYPES] }]]);
  assert.deepEqual(f.callsTo("windows.remove").map(([id]) => id).sort(), [1, 2]);
  for (const p of ["tabs.remove", "windows.create", "tabs.create", "debugger.sendCommand"]) assert.equal(f.callsTo(p).length, 0, `no ${p}`);
  assert.ok(clock.timers.every((t) => t.cleared), "the bound's timer is cleared at the answer");
});

test("a remove that a beforeunload dialog holds: the answer comes at CLOSE_ALL_MS with the removes that answered", async () => {
  const f = makeFakeChrome();
  f.setTabs([NORMAL, INCOGNITO]);
  f.impl["windows.remove"] = (id) => (id === 1 ? new Promise(() => {}) : Promise.resolve());
  const clock = fakeTimers();
  let answer = null;
  void closeAll(f.chrome, clock).then((a) => { answer = a; });
  await flush();
  assert.equal(answer, null, "no answer before the bound");
  assert.equal(clock.timers.filter((t) => !t.cleared && t.ms === CLOSE_ALL_MS).length, 1);
  await clock.fire(CLOSE_ALL_MS);
  assert.deepEqual(answer, { listed: true, windows: 2, closed: 1, opened: 0 });
});

test("a remove that fails counts only in windows; a getAll that fails fails the request, one that never answers gives 0 and 0 at the bound", async () => {
  const f = makeFakeChrome();
  f.setTabs([NORMAL, INCOGNITO]);
  f.impl["windows.remove"] = (id) => (id === 2 ? Promise.reject(new Error("No window with id: 2.")) : Promise.resolve());
  assert.deepEqual(await closeAll(f.chrome, fakeTimers()), { listed: true, windows: 2, closed: 1, opened: 0 });
  const g = makeFakeChrome();
  g.impl["windows.getAll"] = () => Promise.reject(new Error("getAll failed"));
  await assert.rejects(closeAll(g.chrome, fakeTimers()), /getAll failed/);
  const h = makeFakeChrome();
  h.impl["windows.getAll"] = () => new Promise(() => {});
  const clock = fakeTimers();
  let answer = null;
  void closeAll(h.chrome, clock).then((a) => { answer = a; });
  await clock.fire(CLOSE_ALL_MS);
  assert.deepEqual(answer, { listed: false, windows: 0, closed: 0, opened: 0 }, "listed false: the receiver could not list the windows");
  assert.equal(h.callsTo("windows.remove").length, 0);
});

test("a Chrome with no window of the default context (a start with --no-startup-window, or only incognito windows): the close opens one window there first, not minimized off a Mac, then closes every window with it", async () => {
  for (const [tabs, found] of [[[], 0], [[INCOGNITO], 1]]) {
    const f = makeFakeChrome();
    f.setTabs(tabs);
    const answer = await closeAll(f.chrome, { ...fakeTimers(), isMac: async () => false });
    const made = f.callsTo("windows.create");
    assert.deepEqual(made, [[{ url: "about:blank", focused: false }]], "one window of the default context, at about:blank, not focused");
    assert.deepEqual(OPENED_WINDOW, { url: "about:blank", focused: false });
    assert.deepEqual(answer, { listed: true, windows: found + 1, closed: found + 1, opened: 1 });
    const removed = f.callsTo("windows.remove").map(([id]) => id);
    assert.equal(removed.length, found + 1, "the opened window closes with the others");
    assert.ok(f.calls.findIndex(([p]) => p === "windows.create") < f.calls.findIndex(([p]) => p === "windows.remove"), "the open comes before the closes");
    assert.equal(f.callsTo("windows.update").length, 0, "no minimize off a Mac");
  }
});

test("on a Mac the opened window is minimized, best effort: createData has state minimized, and a window that Chrome gives in another state gets one update; a failed update warns and the close goes on", async () => {
  const f = makeFakeChrome();
  f.setTabs([]);
  assert.deepEqual(await closeAll(f.chrome, { ...fakeTimers(), isMac: async () => true }), { listed: true, windows: 1, closed: 1, opened: 1 });
  assert.deepEqual(f.callsTo("windows.create"), [[{ url: "about:blank", focused: false, state: "minimized" }]]);
  assert.equal(f.callsTo("windows.update").length, 0, "Chrome gave a minimized window: no update");
  const g = makeFakeChrome();
  g.setTabs([]);
  g.impl["windows.create"] = async (data) => ({ id: 901, ...data, state: "normal" });
  g.impl["windows.update"] = () => Promise.reject(new Error("update failed"));
  const warned = [];
  const warn = console.warn;
  console.warn = (m) => warned.push(String(m));
  try {
    assert.deepEqual(await closeAll(g.chrome, { ...fakeTimers(), isMac: async () => true }), { listed: true, windows: 1, closed: 1, opened: 1 });
  } finally { console.warn = warn; }
  assert.deepEqual(g.callsTo("windows.update"), [[901, { state: "minimized" }]]);
  assert.deepEqual(g.callsTo("windows.remove"), [[901]]);
  assert.deepEqual(warned, ["agentwatch receiver: the window that close_all opened did not minimize"]);
});

test("an open that fails counts in windows and not in closed, so closed < windows tells the service; the found windows still close; an open that never answers ends at CLOSE_ALL_MS with no close", async () => {
  const f = makeFakeChrome();
  f.setTabs([INCOGNITO]);
  f.impl["windows.create"] = () => Promise.reject(new Error("create failed"));
  assert.deepEqual(await closeAll(f.chrome, { ...fakeTimers(), isMac: async () => false }), { listed: true, windows: 2, closed: 1, opened: 0 });
  assert.deepEqual(f.callsTo("windows.remove"), [[INCOGNITO.windowId]]);
  const g = makeFakeChrome();
  g.setTabs([]);
  g.impl["windows.create"] = () => new Promise(() => {});
  const clock = fakeTimers();
  let answer = null;
  void closeAll(g.chrome, { ...clock, isMac: async () => false }).then((a) => { answer = a; });
  await flush();
  assert.equal(answer, null);
  await clock.fire(CLOSE_ALL_MS);
  assert.deepEqual(answer, { listed: true, windows: 1, closed: 0, opened: 0 });
  assert.equal(g.callsTo("windows.remove").length, 0);
});

test("a create that Chrome answers after the bound: the answer has gone without it, and its window closes when it comes, with no wait", async () => {
  const f = makeFakeChrome();
  f.setTabs([]);
  let give = () => {};
  f.impl["windows.create"] = (data) => new Promise((resolve) => { give = () => resolve({ id: 777, ...data }); });
  const clock = fakeTimers();
  let answer = null;
  void closeAll(f.chrome, { ...clock, isMac: async () => false }).then((a) => { answer = a; });
  await flush();
  await clock.fire(CLOSE_ALL_MS);
  assert.deepEqual(answer, { listed: true, windows: 1, closed: 0, opened: 0 });
  assert.equal(f.callsTo("windows.remove").length, 0, "no window yet");
  give();
  await flush();
  assert.deepEqual(f.callsTo("windows.remove"), [[777]], "the late window closes");
  const g = makeFakeChrome();
  g.setTabs([]);
  let fail = () => {};
  g.impl["windows.create"] = () => new Promise((_, reject) => { fail = () => reject(new Error("create failed")); });
  const late = fakeTimers();
  void closeAll(g.chrome, { ...late, isMac: async () => false });
  await flush();
  await late.fire(CLOSE_ALL_MS);
  fail();
  await flush();
  assert.equal(g.callsTo("windows.remove").length, 0, "a late failure closes nothing and throws nothing");
});

test("a popup, panel, app or devtools window of the default context is no normal window: the close still opens one; a normal window of the default context needs none", async () => {
  for (const type of ["popup", "panel", "app", "devtools"]) {
    const f = makeFakeChrome();
    f.impl["windows.getAll"] = async () => [{ id: 5, incognito: false, focused: false, type }, { id: 6, incognito: true, focused: false, type: "normal" }];
    assert.deepEqual(await closeAll(f.chrome, { ...fakeTimers(), isMac: async () => false }), { listed: true, windows: 3, closed: 3, opened: 1 }, type);
    assert.equal(f.callsTo("windows.create").length, 1, `${type}: one window opened`);
  }
  const g = makeFakeChrome();
  g.impl["windows.getAll"] = async () => [{ id: 5, incognito: false, focused: false, type: "popup" }, { id: 7, incognito: false, focused: false, type: "normal" }];
  assert.deepEqual(await closeAll(g.chrome, { ...fakeTimers(), isMac: async () => false }), { listed: true, windows: 2, closed: 2, opened: 0 });
  assert.equal(g.callsTo("windows.create").length, 0);
});

test("channel main answers close_all with the counts; the hello lists the feature close_all, as hello.json does", async () => {
  const s = await startReceiver({ tabs: [NORMAL, INCOGNITO] });
  const mark = s.f.calls.length;
  s.sendMain({ t: "req", id: "close-1", op: "close_all" });
  await flush();
  assert.deepEqual(s.resOf("close-1"), [{ t: "res", id: "close-1", ok: true, data: { listed: true, windows: 2, closed: 2, opened: 0 } }]);
  assert.deepEqual(callsSince(s.f, mark).filter(([p]) => p === "windows.remove").map(([, [id]]) => id).sort(), [1, 2]);
  assert.ok(FEATURES.includes("close_all"));
  const H = JSON.parse(readFileSync(new URL("./vectors/hello.json", import.meta.url), "utf8"));
  assert.deepEqual([...FEATURES], H.hello.features);
  assert.equal(typeof mainOps(makeFakeChrome().chrome).close_all, "function");
});

test("no client of the relay reaches the close: the bridge answers close_all unknown op, a client's Browser.close goes to chrome.debugger, and only close-all.js calls windows.remove", async () => {
  const s = await startReceiver({ tabs: [NORMAL, INCOGNITO] });
  assert.ok(!Object.hasOwn(OPS, "close_all"));
  const mark = s.f.calls.length;
  const res = await s.answer({ id: "b-close", op: "close_all", args: [] });
  assert.deepEqual(res, { t: "res", ch: "bridge", id: "b-close", ok: false, error: "unknown op" });
  await s.answer({ id: "b-attach", op: "debugger.attach", args: [NORMAL.id] });
  const cmd = await s.answer({ id: "b-cmd", op: "debugger.sendCommand", args: [{ tabId: NORMAL.id }, "Browser.close", {}] });
  assert.equal(cmd.ok, true);
  const sent = callsSince(s.f, mark).filter(([p]) => p === "debugger.sendCommand").map(([, a]) => a[1]);
  assert.deepEqual(sent, ["Browser.close"], "the client's command goes to Chrome's debugger, which refuses it on an extension's session (C4)");
  assert.equal(callsSince(s.f, mark).filter(([p]) => p === "windows.remove").length, 0, "no window closes");
  const callers = readdirSync(new URL("../agent/", import.meta.url), { recursive: true })
    .filter((n) => n.endsWith(".js"))
    .filter((n) => /\bwindows\.remove\(/.test(readFileSync(new URL(`../agent/${n}`, import.meta.url), "utf8")));
  assert.deepEqual(callers, ["close-all.js"]);
});
