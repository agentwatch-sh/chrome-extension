// The receiver's part of PageFetch (contracts C4, C5 and C10; board ab-v16.102): the fetch window, the
// fetch window's rules (rule 78 and the blocks of the refused addresses), fetch_end, the hiding, the
// guard's skip, the merge guard's floor, and that an act window and a fetch window never both open.
// The receiver is wired as agent/sw.js wires it (test/receiver-harness.mjs), on the fake chrome,
// against the shared vector test/vectors/fetch.json (and test/vectors/act.json for the act window).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FETCH_BLOCK_FIRST, FETCH_BLOCK_PRIORITY, FETCH_RULE_ID, FETCH_RULE_MAX, FETCH_WORKER_FREE, FLOOR_INITIATOR_RULE_ID, FLOOR_RULE_ID, REFUSED_ADDRESSES, SessionRules, fetchRules } from "../agent/dnr.js";
import { MINIMIZE_READ_MS, MINIMIZE_READS } from "../agent/job-window.js";
import { FEATURES } from "../agent/link.js";
import { TOMBSTONE_MS } from "../agent/tabmap.js";
import { callsSince, flush, startReceiver } from "./receiver-harness.mjs";
import { makeFakeChrome } from "./fake-chrome.mjs";

const V = JSON.parse(readFileSync(new URL("./vectors/fetch.json", import.meta.url), "utf8"));
const A = JSON.parse(readFileSync(new URL("./vectors/act.json", import.meta.url), "utf8"));
const WIN = V.fetchWindow.res.data;
const FETCH_TAB = WIN.tabs[0].id; // 61
const ACT_WIN = A.actWindow.res.data;
const ACT_TAB = ACT_WIN.tabs[0].id; // 31
const REGULAR = { id: 7, windowId: 1, url: "https://staging.example.com/home" };
const isFetchRule = (r) => r.id >= FETCH_RULE_ID && r.id <= FETCH_RULE_MAX;
const isActRule = (r) => r.id >= 10 && r.id <= 77;
const fetchRulesIn = (f) => f.sessionRules_.filter(isFetchRule).sort((a, b) => a.id - b.id);

// windows.create with incognito gives the fetch window of the vector (or the act window of act.json
// for the act's createData); its tab is open, with a target, so the receiver's close can close it,
// and Chrome lists the off-the-record cookie store "1" (the fake drops it with the last incognito tab).
function incognitoWindows(f, win = WIN) {
  f.impl["windows.create"] = async (data) => {
    if (data.incognito !== true) return { id: 800 + f.calls.length, incognito: false, ...data, tabs: [{ id: 850 + f.calls.length, incognito: false }] };
    const w = structuredClone(f.nextWindow ?? win);
    f.nextWindow = null;
    for (const t of w.tabs) {
      f.tabs_.push({ id: t.id, windowId: w.id, incognito: true, url: "about:blank" });
      f.targets_.push({ id: "T" + t.id, tabId: t.id, type: "page", attached: false });
    }
    f.cookieStores_ = [{ id: "0", tabIds: f.tabs_.filter((t) => !t.incognito).map((t) => t.id) }, { id: "1", tabIds: f.tabs_.filter((t) => t.incognito).map((t) => t.id) }];
    return w;
  };
}

async function setup({ tabs = [REGULAR], copy = null, beforeStart = () => {}, scopes = V.setScopes } = {}) {
  const s = await startReceiver({
    tabs,
    copy,
    targets: tabs.map((t) => ({ id: "T" + t.id, tabId: t.id, type: "page", attached: false })),
    scopes,
    beforeStart: (f) => {
      incognitoWindows(f);
      return beforeStart(f);
    },
  });
  // A request of channel main and its one res (no ch).
  s.main = async (req) => {
    s.sendMain(req);
    await flush(12);
    const got = s.port().posted.filter((m) => m.t === "res" && m.id === req.id);
    assert.equal(got.length, 1, `${req.id}: exactly one res`);
    return got[0];
  };
  s.openFetch = async (req = V.fetchWindow.req) => {
    const res = await s.answer(req);
    assert.deepEqual(res, { ...V.fetchWindow.res, id: req.id }, "the fetch window");
    return res;
  };
  s.openAct = async () => {
    s.f.nextWindow = ACT_WIN;
    const res = await s.answer(A.actWindow.req);
    assert.deepEqual(res, A.actWindow.res, "the act window");
    return res;
  };
  // A popup of a tab (webNavigation.onCreatedNavigationTarget), open in Chrome with a target.
  s.popup = async (tabId, sourceTabId, windowId = 66) => {
    s.f.tabs_.push({ id: tabId, windowId, incognito: true, url: "about:blank", openerTabId: sourceTabId });
    s.f.targets_.push({ id: "T" + tabId, tabId, type: "page", attached: false });
    s.f.chrome.webNavigation.onCreatedNavigationTarget.fire({ tabId, sourceTabId, sourceFrameId: 0, url: "about:blank" });
    await flush();
  };
  return s;
}

// ---- the fetch window (C10) ----

test("the fetch window: windows.create with incognito and the mark fetch opens an incognito window, also for a scope with no list; its tab has no scope and no copy key tab:<id>, and the fetch window's rules hold for it", async () => {
  const s = await setup();
  const mark = s.f.calls.length;
  await s.openFetch();
  const calls = callsSince(s.f, mark).map(([p]) => p);
  assert.ok(calls.indexOf("extension.isAllowedIncognitoAccess") < calls.indexOf("tabs.query"), "the incognito check first");
  assert.ok(calls.indexOf("tabs.query") < calls.indexOf("windows.create"), "the check of other incognito tabs before the window");
  assert.ok(calls.lastIndexOf("declarativeNetRequest.getSessionRules") > calls.indexOf("windows.create"), "the rules are confirmed by a read");
  assert.deepEqual(s.f.callsTo("windows.create"), [V.fetchWindow.chrome[1]], "Chrome gets incognito true; the scope and the mark stay in the receiver");
  assert.equal(s.r.map.isFetch(FETCH_TAB), true);
  assert.equal(s.r.map.scopeOf(FETCH_TAB), undefined, "no scope: the list does not apply");
  assert.equal(s.r.map.isOrphan(FETCH_TAB), false);
  assert.deepEqual(s.r.map.list(), [], "bridge.tabScopes leaves the fetch tab out");
  assert.deepEqual((await s.answer({ id: "ts", op: "bridge.tabScopes", args: [] })).data, []);
  assert.deepEqual(s.f.storage_.session, V.fetchWindow.copy, "the copy holds the fetch window, not the fetch tab");
  assert.deepEqual(fetchRulesIn(s.f), V.rules, "the fetch window's rules of the vector");
  assert.ok(!s.f.sessionRules_.some((r) => r.id >= 100 && (r.condition.tabIds ?? []).includes(FETCH_TAB)), "no scope rule names the fetch tab");
  assert.ok(!s.evs().some((e) => e.ev === "bridge.tabScope"), "no bridge.tabScope names the fetch tab");
  // A scope that the last set_scopes does not name at all: the same (the window needs no list).
  const t = await setup();
  await t.openFetch({ ...V.fetchWindow.req, id: "other", args: [V.fetchWindow.req.args[0], "a-repo-with-no-entry", "fetch"] });
  assert.equal(t.r.map.isFetch(FETCH_TAB), true);
});

test("the window's own checks: each windowErrors vector gets its error, no window stays open, and no fetch rule or key stays", async () => {
  for (const v of V.windowErrors) {
    const s = await setup({ tabs: [REGULAR, ...(v.setup === "another incognito tab" ? [A.incognitoTab] : [])] });
    if (v.setup === "no incognito access") s.f.incognitoAllowed = false;
    if (v.setup === "no window") s.f.impl["windows.create"] = async () => undefined;
    if (v.setup === "act window") await s.openAct();
    if (v.setup === "rules fail") {
      s.f.impl["declarativeNetRequest.updateSessionRules"] = async (d) => {
        if ((d.addRules ?? []).some(isFetchRule)) throw new Error("rule refused (test)");
        const kept = s.f.sessionRules_.filter((r) => !(d.removeRuleIds ?? []).includes(r.id));
        s.f.sessionRules_ = [...kept, ...structuredClone(d.addRules ?? [])];
      };
    }
    const before = s.f.callsTo("windows.create").length;
    s.send(v.req);
    await flush(16);
    assert.deepEqual(s.resOf(v.req.id), [{ t: "res", ch: "bridge", id: v.req.id, ok: false, error: v.error }], v.req.id);
    if (v.setup !== "rules fail" && v.setup !== "no window") assert.equal(s.f.callsTo("windows.create").length, before, `${v.req.id}: no window opens`);
    assert.ok(!s.f.tabs_.some((t) => t.id === FETCH_TAB), `${v.req.id}: no fetch tab stays open`);
    assert.equal(s.r.map.isFetch(FETCH_TAB), false, `${v.req.id}: no fetch tab`);
    assert.deepEqual(fetchRulesIn(s.f), [], `${v.req.id}: no fetch rule`);
    assert.ok(!Object.keys(s.f.storage_.session).some((k) => k.startsWith("fetch")), `${v.req.id}: no fetch key`);
    if (v.setup === "act window") assert.ok(s.f.tabs_.some((t) => t.id === ACT_TAB), `${v.req.id}: the act window stays`);
    if (v.setup === "another incognito tab") assert.ok(s.f.tabs_.some((t) => t.id === A.incognitoTab.id), `${v.req.id}: the operator's tab stays`);
  }
});

test("an act window and a fetch window never both open: each refuses while the other is open, also when both ops come in the same moment", async () => {
  const s = await setup();
  await s.openFetch();
  s.f.nextWindow = ACT_WIN;
  assert.equal((await s.answer({ ...A.actWindow.req, id: "act-during-fetch" })).error, "another private window is open");
  assert.ok(s.f.tabs_.some((t) => t.id === FETCH_TAB), "the act does not end the fetch window");
  assert.equal((await s.main(V.endReq)).ok, true);
  await s.openAct();
  assert.equal((await s.answer({ ...V.fetchWindow.req, id: "fetch-during-act" })).error, "another private window is open");
  assert.ok(s.f.tabs_.some((t) => t.id === ACT_TAB), "the fetch does not end the act");
  assert.equal(s.r.map.isFetch(FETCH_TAB), false);
  // Both in the same moment: the second one's check of the incognito tabs comes after the first one's window.
  const t = await setup();
  t.f.impl["windows.create"] = async (data) => {
    const w = structuredClone(data.incognito === true && t.f.calls.filter(([p]) => p === "windows.create").length === 1 ? WIN : ACT_WIN);
    for (const tab of w.tabs) {
      t.f.tabs_.push({ id: tab.id, windowId: w.id, incognito: true, url: "about:blank" });
      t.f.targets_.push({ id: "T" + tab.id, tabId: tab.id, type: "page", attached: false });
    }
    return w;
  };
  t.send({ ...V.fetchWindow.req, id: "both-fetch" });
  t.send({ ...A.actWindow.req, id: "both-act" });
  await flush(24);
  const res = [...t.resOf("both-fetch"), ...t.resOf("both-act")];
  assert.equal(res.length, 2);
  assert.deepEqual(res.map((r) => r.ok), [true, false], "the first one opens");
  assert.equal(res[1].error, "another private window is open");
  assert.equal(t.f.callsTo("windows.create").length, 1, "one window only");
  assert.equal(t.f.tabs_.filter((x) => x.incognito).length, 1);
});

test("a left fetch window ends before the next one (a crash of the service left it): its tab closes by the receiver's close, its rules and its key go; while Chrome still holds the off-the-record profile the window waits (review-46b B1)", async () => {
  const s = await setup();
  await s.openFetch();
  s.f.nextWindow = { ...WIN, id: 63, tabs: [{ ...WIN.tabs[0], id: 64, windowId: 63 }] };
  s.f.otrLingerMs = 60000;
  const wait = await s.answer({ ...V.fetchWindow.req, id: "second" });
  assert.equal(wait.error, "another private window is open", "the left window's profile still lives: its cookies would be shared");
  assert.deepEqual(s.f.callsTo("debugger.sendCommand").filter(([, m]) => m === "Target.closeTarget").map(([t]) => t.tabId), [FETCH_TAB], "the left fetch tab closed, with no beforeunload");
  assert.ok(!s.f.tabs_.some((t) => t.id === FETCH_TAB));
  assert.deepEqual(fetchRulesIn(s.f), [], "the left fetch window's rules went");
  assert.deepEqual(s.f.storage_.session, {});
  s.f.dropOtr();
  const res = await s.answer({ ...V.fetchWindow.req, id: "third" });
  assert.equal(res.ok, true, "the next fetch window, once Chrome dropped the profile");
  assert.deepEqual(fetchRulesIn(s.f), fetchRules([64]), "the rules name the new fetch tab only");
  assert.deepEqual(s.f.storage_.session, { "fetch:63": true });
  assert.equal(s.r.map.isFetch(64), true);
  assert.equal(s.r.map.isFetch(FETCH_TAB), false);
});

test("the fail-closed paths of windows.create: a rule that the read does not hold, a failed key write and a link change during the op end the fetch window", async () => {
  // The read does not hold a rule: rules not held, and the window closes.
  const s = await setup();
  s.f.impl["declarativeNetRequest.getSessionRules"] = async () => structuredClone(s.f.sessionRules_.filter((r) => r.id !== FETCH_BLOCK_FIRST));
  s.send(V.fetchWindow.req);
  await flush(16);
  assert.equal(s.resOf(V.fetchWindow.req.id)[0].error, "rules not held");
  assert.ok(!s.f.tabs_.some((t) => t.id === FETCH_TAB));
  assert.deepEqual(fetchRulesIn(s.f), []);
  // The key's write fails: its error, and the window closes.
  const k = await setup();
  k.f.impl["storage.session.set"] = async () => {
    throw new Error("quota (test)");
  };
  k.send(V.fetchWindow.req);
  await flush(16);
  assert.equal(k.resOf(V.fetchWindow.req.id)[0].error, "quota (test)");
  assert.ok(!k.f.tabs_.some((t) => t.id === FETCH_TAB));
  assert.deepEqual(fetchRulesIn(k.f), []);
  // A link change during the op: the window ends too.
  const l = await setup();
  let release;
  l.f.impl["windows.create"] = (data) => new Promise((resolve) => {
    release = () => {
      const w = structuredClone(WIN);
      l.f.tabs_.push({ id: FETCH_TAB, windowId: w.id, incognito: true, url: "about:blank" });
      l.f.targets_.push({ id: "T" + FETCH_TAB, tabId: FETCH_TAB, type: "page", attached: false });
      resolve({ ...w, ...data, tabs: w.tabs, id: w.id });
    };
  });
  l.send(V.fetchWindow.req);
  await flush(8);
  l.port().fireMessage({ t: "link", up: true });
  await flush(8);
  release();
  await flush(24);
  assert.ok(!l.f.tabs_.some((t) => t.id === FETCH_TAB), "no fetch window survives a link change");
  assert.deepEqual(fetchRulesIn(l.f), []);
  assert.ok(!Object.keys(l.f.storage_.session).some((k2) => k2.startsWith("fetch")));
});

// ---- fetch_end (C4) ----

test("fetch_end: every fetch tab closes (also a popup in another window) before the fetch window's rules go; the key leaves the copy", async () => {
  const s = await setup();
  await s.openFetch();
  await s.popup(62, FETCH_TAB);
  const order = [];
  s.f.impl["debugger.sendCommand"] = async (target, method, params) => {
    const t = s.f.targets_.find((x) => x.id === params?.targetId);
    if (method === "Target.closeTarget") order.push("close " + (t && t.tabId));
    if (method === "Target.closeTarget" && t) s.f.closeTab(t.tabId);
    return method === "Target.closeTarget" ? { success: true } : {};
  };
  s.f.impl["declarativeNetRequest.updateSessionRules"] = async (d) => {
    if ((d.removeRuleIds ?? []).includes(FETCH_RULE_ID) && !(d.addRules ?? []).length) order.push("rules");
    const kept = s.f.sessionRules_.filter((r) => !(d.removeRuleIds ?? []).includes(r.id));
    s.f.sessionRules_ = [...kept, ...structuredClone(d.addRules ?? [])];
  };
  const res = await s.main(V.endReq);
  assert.deepEqual(res, { ...V.endRes, data: { closed: 2 } });
  assert.deepEqual(order.slice().sort(), ["close 61", "close 62", "rules"]);
  assert.equal(order.at(-1), "rules", "the rules go after the tabs closed");
  assert.deepEqual(fetchRulesIn(s.f), []);
  assert.deepEqual(s.f.storage_.session, {}, "no fetch key");
  assert.deepEqual(await s.main({ ...V.endReq, id: "again" }), { t: "res", id: "again", ok: true, data: { closed: 0 } }, "no fetch window: nothing to end");
  // The vector's answer: one fetch tab (Chrome never gives a closed tab's id again: a new window and tab).
  s.f.nextWindow = { ...WIN, id: 63, tabs: [{ ...WIN.tabs[0], id: 64, windowId: 63 }] };
  assert.equal((await s.answer({ ...V.fetchWindow.req, id: "reopen" })).ok, true);
  assert.deepEqual(await s.main({ ...V.endReq, id: "end2" }), { ...V.endRes, id: "end2" });
});

test("fetch_end: while a tab of the fetch stays open, the rules stay and the answer is fetch not closed", async () => {
  const s = await setup();
  await s.openFetch();
  s.f.impl["debugger.sendCommand"] = async () => ({ success: true }); // Chrome drops the close
  s.f.impl["tabs.remove"] = async () => {
    throw new Error("No tab with id");
  };
  s.sendMain(V.endReq);
  await flush(12);
  await s.fire(2000);
  await s.fire(2000);
  assert.deepEqual(s.resOf(V.endReq.id), [{ t: "res", id: V.endReq.id, ok: false, error: "fetch not closed" }]);
  assert.deepEqual(fetchRulesIn(s.f), V.rules, "the rules stay");
});

const mac = (f) => {
  f.impl["runtime.getPlatformInfo"] = async () => ({ os: "mac", arch: "arm64" });
};

test("on a Mac the fetch window's closes have no window rule: with the fetch window as Chrome's only window, fetch_end and the start's sweep open no window; on Linux the rule stays", async () => {
  const s = await setup({ tabs: [], beforeStart: mac });
  await s.openFetch();
  assert.deepEqual(await s.main(V.endReq), V.endRes);
  assert.deepEqual(s.f.tabs_, [], "Chrome keeps running with no window");
  assert.deepEqual(s.f.callsTo("windows.create"), [V.fetchWindow.chrome[1]], "no window but the fetch's");
  assert.equal(s.f.callsTo("tabs.create").length, 0);
  // The start's sweep of a fetch window that a worker before this one left.
  const left = { id: FETCH_TAB, windowId: WIN.id, incognito: true, url: "https://www.example.com/a" };
  const t = await setup({ tabs: [left], copy: { "fetch:60": true }, beforeStart: mac });
  await flush(16);
  assert.deepEqual(t.f.tabs_, [], "the left fetch tab closed");
  assert.equal(t.f.callsTo("windows.create").length + t.f.callsTo("tabs.create").length, 0, "no window and no tab opens");
  // Linux: the window rule opens a window of the default context first.
  const l = await setup({ tabs: [] });
  await l.openFetch();
  assert.deepEqual(await l.main(V.endReq), V.endRes);
  assert.deepEqual(l.f.callsTo("windows.create").slice(1), [[{ url: "about:blank", focused: false }]]);
});

test("on a Mac a fetch_end while a tab of the default context stays opens no window and no tab, as before", async () => {
  const s = await setup({ beforeStart: mac });
  await s.openFetch();
  assert.deepEqual(await s.main(V.endReq), V.endRes);
  assert.deepEqual(s.f.tabs_.map((t) => t.id), [REGULAR.id], "the tab of the default context stays");
  assert.deepEqual(s.f.callsTo("windows.create"), [V.fetchWindow.chrome[1]], "no window but the fetch's");
  assert.equal(s.f.callsTo("tabs.create").length, 0);
});

// ---- on a Mac, a fetch window that asks for it opens minimized (receiver 0.3.28; C10, the fetch window's step 4) ----

// The fetch window's state in Chrome on a Mac, as the job window's Mac tests fake it: a create gives a normal window;
// an update sets the state at once, after `late` more reads, or never (stuck).
function macWindows(f, { stuck = false, getFails = false, updateFails = false, late = 0 } = {}) {
  mac(f);
  f.winState_ = {};
  f.impl["windows.get"] = async (windowId) => {
    if (getFails) throw new Error("No window with id: " + windowId);
    const p = f.lateState_;
    if (p && p.id === windowId && p.reads-- <= 0) {
      f.winState_[windowId] = p.state;
      f.lateState_ = null;
    }
    return { id: windowId, incognito: true, state: f.winState_[windowId] ?? "normal" };
  };
  f.impl["windows.update"] = async (windowId, info) => {
    if (updateFails) throw new Error("update failed");
    if (!stuck && info && info.state) {
      if (late > 0) f.lateState_ = { id: windowId, state: info.state, reads: late };
      else f.winState_[windowId] = info.state;
    }
    return { id: windowId, ...info };
  };
}
const MIN_DATA = { ...V.fetchWindow.req.args[0], state: "minimized" };
const minReq = (id) => ({ ...V.fetchWindow.req, id, args: [MIN_DATA, ...V.fetchWindow.req.args.slice(1)] });
const winCalls = (f, mark) => callsSince(f, mark).filter(([p]) => ["windows.create", "windows.get", "windows.update"].includes(p));
// A request whose answer can wait for the minimize's reads: the timers of MINIMIZE_READ_MS fire one at a time until it comes.
async function askMac(s, req) {
  s.send(req);
  await flush(24);
  let fired = 0;
  while (s.resOf(req.id).length === 0 && fired < MINIMIZE_READS + 5) {
    await s.fire(MINIMIZE_READ_MS);
    await flush(24);
    fired++;
  }
  const got = s.resOf(req.id);
  assert.equal(got.length, 1, `${req.id}: exactly one res`);
  return { res: got[0], fired };
}
async function warnings(fn) {
  const warned = [];
  const warn = console.warn;
  console.warn = (...a) => warned.push(a.join(" "));
  try {
    return { out: await fn(), warned };
  } finally {
    console.warn = warn;
  }
}

test("on a Mac a fetch window whose createData asks state minimized: Chrome gets the caller's createData unchanged, then the receiver minimizes the window before the rules and reads it 100 ms apart until it is minimized; the answer is Chrome's window, with the rules and the key", async () => {
  const s = await setup({ beforeStart: (f) => macWindows(f, { late: 3 }) });
  const mark = s.f.calls.length;
  const req = minReq("mac-min");
  const { out: { res, fired }, warned } = await warnings(() => askMac(s, req));
  assert.deepEqual(res, { ...V.fetchWindow.res, id: req.id }, "Chrome's window");
  assert.deepEqual(s.f.callsTo("windows.create"), [[MIN_DATA]], "the caller's createData, unchanged");
  const read = ["windows.get", [WIN.id]];
  assert.deepEqual(winCalls(s.f, mark), [["windows.create", [MIN_DATA]], ["windows.update", [WIN.id, { state: "minimized" }]], read, read, read, read],
    "create, minimize, then a read every 100 ms until it is minimized");
  assert.equal(fired, 3, "one wait of 100 ms before each read after the first one");
  const calls = callsSince(s.f, mark).map(([p]) => p);
  const created = calls.indexOf("windows.create");
  assert.ok(calls.indexOf("windows.update") < calls.indexOf("declarativeNetRequest.updateSessionRules", created), "the minimize before the rules");
  assert.equal(s.r.map.isFetch(FETCH_TAB), true);
  assert.deepEqual(fetchRulesIn(s.f), V.rules, "the fetch window's rules");
  assert.deepEqual(s.f.storage_.session, V.fetchWindow.copy, "the copy holds the fetch window");
  assert.deepEqual(warned, [], "no warning");
});

test("a fetch window minimizes only on a Mac and only when its createData asks for it: on Linux with state minimized, and on a Mac without state, no update and no read", async () => {
  const l = await setup();
  const at = l.f.calls.length;
  const req = minReq("linux-min");
  assert.deepEqual(await l.answer(req), { ...V.fetchWindow.res, id: req.id });
  assert.deepEqual(winCalls(l.f, at), [["windows.create", [MIN_DATA]]], "Linux: the create only");
  assert.equal(l.r.map.isFetch(FETCH_TAB), true);
  const m = await setup({ beforeStart: (f) => macWindows(f) });
  const mark = m.f.calls.length;
  await m.openFetch();
  assert.deepEqual(winCalls(m.f, mark), [["windows.create", [V.fetchWindow.req.args[0]]]], "a Mac without state: the create only");
  assert.equal(m.r.map.isFetch(FETCH_TAB), true);
});

test("on a Mac a minimize that fails is best effort: an update that rejects, a window that never reaches minimized (at most MINIMIZE_READS reads) and a read that fails each log one warning, and the create still answers the window, with its rules and its key", async () => {
  for (const o of [{ updateFails: true }, { stuck: true }, { getFails: true }]) {
    const s = await setup({ beforeStart: (f) => macWindows(f, o) });
    const mark = s.f.calls.length;
    const req = minReq("mac-fail");
    const { out: { res, fired }, warned } = await warnings(() => askMac(s, req));
    const at = JSON.stringify(o);
    assert.deepEqual(res, { ...V.fetchWindow.res, id: req.id }, `${at}: Chrome's window`);
    assert.equal(warned.length, 1, `${at}: one warning`);
    assert.ok(warned[0].includes("fetch window"), `${at}: the warning names the fetch window`);
    assert.deepEqual(s.f.callsTo("windows.create"), [[MIN_DATA]], `${at}: the caller's createData, unchanged`);
    assert.equal(s.f.callsTo("windows.update").length, 1, `${at}: one update`);
    const reads = s.f.callsTo("windows.get").length;
    assert.equal(reads, o.updateFails ? 0 : o.stuck ? MINIMIZE_READS : 1, `${at}: the reads`);
    assert.equal(fired, o.stuck ? MINIMIZE_READS - 1 : 0, `${at}: the waits`);
    assert.equal(winCalls(s.f, mark).length, 2 + reads, `${at}: no other window call`);
    assert.ok(s.f.tabs_.some((t) => t.id === FETCH_TAB), `${at}: the window stays`);
    assert.equal(s.r.map.isFetch(FETCH_TAB), true, `${at}: the fetch tab`);
    assert.deepEqual(fetchRulesIn(s.f), V.rules, `${at}: the rules are set`);
    assert.deepEqual(s.f.storage_.session, V.fetchWindow.copy, `${at}: the key`);
  }
});

test("a link change ends the fetch window: its tab closes and its rules go; with none open, it makes no chrome call for the fetch", async () => {
  const s = await setup();
  await s.openFetch();
  s.port().fireMessage({ t: "link", up: true });
  await flush(16);
  assert.ok(!s.f.tabs_.some((t) => t.id === FETCH_TAB), "the fetch tab closed");
  assert.deepEqual(fetchRulesIn(s.f), []);
  assert.deepEqual(s.f.storage_.session, {});
  const mark = s.f.calls.length;
  s.port().fireMessage({ t: "link", up: true });
  await flush(16);
  assert.ok(!callsSince(s.f, mark).some(([p, a]) => p === "declarativeNetRequest.updateSessionRules" && (a.removeRuleIds ?? []).includes(FETCH_RULE_ID)), "no removal of fetch rules");
});

test("the worker's start keeps the fetch window's rules 78 to 88 until every incognito tab closed (the copy's fetch window and fetch popup, and a tab whose key never came), then removes them", async () => {
  const left = { id: FETCH_TAB, windowId: WIN.id, incognito: true, url: "https://www.example.com/a" };
  const popup = { id: 62, windowId: 66, incognito: true, url: "https://www.example.com/b" };
  const nokey = { id: 65, windowId: 67, incognito: true, url: "https://www.example.com/c" };
  const order = [];
  const s = await setup({
    tabs: [REGULAR, left, popup, nokey],
    copy: { "fetch:60": true, "fetchtab:62": true, "tab:7": A.scope },
    beforeStart: (f) => {
      f.sessionRules_ = [...structuredClone(fetchRules([FETCH_TAB, 62]))];
      f.impl["declarativeNetRequest.updateSessionRules"] = async (d) => {
        if ((d.removeRuleIds ?? []).includes(FETCH_RULE_ID)) order.push("fetch rules go");
        const kept = f.sessionRules_.filter((r) => !(d.removeRuleIds ?? []).includes(r.id));
        f.sessionRules_ = [...kept, ...structuredClone(d.addRules ?? [])];
      };
      f.impl["debugger.sendCommand"] = async (target, method, params) => {
        if (method !== "Target.closeTarget") return {};
        const t = f.targets_.find((x) => x.id === params.targetId);
        if (t) {
          order.push("close " + t.tabId);
          f.closeTab(t.tabId);
        }
        return { success: true };
      };
    },
  });
  await flush(16);
  assert.ok(!s.f.tabs_.some((t) => t.incognito), "no incognito tab is open");
  assert.ok(s.f.tabs_.some((t) => t.id === 7), "a tab of the default context stays");
  assert.deepEqual(order.slice().sort(), ["close 61", "close 62", "close 65", "fetch rules go"]);
  assert.equal(order.at(-1), "fetch rules go", "the rules go after the closes");
  assert.deepEqual(fetchRulesIn(s.f), []);
  assert.deepEqual(s.f.storage_.session, { "tab:7": A.scope }, "no fetch key is left");
});

test("a full replace after a failed start keeps the fetch window's rules until the fetch's end removes them; a full replace while a fetch window holds them keeps them", async () => {
  const f = makeFakeChrome();
  const rules = new SessionRules(f.chrome, () => new Map(), { setTimer: (fn, ms) => (ms === 2000 ? setTimeout(fn, 0) : null), clearTimer: () => {} });
  f.impl["declarativeNetRequest.getSessionRules"] = () => new Promise(() => {}); // the start's removal never ends: unknown
  await rules.start();
  delete f.impl["declarativeNetRequest.getSessionRules"];
  f.sessionRules_ = [...structuredClone(V.rules), { id: 100, priority: 2, action: { type: "allow" }, condition: { requestDomains: ["example.com"], resourceTypes: ["main_frame"], tabIds: [1] } }];
  assert.equal(rules.fetching, true, "the fetch's end must run");
  await rules.replaceAll();
  assert.deepEqual(f.sessionRules_.filter(isFetchRule), V.rules, "the fetch window's rules stay");
  assert.ok(!f.sessionRules_.some((r) => r.id === 100), "a left scope rule goes");
  await rules.removeFetch();
  await rules.replaceAll();
  assert.deepEqual(f.sessionRules_.filter(isFetchRule), [], "after the fetch's end");
  assert.deepEqual(await rules.setFetch([FETCH_TAB]), V.rules.map((r) => r.id));
  await rules.replaceAll();
  assert.deepEqual(f.sessionRules_.filter(isFetchRule), V.rules);
  // The start of a worker that found them keeps them too.
  const g = makeFakeChrome();
  g.sessionRules_ = structuredClone(V.rules);
  const r2 = new SessionRules(g.chrome, () => new Map());
  await r2.start();
  assert.equal(r2.fetching, true);
  assert.deepEqual(g.sessionRules_.filter(isFetchRule), V.rules, "the start's removal leaves ids 78 to 88");
});

// ---- the fetch tabs: popups, hiding, the guard, the sweep, the floor ----

test("a popup of a fetch tab is a fetch tab: no scope, no bridge.tabScope, its key fetchtab:<id>, and it joins the rules' tabIds; so is a popup of one that closed a moment before; a join that fails closes it", async () => {
  const s = await setup();
  await s.openFetch();
  await s.popup(62, FETCH_TAB);
  assert.equal(s.r.map.isFetch(62), true);
  assert.equal(s.r.map.scopeOf(62), undefined);
  assert.equal(s.r.map.isOrphan(62), false);
  assert.deepEqual(s.r.map.list(), []);
  assert.ok(!s.evs().some((e) => e.ev === "bridge.tabScope"));
  assert.deepEqual(s.f.storage_.session, { ...V.fetchWindow.copy, "fetchtab:62": true });
  const noTab = (id) => (id >= FETCH_BLOCK_FIRST + REFUSED_ADDRESSES.length && id < FETCH_BLOCK_FIRST + 2 * REFUSED_ADDRESSES.length) || id === FETCH_RULE_MAX;
  for (const r of fetchRulesIn(s.f)) assert.deepEqual(r.condition.tabIds, noTab(r.id) ? [-1] : [FETCH_TAB, 62], `rule ${r.id}`);
  // A popup of a fetch tab that closed a moment before is a fetch tab too.
  s.f.closeTab(62);
  await flush();
  await s.popup(68, 62);
  assert.equal(s.r.map.isFetch(68), true, "a kept fetch tab's popup");
  // A join that fails closes the popup.
  s.f.impl["declarativeNetRequest.updateSessionRules"] = async (d) => {
    if ((d.addRules ?? []).some(isFetchRule)) throw new Error("rule refused (test)");
    const kept = s.f.sessionRules_.filter((r) => !(d.removeRuleIds ?? []).includes(r.id));
    s.f.sessionRules_ = [...kept, ...structuredClone(d.addRules ?? [])];
  };
  await s.popup(69, FETCH_TAB);
  await flush(16);
  assert.ok(!s.f.tabs_.some((t) => t.id === 69), "the popup whose join failed closed");
  // The replaced tab of a fetch tab is a fetch tab.
  s.f.chrome.tabs.onReplaced.fire(70, FETCH_TAB);
  await flush();
  assert.equal(s.r.map.isFetch(70), true);
  assert.equal(s.r.map.isFetch(FETCH_TAB), false);
});

test("no client acts on a fetch tab or a fetch window: tabs.update, tabs.remove and Page.close get not an agent tab; windows.update and tabs.create into it get not an agent window; debugger.attach takes it (the service's own session); the eager attach skips it", async () => {
  const s = await setup();
  assert.equal((await s.answer({ id: "eager", op: "bridge.attachNew", args: [true] })).ok, true);
  await s.openFetch();
  s.f.chrome.tabs.onCreated.fire({ id: FETCH_TAB, windowId: WIN.id, incognito: true, url: "", pendingUrl: "about:blank" });
  await flush();
  assert.deepEqual(s.f.callsTo("debugger.attach"), [], "no eager attach");
  assert.equal((await s.answer({ id: "u", op: "tabs.update", args: [FETCH_TAB, { active: true }] })).error, "not an agent tab");
  assert.equal((await s.answer({ id: "rm", op: "tabs.remove", args: [FETCH_TAB] })).error, "not an agent tab");
  assert.equal((await s.answer({ id: "wu", op: "windows.update", args: [WIN.id, { left: 0 }] })).error, "not an agent window");
  assert.equal((await s.answer({ id: "tc", op: "tabs.create", args: [{ url: "about:blank", windowId: WIN.id }, A.scope] })).error, "not an agent window");
  assert.deepEqual((await s.answer({ id: "att", op: "debugger.attach", args: [FETCH_TAB] })).data, { already: false });
  assert.equal((await s.answer({ id: "pc", op: "debugger.sendCommand", args: [{ tabId: FETCH_TAB }, "Page.close", {}] })).error, "not an agent tab");
  assert.ok(s.f.tabs_.some((t) => t.id === FETCH_TAB), "the fetch tab stays");
  assert.equal(s.f.callsTo("windows.update").length, 0);
  assert.ok(!s.f.callsTo("tabs.update").some(([id]) => id === FETCH_TAB));
});

test("the guard skips a fetch tab: any host, no about:blank and no blocked notice (also for a DNR block); set_scopes never closes it", async () => {
  const s = await setup();
  await s.openFetch();
  const nav = { tabId: FETCH_TAB, frameId: 0, url: "https://www.example.org/article" };
  s.f.chrome.webNavigation.onBeforeNavigate.fire(nav);
  s.f.chrome.webNavigation.onCommitted.fire(nav);
  s.f.chrome.webNavigation.onErrorOccurred.fire({ ...nav, url: "http://127.0.0.1/", error: "net::ERR_BLOCKED_BY_CLIENT" });
  await flush(16);
  assert.ok(!s.f.callsTo("tabs.update").some(([id]) => id === FETCH_TAB), "no about:blank");
  assert.deepEqual(s.notices(), [], "no blocked notice");
  await s.set({ ...V.setScopes, scopes: { "my-repo": "md" }, default: null });
  await flush(16);
  assert.ok(s.f.tabs_.some((t) => t.id === FETCH_TAB), "the sweep leaves the fetch tab");
  // A regular tab of no list still gets the guard (the skip is for the fetch tab only).
  s.f.chrome.webNavigation.onBeforeNavigate.fire({ tabId: 7, frameId: 0, url: "https://www.example.org/x" });
  await flush(16);
  assert.ok(s.f.callsTo("tabs.update").some(([id, p]) => id === 7 && p.url === "about:blank"));
});

test("the merge guard's floor holds for a fetch tab: bridge.mergeGuard cannot make it a guarded tab, and the floor never leaves it out", async () => {
  const s = await setup({ tabs: [REGULAR] });
  await s.openFetch();
  assert.equal((await s.answer({ id: "att", op: "debugger.attach", args: [FETCH_TAB] })).ok, true);
  assert.equal((await s.answer({ id: "att7", op: "debugger.attach", args: [7] })).ok, true);
  assert.equal((await s.answer({ id: "g", op: "bridge.mergeGuard", args: [{ hosts: [], tabs: [7, FETCH_TAB] }] })).ok, true);
  const floor = s.f.sessionRules_.find((r) => r.id === FLOOR_RULE_ID);
  assert.deepEqual(floor.condition.excludedTabIds, [7], "the regular bridge tab is guarded; the fetch tab is not");
  assert.deepEqual(floor.condition.requestDomains, ["github.com"]);
  // Even a guarded set that names a fetch tab leaves it under the floor (the rules' own check).
  const f = makeFakeChrome();
  const rules = new SessionRules(f.chrome, () => new Map());
  await rules.start();
  await rules.setFetch([FETCH_TAB]);
  await rules.setGuard([], [FETCH_TAB, 7]);
  assert.deepEqual(f.sessionRules_.find((r) => r.id === FLOOR_RULE_ID).condition.excludedTabIds, [7]);
  // Rule 89 (board ab-v16.100) never leaves out a fetch tab either, also one that the act names.
  f.impl["declarativeNetRequest.getSessionRules"] = async () => structuredClone(f.sessionRules_);
  await rules.setAct({ tabIds: [FETCH_TAB, 31], sendTo: ["https://login.example"] });
  assert.deepEqual(f.sessionRules_.find((r) => r.id === FLOOR_INITIATOR_RULE_ID).condition.excludedTabIds, [31]);
  assert.deepEqual(f.sessionRules_.find((r) => r.id === FLOOR_RULE_ID).condition.excludedTabIds, [7, 31]);
});

// ---- the rules (C5) and the hello (C4) ----

test("the fetch window's rules: rule 78 is rule 8's kind with no host condition; each block refuses every URL of refused and none of allowed, in the fetch tabs and with no tab to another site", () => {
  assert.deepEqual(V.rules, fetchRules([FETCH_TAB]));
  const [allow, ...rest] = V.rules;
  const blocks = rest.slice(0, 8);
  assert.deepEqual(allow, { id: 78, priority: 2, action: { type: "allow" }, condition: { resourceTypes: ["main_frame", "sub_frame", "object"], tabIds: [FETCH_TAB] } });
  assert.deepEqual(blocks.map((r) => r.id), [79, 80, 81, 82, 83, 84, 85, 86]);
  assert.equal(FETCH_RULE_MAX, 88);
  // The socket blocks (review-168 B1): every WebSocket and WebTransport of the fetch tabs, and each one with no tab as 83 to 86 match.
  assert.deepEqual(rest.slice(8), [
    { id: 87, priority: 6, action: { type: "block" }, condition: { resourceTypes: ["websocket", "webtransport"], tabIds: [FETCH_TAB] } },
    { id: 88, priority: 6, action: { type: "block" }, condition: { resourceTypes: ["websocket", "webtransport"], tabIds: [-1], domainType: "thirdParty", excludedInitiatorDomains: ["localhost", "local", "internal"] } },
  ]);
  for (const r of blocks) {
    assert.equal(r.priority, FETCH_BLOCK_PRIORITY);
    assert.equal(r.priority, 6, "above every allow rule");
    assert.deepEqual(r.action, { type: "block" });
    assert.equal(r.condition.isUrlFilterCaseSensitive, true);
    assert.ok(r.condition.resourceTypes.includes("main_frame") && r.condition.resourceTypes.includes("websocket") && r.condition.resourceTypes.length === 15, `rule ${r.id}: every resource type`);
    const tab = r.id < 83;
    assert.deepEqual(r.condition.tabIds, tab ? [FETCH_TAB] : [-1]);
    assert.equal(r.condition.domainType, tab ? undefined : "thirdParty");
    assert.deepEqual(r.condition.excludedInitiatorDomains, tab ? undefined : ["localhost", "local", "internal"], `rule ${r.id}: the local names' workers (review-46 N2)`);
    assert.equal(r.condition.regexFilter, REFUSED_ADDRESSES[(r.id - 79) % 4]);
  }
  // Each pattern is plain RE2 syntax that JavaScript reads the same way (Chromium 156 measured these lists: C5).
  const res = REFUSED_ADDRESSES.map((p) => new RegExp(p));
  for (const u of V.refused) assert.equal(res.filter((re) => re.test(u)).length, 1, `refused by exactly one pattern: ${u}`);
  for (const u of V.allowed) assert.ok(!res.some((re) => re.test(u)), `allowed: ${u}`);
  // Chrome's URL parser writes each refused host as the patterns expect (WHATWG URL: the same canonical form).
  for (const u of V.refused) assert.equal(new URL(u).href, u, `canonical: ${u}`);
  for (const [raw, canon] of [["http://0x7f.1/", "http://127.0.0.1/"], ["http://2130706433/", "http://127.0.0.1/"], ["http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]/"], ["http://FOO.LocalHost./", "http://foo.localhost./"], ["http://[0::1]/", "http://[::1]/"]]) {
    assert.equal(new URL(raw).href, canon);
    assert.ok(res.some((re) => re.test(new URL(raw).href)), `refused after the parser: ${raw}`);
  }
  // Each pattern stays short: Chrome refuses a regexFilter above its compiled size limit (2 KB; all four passed isRegexSupported).
  for (const p of REFUSED_ADDRESSES) assert.ok(p.length <= 200, p);
  // A user part that looks like a refused host is no host (review-46 N4): the host ends at a port of digits or the path.
  for (const u of ["http://a.localhost:pw@example.com/", "http://127.0.0.1:x@example.com/"]) {
    assert.ok(V.allowed.includes(u), `the vector holds ${u}`);
    assert.ok(!res.some((re) => re.test(new URL(u).href)), `allowed: ${u}`);
  }
  for (const u of ["http://127.0.0.1:8080/", "http://a.localhost:3000/x", "http://u@10.1.1.1:81/", "http://x.local./"]) assert.ok(res.some((re) => re.test(u)), `refused: ${u}`);
});

test("rules 83 to 86 leave out a worker of a local name (localhost, local, internal): it reaches another local site while a fetch runs; a worker of an IP literal does not (review-46 N2)", () => {
  assert.deepEqual(FETCH_WORKER_FREE, ["localhost", "local", "internal"]);
  const res = REFUSED_ADDRESSES.map((p) => new RegExp(p));
  const host = (o) => new URL(o).hostname;
  const freed = (initiator) => FETCH_WORKER_FREE.some((d) => host(initiator) === d || host(initiator).endsWith("." + d));
  for (const c of V.localWorkers) {
    assert.ok(res.some((re) => re.test(c.url)), `${c.url}: a refused address`);
    assert.notEqual(host(c.url), host(c.initiator), `${c.url}: another site than ${c.initiator}`);
    assert.ok(freed(c.initiator), `${c.initiator}: an excluded initiator, so no rule of 83 to 86 matches`);
  }
  for (const c of V.ipWorkers) {
    assert.ok(res.some((re) => re.test(c.url)) && !freed(c.initiator), `${c.initiator}: the side effect that stays (C5)`);
  }
  // The fetched page's workers: a public initiator is never left out.
  assert.ok(!freed("https://www.example.com") && !freed("https://localhost.example.com"));
});

test("the hello names the feature fetch, and fetch_end is an op of channel main", () => {
  assert.deepEqual(FEATURES, V.features);
  assert.ok(FEATURES.includes("fetch") && FEATURES.includes("act") && FEATURES.includes("scopes"));
  assert.deepEqual(A.features, V.features, "act.json and fetch.json name the same hello");
});

// ---- review-46: the fix round ----

test("review-46 N1 and 46b B1: no window opens while Chrome still holds the off-the-record profile (after act_end it lives a moment, with the act's cookies, and getAllCookieStores no longer lists it); the probe's exact error lets it open; the act window refuses the same way; any other error or answer refuses", async () => {
  const s = await setup();
  await s.openAct();
  s.f.cookies_ = [{ name: "aw_act_test", value: "test-act-value-1", domain: "staging.example.com", path: "/", storeId: "1" }];
  s.f.otrLingerMs = 60000;
  assert.equal((await s.main(A.endReq)).ok, true, "act_end");
  assert.ok(!s.f.tabs_.some((t) => t.incognito), "no incognito tab is open");
  assert.deepEqual(await s.f.chrome.cookies.getAllCookieStores(), [{ id: "0", tabIds: [7] }], "Chrome lists no other store: a list cannot see the profile");
  const before = s.f.callsTo("windows.create").length;
  assert.equal((await s.answer({ ...V.fetchWindow.req, id: "n1-linger" })).error, "another private window is open");
  assert.equal(s.f.callsTo("windows.create").length, before, "no window opens");
  assert.ok(s.f.callsTo("cookies.getAll").some(([f]) => f.storeId === "1" && !f.domain), "the receiver probed the off-the-record store");
  // Chrome drops the profile: the probe gets Chrome's exact error, and the fetch window opens.
  s.f.dropOtr();
  await s.openFetch({ ...V.fetchWindow.req, id: "n1-open" });
  // The act window the same way: the fetch's profile right after fetch_end refuses it.
  assert.equal((await s.main(V.endReq)).ok, true, "fetch_end");
  const acts = s.f.callsTo("windows.create").length;
  assert.equal((await s.answer({ ...A.actWindow.req, id: "n1-act" })).error, "another private window is open");
  assert.equal(s.f.callsTo("windows.create").length, acts, "no act window opens");
  s.f.dropOtr();
  // Any other error of the probe refuses (fail closed); so does an answer of any form.
  for (const [id, probe] of [["n1-other", async () => { throw new Error("Invalid cookie store id: \"2\"."); }], ["n1-plain", async () => { throw "no Error"; }], ["n1-null", async () => null], ["n1-obj", async () => ({})]]) {
    s.f.impl["cookies.getAll"] = probe;
    assert.equal((await s.answer({ ...V.fetchWindow.req, id })).error, "another private window is open", id);
    assert.equal((await s.answer({ ...A.actWindow.req, id: id + "-act" })).error, "another private window is open", id + "-act");
  }
  assert.equal(s.f.callsTo("windows.create").length, acts, "no window opened");
});

// A worker's start with left rules (the fetch's or the act's) and a left incognito tab 65 that does not
// close: the start's sweep fails and stays owed. Then tab 65 closes, and set_scopes comes.
async function stuckStart(rules) {
  let closable = (id) => id !== 65;
  const s = await setup({
    tabs: [REGULAR, { id: 65, windowId: 67, incognito: true, url: "https://www.example.com/c" }],
    scopes: null,
    beforeStart: (f) => {
      f.sessionRules_ = structuredClone(rules);
      f.impl["debugger.sendCommand"] = async (target, method, params) => {
        if (method !== "Target.closeTarget") return {};
        const t = f.targets_.find((x) => x.id === params.targetId);
        if (t && closable(t.tabId)) f.closeTab(t.tabId);
        return { success: true };
      };
      f.impl["tabs.remove"] = async (id) => {
        if (!closable(id)) throw new Error("No tab with id: " + id);
        f.closeTab(id);
      };
    },
  });
  await flush(16);
  for (let i = 0; i < 6; i++) await s.fire(2000);
  assert.ok(s.f.tabs_.some((t) => t.id === 65), "the left tab stays: the sweep is owed");
  closable = () => true;
  s.f.closeTab(65);
  await flush();
  await s.set(V.setScopes);
  await flush();
  return s;
}

test("review-46 N3: a start's sweep that is still owed never ends the other kind: the fetch's owed sweep leaves an act tab, and the act's owed sweep leaves a fetch tab", async () => {
  const s = await stuckStart(V.rules);
  assert.equal(fetchRulesIn(s.f).length, V.rules.length, "the left fetch rules stay (fail closed)");
  await s.openAct();
  s.send({ ...V.fetchWindow.req, id: "n3-fetch" });
  await flush(16);
  for (let i = 0; i < 3; i++) await s.fire(2000);
  assert.deepEqual(s.resOf("n3-fetch").map((r) => r.error), ["another private window is open"]);
  assert.ok(s.f.tabs_.some((t) => t.id === ACT_TAB), "the act tab stays");
  assert.deepEqual(fetchRulesIn(s.f), [], "the owed end removed the left fetch rules");
  // The other way: the act's owed sweep leaves a fetch tab.
  const t = await stuckStart(A.rules);
  assert.equal(t.f.sessionRules_.filter(isActRule).length, A.rules.length, "the left act rules stay (fail closed)");
  await t.openFetch({ ...V.fetchWindow.req, id: "n3-open" });
  t.send({ ...A.actWindow.req, id: "n3-act" });
  await flush(16);
  for (let i = 0; i < 3; i++) await t.fire(2000);
  assert.deepEqual(t.resOf("n3-act").map((r) => r.error), ["another private window is open"]);
  assert.ok(t.f.tabs_.some((x) => x.id === FETCH_TAB), "the fetch tab stays");
  assert.deepEqual(t.f.sessionRules_.filter(isActRule), [], "the owed end removed the left act rules");
  assert.deepEqual(fetchRulesIn(t.f), V.rules, "the fetch window's rules stay");
});

// ---- review-168: the downloads of a fetch window ----

test("review-168 B2: the receiver cancels every incognito download while a fetch window is open (DownloadItem names no tab); no download of the default context, and none when no fetch window is there", async () => {
  const s = await setup();
  const fire = async (item) => {
    s.f.chrome.downloads.onCreated.fire(item);
    await flush();
  };
  // No fetch window: the operator's incognito download stays (the bridge still refuses a client's cancel of it).
  await fire({ id: 41, incognito: true, state: "in_progress" });
  assert.deepEqual(s.f.callsTo("downloads.cancel"), []);
  await s.openFetch();
  await fire({ id: 42, incognito: true, state: "in_progress" });
  await fire({ id: 43, incognito: false, state: "in_progress" });
  assert.deepEqual(s.f.callsTo("downloads.cancel"), [[42]], "the fetch window's download is cancelled, a download of the default context is not");
  assert.ok(s.evs().some((e) => e.ev === "downloads.onCreated" && e.item.id === 42), "the event still reaches the relay");
  assert.equal((await s.answer({ id: "dc", op: "downloads.cancel", args: [42] })).ok, true, "a client's cancel of a download that is no incognito one in the fake's search goes as before");
  // A cancel that fails logs a line and changes nothing else.
  s.f.impl["downloads.cancel"] = async () => {
    throw new Error("Download must be in progress");
  };
  await fire({ id: 44, incognito: true, state: "in_progress" });
  delete s.f.impl["downloads.cancel"];
  // After fetch_end (and with an act window instead) no incognito download is the fetch's.
  assert.equal((await s.main(V.endReq)).ok, true);
  const n = s.f.callsTo("downloads.cancel").length;
  await fire({ id: 45, incognito: true, state: "in_progress" });
  await s.openAct();
  await fire({ id: 46, incognito: true, state: "in_progress" });
  assert.equal(s.f.callsTo("downloads.cancel").length, n, "no cancel after the fetch window's end, and none for an act");
});

// ---- re-check 46C note 3: the receiver cancels no download of an act ----

// The receiver's removal of the fetch window's rules fails (rules not removed); every other rule call goes on.
function fetchRemovalFails(f) {
  f.impl["declarativeNetRequest.updateSessionRules"] = async (d) => {
    if ((d.removeRuleIds ?? []).includes(FETCH_RULE_ID) && !(d.addRules ?? []).length) throw new Error("Rule failure (test)");
    const kept = f.sessionRules_.filter((r) => !(d.removeRuleIds ?? []).includes(r.id));
    f.sessionRules_ = [...kept, ...structuredClone(d.addRules ?? [])];
  };
}

test("review-46 N5 and 46C note 3: fetch_end answers rules not removed when the rules' removal fails (the tab closed first, the rules stay); an act window still opens, and while its tab is open the receiver cancels no incognito download; after act_end it cancels again until the rules go", async () => {
  const s = await setup();
  await s.openFetch();
  fetchRemovalFails(s.f);
  assert.deepEqual(await s.main(V.endReq), { t: "res", id: V.endReq.id, ok: false, error: "rules not removed" });
  assert.ok(!s.f.tabs_.some((t) => t.id === FETCH_TAB), "the tab closed first");
  assert.deepEqual(fetchRulesIn(s.f), V.rules, "the rules stay");
  assert.equal(s.r.fetchWindow.open, true, "the fetch window's state is there");
  s.f.dropOtr();
  await s.openAct(); // no incognito tab is open, so no fetch tab: the act window opens
  const fire = async (item) => {
    s.f.chrome.downloads.onCreated.fire(item);
    await flush();
  };
  await fire({ id: 47, incognito: true, state: "in_progress" });
  assert.deepEqual(s.f.callsTo("downloads.cancel"), [], "an act tab is open and no fetch tab: the download is the act's (or the operator's)");
  // The act ends; the fetch window's rules are still there: an incognito download is cancelled again (the operator's private window: the limit).
  assert.equal((await s.main(A.endReq)).ok, true);
  await fire({ id: 48, incognito: true, state: "in_progress" });
  assert.deepEqual(s.f.callsTo("downloads.cancel"), [[48]]);
  // The rules go (the next fetch_end): no cancel.
  delete s.f.impl["declarativeNetRequest.updateSessionRules"];
  assert.deepEqual(await s.main({ ...V.endReq, id: "end-again" }), { t: "res", id: "end-again", ok: true, data: { closed: 0 } });
  assert.deepEqual(fetchRulesIn(s.f), []);
  await fire({ id: 49, incognito: true, state: "in_progress" });
  assert.deepEqual(s.f.callsTo("downloads.cancel"), [[48]]);
});

// ---- review-46 N5: the fetch window's copies of the act's paths ----

test("review-46 N5: a new fetch window after a left one whose tab stays answers another private window is open; after one whose rules do not go, rules not removed; the rules stay, and no window opens", async () => {
  const s = await setup();
  await s.openFetch();
  s.f.impl["debugger.sendCommand"] = async () => ({ success: true }); // Chrome drops the close
  s.f.impl["tabs.remove"] = async () => {
    throw new Error("No tab with id");
  };
  const before = s.f.callsTo("windows.create").length;
  s.send({ ...V.fetchWindow.req, id: "left-tab-stays" });
  await flush(12);
  await s.fire(2000);
  await s.fire(2000);
  await flush(12);
  assert.deepEqual(s.resOf("left-tab-stays").map((r) => r.error), ["another private window is open"]);
  assert.ok(s.f.tabs_.some((t) => t.id === FETCH_TAB), "the left tab stays");
  assert.deepEqual(fetchRulesIn(s.f), V.rules, "the rules stay while a tab of the fetch is open");
  delete s.f.impl["debugger.sendCommand"];
  delete s.f.impl["tabs.remove"];
  // The tab closes now, but the rules' removal fails.
  fetchRemovalFails(s.f);
  assert.equal((await s.answer({ ...V.fetchWindow.req, id: "left-rules-stay" })).error, "rules not removed");
  assert.ok(!s.f.tabs_.some((t) => t.id === FETCH_TAB), "the left tab closed first");
  assert.deepEqual(fetchRulesIn(s.f), V.rules, "the rules stay");
  assert.equal(s.f.callsTo("windows.create").length, before, "no window opens");
});

test("review-46 N5: the guard skips a fetch tab that closed or was replaced in the last TOMBSTONE_MS (its late navigation events): no about:blank and no blocked notice", async () => {
  const s = await setup();
  let now = 1000;
  s.r.clock.now = () => now;
  await s.openFetch();
  await s.popup(62, FETCH_TAB);
  s.f.closeTab(FETCH_TAB);
  s.f.chrome.tabs.onReplaced.fire(70, 62);
  await flush();
  const late = async (tabId, url) => {
    s.f.chrome.webNavigation.onBeforeNavigate.fire({ tabId, frameId: 0, url });
    s.f.chrome.webNavigation.onErrorOccurred.fire({ tabId, frameId: 0, url, error: "net::ERR_BLOCKED_BY_CLIENT" });
    await flush(16);
  };
  now += TOMBSTONE_MS - 1;
  await late(FETCH_TAB, "https://www.example.org/late");
  await late(62, "https://www.example.org/late");
  assert.ok(!s.f.callsTo("tabs.update").some(([id]) => id === FETCH_TAB || id === 62), "no about:blank");
  assert.deepEqual(s.notices(), [], "no blocked notice");
  // After TOMBSTONE_MS the closed tab is no fetch tab any more: the guard judges it as any tab of no scope.
  now += 1;
  await late(FETCH_TAB, "https://www.example.org/later");
  assert.ok(s.f.callsTo("tabs.update").some(([id, p]) => id === FETCH_TAB && p.url === "about:blank"), "the skip was the kept fetch tab's");
});

test("review-46 N5: windows.update of a fetch popup's window gets not an agent window (the receiver reads the window first)", async () => {
  const s = await setup();
  await s.openFetch();
  await s.popup(62, FETCH_TAB, 66);
  assert.equal((await s.answer({ id: "wu66", op: "windows.update", args: [66, { left: 0, focused: true }] })).error, "not an agent window");
  assert.deepEqual(s.f.callsTo("windows.get"), [[66]], "the read of the window");
  assert.equal(s.f.callsTo("windows.update").length, 0, "no window moves");
  assert.equal((await s.answer({ id: "wu1", op: "windows.update", args: [1, { left: 0 }] })).ok, true, "a window of the default context still moves");
});

test("review-46 N5: the remove-only call of a failed scope update takes the scope rules out and keeps the fetch window's rules 78 to 88", async () => {
  const f = makeFakeChrome();
  const model = new Map([["md", { entries: ["a.example"], tabIds: [7] }]]);
  const rules = new SessionRules(f.chrome, () => model);
  await rules.start();
  await rules.replaceAll();
  await rules.setFetch([FETCH_TAB]);
  assert.deepEqual(f.sessionRules_.filter(isFetchRule), V.rules);
  f.impl["declarativeNetRequest.updateSessionRules"] = async (d) => {
    if ((d.addRules ?? []).length > 0) throw new Error("Session rule count exceeded.");
    f.sessionRules_ = f.sessionRules_.filter((r) => !(d.removeRuleIds ?? []).includes(r.id));
  };
  model.set("md", { entries: ["a.example"], tabIds: [7, 8] });
  await assert.rejects(rules.replaceLists(["md"]), /Session rule count exceeded/);
  assert.deepEqual(f.callsTo("declarativeNetRequest.updateSessionRules").at(-1), [{ removeRuleIds: [100, 101] }], "the remove-only call");
  assert.ok(!f.sessionRules_.some((r) => r.id >= 100), "every scope rule is out");
  assert.deepEqual(f.sessionRules_.filter(isFetchRule), V.rules, "the fetch window's rules stay");
  assert.equal(rules.fetching, true);
});
