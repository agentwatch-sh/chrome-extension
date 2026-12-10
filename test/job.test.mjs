// The receiver's part of the triggered jobs' job window (contracts C4, C5 and C10; agent-browser's design note
// docs/superpowers/specs/2026-12-08-job-private-window-design.md): the job window, its job tab as an agent tab of the
// job's scope in a private window (its scope rule, bridge.tabScope, the eager attach and the hold, the guard),
// job_cookies, job_end with its download guard, the downloads ops on a job's items, downloads.erase, the one chain of
// private windows and the start's sweep. The receiver is wired as agent/sw.js wires it (test/receiver-harness.mjs), on
// the fake chrome, against the shared vector test/vectors/job.json (and act.json and fetch.json for the other windows).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mainOps } from "../agent/allowlist.js";
import { FETCH_RULE_ID } from "../agent/dnr.js";
import { MINIMIZE_READ_MS, MINIMIZE_READS } from "../agent/job-window.js";
import { FEATURES } from "../agent/link.js";
import { callsSince, flush, startReceiver } from "./receiver-harness.mjs";

const read = (name) => JSON.parse(readFileSync(new URL("./vectors/" + name, import.meta.url), "utf8"));
const V = read("job.json");
const A = read("act.json");
const F = read("fetch.json");
const WIN = V.jobWindow.res.data;
const JOB_TAB = WIN.tabs[0].id; // 71
const ACT_WIN = A.actWindow.res.data;
const ACT_TAB = ACT_WIN.tabs[0].id; // 31
const FETCH_WIN = F.fetchWindow.res.data;
const FETCH_TAB = FETCH_WIN.tabs[0].id; // 61
const REGULAR = { id: 7, windowId: 1, url: "https://www.linkedin.com/feed/" };
const OPERATOR = A.incognitoTab; // 40: the operator's own incognito tab
const closeTargets = (f) => f.callsTo("debugger.sendCommand").filter(([, m]) => m === "Target.closeTarget").map(([t]) => t.tabId);
const jobKeys = (f) => Object.keys(f.storage_.session).filter((k) => k.startsWith("job"));

// windows.create with incognito gives f.nextWindow (else the job window of the vector), with createData's state, as
// Chrome does: each tab of it opens (with a target, so the receiver's close can close it) and fires tabs.onCreated
// before the call answers; Chrome lists the off-the-record cookie store "1" while one is open.
function incognitoWindows(f) {
  f.impl["windows.create"] = async (data) => {
    if (data.incognito !== true) return { id: 800 + f.calls.length, incognito: false, ...data, tabs: [{ id: 850 + f.calls.length, incognito: false }] };
    const w = structuredClone(f.nextWindow ?? WIN);
    f.nextWindow = null;
    if (data.state) w.state = data.state;
    for (const t of w.tabs) {
      f.tabs_.push({ id: t.id, windowId: w.id, incognito: true, url: "about:blank" });
      f.targets_.push({ id: "T" + t.id, tabId: t.id, type: "page", attached: false });
    }
    f.cookieStores_ = [{ id: "0", tabIds: f.tabs_.filter((t) => !t.incognito).map((t) => t.id) }, { id: "1", tabIds: f.tabs_.filter((t) => t.incognito).map((t) => t.id) }];
    for (const t of w.tabs) f.chrome.tabs.onCreated.fire({ ...t });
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
  // A bridge request and its one res.
  s.ask = async (req, n = 24) => {
    s.send({ t: "req", ...req });
    await flush(n);
    const got = s.resOf(req.id);
    assert.equal(got.length, 1, `${req.id}: exactly one res`);
    return got[0];
  };
  // A request of channel main and its one res (no ch).
  s.main = async (req, n = 24) => {
    s.sendMain(req);
    await flush(n);
    const got = s.port().posted.filter((m) => m.t === "res" && m.id === req.id);
    assert.equal(got.length, 1, `${req.id}: exactly one res`);
    return got[0];
  };
  s.openJob = async (req = V.jobWindow.req) => {
    const res = await s.ask(req);
    assert.deepEqual(res, { ...V.jobWindow.res, id: req.id }, "the job window");
    return res;
  };
  s.openAct = async () => {
    s.f.nextWindow = ACT_WIN;
    const res = await s.ask(A.actWindow.req);
    assert.deepEqual(res, A.actWindow.res, "the act window");
  };
  s.openFetch = async () => {
    s.f.nextWindow = FETCH_WIN;
    const res = await s.ask(F.fetchWindow.req);
    assert.deepEqual(res, F.fetchWindow.res, "the fetch window");
  };
  // A popup of a tab: Chrome's tabs.onCreated (with its openerTabId), then its navigation target.
  s.popup = async (tabId, sourceTabId, { windowId = 72, created = true } = {}) => {
    const tab = { id: tabId, windowId, incognito: true, url: "", openerTabId: sourceTabId };
    s.f.tabs_.push({ ...tab, url: "about:blank" });
    s.f.targets_.push({ id: "T" + tabId, tabId, type: "page", attached: false });
    if (created) s.f.chrome.tabs.onCreated.fire(tab);
    s.f.chrome.webNavigation.onCreatedNavigationTarget.fire({ tabId, sourceTabId, sourceFrameId: 0, url: "about:blank" });
    await flush(16);
  };
  return s;
}

// ---- the job window (C10) ----

test("the job window: windows.create with the mark job opens an incognito window whose tab is an agent tab of the job's scope: its scope rule, in bridge.tabScopes, with no copy key tab:<id>", async () => {
  const s = await setup();
  const mark = s.f.calls.length;
  await s.openJob();
  const calls = callsSince(s.f, mark).map(([p]) => p);
  assert.ok(calls.indexOf("extension.isAllowedIncognitoAccess") < calls.indexOf("tabs.query"), "the incognito check first");
  assert.ok(calls.indexOf("tabs.query") < calls.indexOf("windows.create"), "the check of other incognito tabs before the window");
  assert.ok(calls.indexOf("cookies.getAll") < calls.indexOf("windows.create"), "the probe of store 1 before the window");
  assert.deepEqual(s.f.callsTo("windows.create"), [V.jobWindow.chrome[1]], "Chrome gets createData; the scope and the mark stay in the receiver");
  assert.equal(s.r.map.scopeOf(JOB_TAB), V.scope, "the job tab has the job's scope");
  assert.equal(s.r.map.isJob(JOB_TAB), true);
  assert.deepEqual(s.r.map.list(), V.jobWindow.tabScopes, "bridge.tabScopes names the job tab");
  assert.deepEqual((await s.ask({ id: "ts", op: "bridge.tabScopes", args: [] })).data, V.jobWindow.tabScopes);
  assert.deepEqual(s.f.storage_.session, V.jobWindow.copy, "the copy holds the job window, not the job tab");
  assert.deepEqual(s.f.sessionRules_.find((r) => r.id === 100).condition.tabIds, [JOB_TAB], "the scope's main-frame rule holds the job tab");
  assert.ok(!s.f.sessionRules_.some((r) => r.id >= 10 && r.id <= 88), "no rule of the act and no rule of the fetch window (no rule 78)");
  // On a Mac: state minimized and focused false go to Chrome as they came.
  const m = await setup();
  assert.deepEqual(await m.ask(V.macWindow.req), V.macWindow.res);
  assert.deepEqual(m.f.callsTo("windows.create"), [V.macWindow.chrome[1]]);
});

test("the window's own checks: each windowErrors vector gets its error, no job tab and no job key stay, and the other windows stay", async () => {
  for (const v of V.windowErrors) {
    const s = await setup({ tabs: [REGULAR, ...(v.setup === "another incognito tab" ? [OPERATOR] : [])] });
    if (v.setup === "no incognito access") s.f.incognitoAllowed = false;
    if (v.setup === "no window") s.f.impl["windows.create"] = async () => undefined;
    if (v.setup === "act window") await s.openAct();
    if (v.setup === "fetch window") await s.openFetch();
    const before = s.f.callsTo("windows.create").length;
    const checks = s.f.callsTo("extension.isAllowedIncognitoAccess").length;
    const res = await s.ask(v.req);
    assert.deepEqual(res, { t: "res", ch: "bridge", id: v.req.id, ok: false, error: v.error }, v.req.id);
    if (v.setup !== "no window") assert.equal(s.f.callsTo("windows.create").length, before, `${v.req.id}: no window opens`);
    if (["bad args", "no list for this scope"].includes(v.error)) assert.equal(s.f.callsTo("extension.isAllowedIncognitoAccess").length, checks, `${v.req.id}: no chrome call`);
    assert.equal(s.r.map.isJob(JOB_TAB), false, `${v.req.id}: no job tab`);
    assert.deepEqual(jobKeys(s.f), [], `${v.req.id}: no job key`);
    if (v.setup === "act window") assert.ok(s.f.tabs_.some((t) => t.id === ACT_TAB) && s.r.map.isAct(ACT_TAB), `${v.req.id}: the act window stays`);
    if (v.setup === "fetch window") assert.ok(s.f.tabs_.some((t) => t.id === FETCH_TAB) && s.r.map.isFetch(FETCH_TAB), `${v.req.id}: the fetch window stays`);
    if (v.setup === "another incognito tab") assert.ok(s.f.tabs_.some((t) => t.id === OPERATOR.id), `${v.req.id}: the operator's tab stays`);
  }
});

test("Chrome's result must be an incognito window with a tab: a window of the default context closes, and the op answers not allowed in incognito", async () => {
  const s = await setup();
  s.f.impl["windows.create"] = async (data) => {
    s.f.tabs_.push({ id: 78, windowId: 79, url: "about:blank" });
    s.f.targets_.push({ id: "T78", tabId: 78, type: "page", attached: false });
    return { ...data, id: 79, incognito: false, tabs: [{ id: 78, windowId: 79, incognito: false }] };
  };
  assert.equal((await s.ask({ ...V.jobWindow.req, id: "regular" })).error, "not allowed in incognito");
  assert.ok(!s.f.tabs_.some((t) => t.id === 78), "the window's tab closed");
  assert.equal(s.r.map.has(78), false);
  assert.deepEqual(jobKeys(s.f), []);
});

test("a left job window ends before the next one: its tab closes by the receiver's close and its key goes; while Chrome still holds the private context the window waits", async () => {
  const s = await setup();
  await s.openJob();
  s.f.nextWindow = { ...WIN, id: 73, tabs: [{ ...WIN.tabs[0], id: 74, windowId: 73 }] };
  s.f.otrLingerMs = 60000;
  assert.equal((await s.ask({ ...V.jobWindow.req, id: "second" })).error, "another private window is open", "the left window's context still lives");
  assert.deepEqual(closeTargets(s.f), [JOB_TAB], "the left job tab closed, with no beforeunload");
  assert.equal(s.r.map.isJob(JOB_TAB), false);
  assert.equal(s.r.map.has(JOB_TAB), false);
  assert.deepEqual(s.f.storage_.session, {});
  s.f.dropOtr();
  assert.equal((await s.ask({ ...V.jobWindow.req, id: "third" })).ok, true, "the next job window, once Chrome dropped the context");
  assert.deepEqual(s.f.storage_.session, { "job:73": true });
  assert.equal(s.r.map.isJob(74), true);
});

test("one chain of private windows: a job window never ends an act or a fetch window; an act window and a fetch window end a left job window before they open", async () => {
  for (const [kind, open, req, tab] of [["act", "openAct", A.actWindow.req, ACT_TAB], ["fetch", "openFetch", F.fetchWindow.req, FETCH_TAB]]) {
    const s = await setup();
    await s[open]();
    assert.equal((await s.ask({ ...V.jobWindow.req, id: "job-during-" + kind })).error, "another private window is open");
    assert.ok(s.f.tabs_.some((t) => t.id === tab), `the job does not end the ${kind} window`);
    // A left job window (its job_end failed): the act's or the fetch's open ends it first.
    const t = await setup();
    await t.openJob();
    t.f.otrLingerMs = 60000;
    t.f.nextWindow = kind === "act" ? ACT_WIN : FETCH_WIN;
    assert.equal((await t.ask({ ...req, id: kind + "-1" })).error, "another private window is open", "Chrome still holds the job's context a moment");
    assert.deepEqual(closeTargets(t.f), [JOB_TAB], `the ${kind} window's open closed the left job tab`);
    assert.deepEqual(jobKeys(t.f), []);
    t.f.dropOtr();
    assert.equal((await t.ask({ ...req, id: kind + "-2" })).ok, true, `the ${kind} window opens`);
  }
  // Both in the same moment: the second one's check of the incognito tabs comes after the first one's window.
  const b = await setup();
  b.send({ ...V.jobWindow.req, id: "both-job" });
  b.f.nextWindow = null;
  b.send({ ...V.jobWindow.req, id: "both-job-2" });
  await flush(32);
  assert.deepEqual([...b.resOf("both-job"), ...b.resOf("both-job-2")].map((r) => r.ok), [true, false]);
});

test("the fail-closed paths of windows.create: a failed rule update, a failed key write, a sweep and a link change during the op end the job window", async () => {
  // The scope rule's update fails: its error, and the window closes.
  const s = await setup();
  s.f.impl["declarativeNetRequest.updateSessionRules"] = async (d) => {
    if ((d.addRules ?? []).some((r) => (r.condition.tabIds ?? []).includes(JOB_TAB))) throw new Error("rule refused (test)");
    const kept = s.f.sessionRules_.filter((r) => !(d.removeRuleIds ?? []).includes(r.id));
    s.f.sessionRules_ = [...kept, ...structuredClone(d.addRules ?? [])];
  };
  assert.equal((await s.ask(V.jobWindow.req)).ok, false);
  assert.ok(!s.f.tabs_.some((t) => t.id === JOB_TAB), "the window closed");
  assert.equal(s.r.map.has(JOB_TAB), false);
  assert.deepEqual(jobKeys(s.f), []);
  // The window key's write fails: its error, and the window closes.
  const k = await setup();
  k.f.impl["storage.session.set"] = async (items) => {
    if (Object.hasOwn(items, "job:70")) throw new Error("quota (test)");
    Object.assign(k.f.storage_.session, structuredClone(items));
  };
  assert.equal((await k.ask(V.jobWindow.req)).error, "quota (test)");
  assert.equal(k.f.callsTo("windows.create").length, 1, "the window opened");
  assert.ok(!k.f.tabs_.some((t) => t.id === JOB_TAB), "and closed");
  assert.equal(k.r.map.isJob(JOB_TAB), false);
  assert.deepEqual(jobKeys(k.f), [], "no job key stays (job:opening went too)");
  // A sweep during the op: the scope has no list at the entry write.
  const w = await setup();
  let release;
  w.f.impl["windows.create"] = (data) => new Promise((resolve) => {
    release = () => {
      w.f.tabs_.push({ id: JOB_TAB, windowId: WIN.id, incognito: true, url: "about:blank" });
      w.f.targets_.push({ id: "T" + JOB_TAB, tabId: JOB_TAB, type: "page", attached: false });
      resolve({ ...structuredClone(WIN), ...data, id: WIN.id });
    };
  });
  w.send(V.jobWindow.req);
  await flush(8);
  await w.set({ ...V.setScopes, scopes: { ...V.setScopes.scopes, [V.scope]: null } });
  release();
  await flush(32);
  assert.equal(w.resOf(V.jobWindow.req.id)[0].error, "no list for this scope");
  assert.ok(!w.f.tabs_.some((t) => t.id === JOB_TAB), "the window closed");
  assert.deepEqual(jobKeys(w.f), []);
  // A link change during the op: the window ends too.
  const l = await setup();
  l.f.impl["windows.create"] = (data) => new Promise((resolve) => {
    release = () => {
      l.f.tabs_.push({ id: JOB_TAB, windowId: WIN.id, incognito: true, url: "about:blank" });
      l.f.targets_.push({ id: "T" + JOB_TAB, tabId: JOB_TAB, type: "page", attached: false });
      resolve({ ...structuredClone(WIN), ...data, id: WIN.id });
    };
  });
  l.send(V.jobWindow.req);
  await flush(8);
  l.port().fireMessage({ t: "link", up: true });
  await flush(8);
  release();
  await flush(32);
  assert.ok(!l.f.tabs_.some((t) => t.id === JOB_TAB), "no job window survives a link change");
  assert.equal(l.r.map.isJob(JOB_TAB), false);
  assert.deepEqual(jobKeys(l.f), []);
});

// ---- the job tab: an agent tab of the job's scope in a private window (C5, C10) ----

test("the eager attach takes the job window's tab and a job popup, with the hold; any other incognito tab stays unattached, also one that comes during the job window's open", async () => {
  const s = await setup();
  assert.equal((await s.ask({ id: "eager", op: "bridge.attachNew", args: [true] })).ok, true);
  await s.openJob();
  await flush(16);
  assert.deepEqual(s.f.callsTo("debugger.attach").map(([t]) => t.tabId), [JOB_TAB], "the job tab is attached eagerly");
  assert.ok(s.f.callsTo("debugger.sendCommand").some(([t, m]) => t.tabId === JOB_TAB && m === "Fetch.enable"), "its hold is on");
  const created = s.evs().find((e) => e.ev === "tabs.onCreated" && e.tab.id === JOB_TAB);
  assert.deepEqual([created.attached, created.held], [true, true]);
  // A popup of the job tab: a job tab, attached eagerly with its hold.
  await s.popup(72, JOB_TAB);
  assert.equal(s.r.map.isJob(72), true);
  assert.ok(s.f.callsTo("debugger.attach").some(([t]) => t.tabId === 72), "the job popup is attached eagerly");
  // The operator's incognito tab (no opener): never attached.
  s.f.tabs_.push({ ...OPERATOR });
  s.f.chrome.tabs.onCreated.fire({ ...OPERATOR });
  await flush(16);
  assert.ok(!s.f.callsTo("debugger.attach").some(([t]) => t.tabId === OPERATOR.id), "no attach of the operator's tab");
  // An incognito tab that comes while a job window opens and is not its tab: attached for a moment, then detached.
  const t = await setup();
  assert.equal((await t.ask({ id: "eager", op: "bridge.attachNew", args: [true] })).ok, true);
  const plain = t.f.impl["windows.create"];
  t.f.impl["windows.create"] = async (data) => {
    t.f.tabs_.push({ id: 90, windowId: 91, incognito: true, url: "about:blank" });
    t.f.targets_.push({ id: "T90", tabId: 90, type: "page", attached: false });
    t.f.chrome.tabs.onCreated.fire({ id: 90, windowId: 91, incognito: true, url: "" });
    await flush(4);
    return plain(data);
  };
  await t.openJob();
  await flush(24);
  const ev90 = t.evs().find((e) => e.ev === "tabs.onCreated" && e.tab.id === 90);
  assert.deepEqual([ev90.attached, ev90.held], [false, false], "the stray tab is no bridge tab");
  const attaches = t.f.callsTo("debugger.attach").map(([x]) => x.tabId).filter((id) => id === 90).length;
  const detaches = t.f.callsTo("debugger.detach").map(([x]) => x.tabId).filter((id) => id === 90).length;
  assert.equal(attaches, detaches, "each attach of the stray tab is detached");
  assert.equal(t.r.map.isJob(90), false);
  assert.equal(t.r.map.isJob(JOB_TAB), true);
});

test("a popup of a job tab is a job tab: its opener's scope, bridge.tabScope, the key jobtab:<id> and no key tab:<id>, in bridge.tabScopes; so is a popup of one that closed a moment before", async () => {
  const s = await setup();
  await s.openJob();
  await s.popup(72, JOB_TAB);
  assert.equal(s.r.map.isJob(72), true);
  assert.equal(s.r.map.scopeOf(72), V.scope);
  assert.deepEqual(s.evs().filter((e) => e.ev === "bridge.tabScope").map((e) => [e.tabId, e.scope]), [[72, V.scope]]);
  assert.deepEqual(s.f.storage_.session, { ...V.jobWindow.copy, "jobtab:72": true }, "its key jobtab:72, no tab:72");
  assert.deepEqual(s.r.map.list().map((e) => e.tabId).sort(), [JOB_TAB, 72]);
  assert.deepEqual(s.f.sessionRules_.find((r) => r.id === 100).condition.tabIds.slice().sort(), [JOB_TAB, 72], "the scope rule holds the popup");
  // A popup of a job tab that closed a moment before.
  s.f.closeTab(72);
  await flush();
  await s.popup(75, 72, { created: false });
  assert.equal(s.r.map.isJob(75), true);
  // A popup of a job tab whose scope lost its list: it closes (the orphan set).
  const o = await setup();
  await o.openJob();
  await o.set({ ...V.setScopes, scopes: { ...V.setScopes.scopes, [V.scope]: null } });
  await flush(16);
  await o.popup(76, JOB_TAB, { created: false });
  assert.equal(o.r.map.isJob(76), false);
  assert.ok(!o.f.tabs_.some((t) => t.id === 76), "the popup closed");
});

test("no client closes or selects the job window's first tab or moves its window: tabs.update, tabs.remove and Page.close get not an agent tab; windows.update and tabs.create into it get not an agent window; debugger.attach takes it", async () => {
  const s = await setup();
  await s.openJob();
  assert.deepEqual((await s.ask({ id: "att", op: "debugger.attach", args: [JOB_TAB] })).data, { already: false });
  assert.equal((await s.ask({ id: "u", op: "tabs.update", args: [JOB_TAB, { active: true }] })).error, "not an agent tab");
  assert.equal((await s.ask({ id: "rm", op: "tabs.remove", args: [JOB_TAB] })).error, "not an agent tab");
  assert.equal((await s.ask({ id: "pc", op: "debugger.sendCommand", args: [{ tabId: JOB_TAB }, "Page.close", {}] })).error, "not an agent tab");
  assert.equal((await s.ask({ id: "wu", op: "windows.update", args: [WIN.id, { state: "normal" }] })).error, "not an agent window");
  assert.equal((await s.ask({ id: "tc", op: "tabs.create", args: [{ url: "about:blank", windowId: WIN.id }, V.scope] })).error, "not an agent window");
  assert.equal((await s.ask({ id: "cmd", op: "debugger.sendCommand", args: [{ tabId: JOB_TAB }, "Page.navigate", { url: "https://www.linkedin.com/feed/x" }] })).ok, true, "the job's own commands go");
  assert.ok(s.f.tabs_.some((t) => t.id === JOB_TAB), "the job tab stays");
  assert.equal(s.f.callsTo("windows.update").length, 0);
});

test("only job_end closes the job window's first tab (also the tab that replaces it); a job popup, also one in the job window, closes by tabs.remove or a Page.close on its own session, as the job closes a popup today; tabs.update of any job tab is refused", async () => {
  const s = await setup();
  await s.openJob();
  await s.popup(72, JOB_TAB);
  await s.popup(73, JOB_TAB, { windowId: WIN.id });
  assert.equal(s.r.map.isJob(72) && s.r.map.isJob(73), true);
  assert.equal((await s.ask({ id: "rm-first", op: "tabs.remove", args: [JOB_TAB] })).error, "not an agent tab");
  assert.equal((await s.ask({ id: "u72", op: "tabs.update", args: [72, { active: true }] })).error, "not an agent tab");
  assert.equal((await s.ask({ id: "rm72", op: "tabs.remove", args: [72] })).ok, true, "a popup in its own window closes");
  assert.ok(!s.f.tabs_.some((t) => t.id === 72));
  assert.equal((await s.ask({ id: "att73", op: "debugger.attach", args: [73] })).ok, true);
  assert.equal((await s.ask({ id: "pc73", op: "debugger.sendCommand", args: [{ tabId: 73 }, "Page.close", {}] })).ok, true, "a popup in the job window closes by its Page.close");
  assert.ok(s.f.callsTo("debugger.sendCommand").some(([t, m]) => t.tabId === 73 && m === "Page.close"));
  s.f.closeTab(73); // Chrome closes the page
  await flush();
  assert.equal((await s.ask({ id: "att-first", op: "debugger.attach", args: [JOB_TAB] })).ok, true);
  assert.equal((await s.ask({ id: "pc-first", op: "debugger.sendCommand", args: [{ tabId: JOB_TAB }, "Page.close", {}] })).error, "not an agent tab");
  // Chrome replaces the first tab: the added tab is the window's first tab now.
  s.f.tabs_ = s.f.tabs_.filter((t) => t.id !== JOB_TAB);
  s.f.tabs_.push({ id: 80, windowId: WIN.id, incognito: true, url: "https://www.linkedin.com/feed/x" });
  s.f.targets_.push({ id: "T80", tabId: 80, type: "page", attached: false });
  s.f.chrome.tabs.onReplaced.fire(80, JOB_TAB);
  await flush(16);
  assert.equal(s.r.map.isJob(80), true);
  assert.equal((await s.ask({ id: "rm80", op: "tabs.remove", args: [80] })).error, "not an agent tab");
  assert.ok(s.f.tabs_.some((t) => t.id === 80));
  assert.deepEqual(await s.main(V.endReq), V.endRes, "job_end closes the first tab");
  assert.ok(!s.f.tabs_.some((t) => t.id === 80));
});

test("the guard acts on a job tab as on an agent tab: a host off its list gets about:blank and a blocked notice with the job's scope; set_scopes never closes a job tab", async () => {
  const s = await setup();
  await s.openJob();
  s.f.chrome.webNavigation.onBeforeNavigate.fire({ tabId: JOB_TAB, frameId: 0, url: "https://tracker.example/x" });
  await flush(16);
  assert.ok(s.f.callsTo("tabs.update").some(([id, p]) => id === JOB_TAB && p.url === "about:blank"), "about:blank");
  assert.deepEqual(s.notices().map((n) => [n.tab, n.host, n.scope]), [[JOB_TAB, "tracker.example", V.scope]]);
  // A list that no longer covers the tab's page, and then no list: the job tab stays (only job_end closes it).
  s.f.tabs_.find((t) => t.id === JOB_TAB).url = "https://www.linkedin.com/feed/x";
  await s.set({ ...V.setScopes, lists: { li: ["other.example"] } });
  await flush(16);
  await s.set({ ...V.setScopes, scopes: { ...V.setScopes.scopes, [V.scope]: null } });
  await flush(16);
  assert.ok(s.f.tabs_.some((t) => t.id === JOB_TAB), "the closing rule and the sweep leave the job tab");
  assert.ok(!s.f.sessionRules_.some((r) => r.id >= 100 && (r.condition.tabIds ?? []).includes(JOB_TAB)), "no scope rule names it now (fail closed)");
});

test("on a Mac a job's closes have no window rule: with the job window as Chrome's only window, job_end and a job popup's close open no window; on Linux the rule stays", async () => {
  // Step 7 (receiver 0.3.25) reads the window: Chrome minimized it at its show (shape A).
  const mac = (f) => macWindows(f, { firstState: "minimized" });
  const s = await setup({ tabs: [], beforeStart: mac });
  assert.deepEqual(await s.ask(V.macShapeA.req), V.macShapeA.res);
  await s.popup(72, JOB_TAB);
  assert.equal((await s.ask({ id: "rm72", op: "tabs.remove", args: [72] })).ok, true);
  assert.ok(!s.f.tabs_.some((t) => t.id === 72));
  assert.deepEqual(await s.main(V.endReq), V.endRes);
  assert.deepEqual(s.f.tabs_, [], "Chrome keeps running with no window");
  assert.deepEqual(s.f.callsTo("windows.create"), [V.macShapeA.chrome[0][1]], "no window but the job's");
  assert.equal(s.f.callsTo("tabs.create").length, 0);
  // Linux: the window rule opens a window of the default context first, at the popup's close and at job_end.
  const l = await setup({ tabs: [] });
  await l.openJob();
  await l.popup(72, JOB_TAB);
  assert.equal((await l.ask({ id: "rm72", op: "tabs.remove", args: [72] })).ok, true);
  assert.deepEqual(await l.main(V.endReq), V.endRes);
  assert.deepEqual(l.f.callsTo("windows.create").slice(1), [[{ url: "about:blank", focused: false }], [{ url: "about:blank", focused: false }]]);
});

// ---- job_cookies and job_end (C4) ----

test("job_cookies: the default store's cookies of the site and its subdomains go into the job tab's store; the answer is a count, never a value", async () => {
  const s = await setup();
  await s.openJob();
  s.f.cookies_ = structuredClone(V.cookies);
  const res = await s.main(V.cookiesReq);
  assert.deepEqual(res, V.cookiesRes);
  assert.ok(!JSON.stringify(res).includes("made-up"), "no cookie value in the answer");
  assert.deepEqual(s.f.callsTo("cookies.set").map(([d]) => d), V.cookiesSet);
  assert.deepEqual(s.f.callsTo("cookies.getAll").filter(([f]) => f.domain).map(([f]) => [f.storeId, f.domain]), [["0", "linkedin.com"], ["0", "linkedin.com"]], "only the default store is read, for the domain");
});

test("job_cookies: each badCookies vector gets its error; a job tab in the default store gets no cookie store; a failed write gets cookies failed", async () => {
  const s = await setup();
  await s.openJob();
  s.f.cookies_ = structuredClone(V.cookies);
  for (const v of V.badCookies) assert.deepEqual(await s.main(v.req), { t: "res", id: v.req.id, ok: false, error: v.error }, v.note);
  assert.ok(!s.f.callsTo("cookies.getAll").some(([f]) => f.domain), "no read of the default store for a refused request");
  assert.deepEqual((await s.main({ ...V.cookiesReq, id: "jc-sub", domain: "www.linkedin.com" })).data, { count: 3 }, "a subdomain of the list's site is covered");
  s.f.cookieStores_ = [{ id: "0", tabIds: [7, JOB_TAB] }];
  assert.deepEqual(await s.main({ ...V.cookiesReq, id: "jc6" }), { t: "res", id: "jc6", ok: false, error: "no cookie store" });
  assert.equal(s.f.callsTo("cookies.set").length, 3, "only the three cookies of the subdomain");
  s.f.cookieStores_ = [{ id: "0", tabIds: [7] }, { id: "1", tabIds: [JOB_TAB] }];
  s.f.impl["cookies.set"] = async () => {
    throw new Error("set failed (test)");
  };
  assert.deepEqual(await s.main({ ...V.cookiesReq, id: "jc7" }), { t: "res", id: "jc7", ok: false, error: "cookies failed" });
  // An act tab is no job tab.
  const a = await setup();
  await a.openAct();
  assert.deepEqual(await a.main({ ...V.cookiesReq, id: "jc8", tab: ACT_TAB }), { t: "res", id: "jc8", ok: false, error: "not a job tab" });
});

test("job_end: each download of the job still in progress is cancelled, then every job tab closes (also a popup in another window), then the keys leave the copy", async () => {
  const s = await setup();
  await s.openJob();
  await s.popup(72, JOB_TAB);
  const order = [];
  s.f.impl["downloads.search"] = async (q) => {
    order.push("search " + JSON.stringify(q));
    return [{ id: 9, incognito: true, state: "in_progress" }, { id: 5, incognito: false, state: "in_progress" }];
  };
  s.f.impl["downloads.cancel"] = async (id) => {
    order.push("cancel " + id);
  };
  s.f.impl["debugger.sendCommand"] = async (target, method, params) => {
    if (method !== "Target.closeTarget") return {};
    const t = s.f.targets_.find((x) => x.id === params.targetId);
    order.push("close " + (t && t.tabId));
    if (t) s.f.closeTab(t.tabId);
    return { success: true };
  };
  assert.deepEqual(await s.main(V.endReq), { ...V.endRes, data: { closed: 2 } });
  assert.deepEqual(order.slice(0, 2), ['search {"state":"in_progress"}', "cancel 9"], "the download guard first; a download of the default context stays");
  assert.deepEqual(order.slice(2).sort(), ["close 71", "close 72"]);
  assert.deepEqual(s.f.storage_.session, {}, "no job key");
  assert.equal(s.r.map.isJob(JOB_TAB), false);
  const searches = s.f.callsTo("downloads.search").length;
  assert.deepEqual(await s.main({ ...V.endReq, id: "again" }), { t: "res", id: "again", ok: true, data: { closed: 0 } }, "no job window: nothing to end");
  assert.equal(s.f.callsTo("downloads.search").length, searches, "and no download is cancelled");
  // The vector's answer: one job tab.
  s.f.dropOtr();
  s.f.nextWindow = { ...WIN, id: 73, tabs: [{ ...WIN.tabs[0], id: 74, windowId: 73 }] };
  assert.equal((await s.ask({ ...V.jobWindow.req, id: "reopen" })).ok, true);
  assert.deepEqual(await s.main({ ...V.endReq, id: "end2" }), { ...V.endRes, id: "end2" });
});

test("job_end answers job not closed when the guard's read of the downloads fails: no tab closes, and the key stays", async () => {
  const s = await setup();
  await s.openJob();
  s.f.impl["downloads.search"] = async () => {
    throw new Error("search failed (test)");
  };
  assert.deepEqual(await s.main(V.endReq), { t: "res", id: V.endReq.id, ok: false, error: "job not closed" });
  assert.deepEqual(closeTargets(s.f), []);
  assert.equal(s.f.callsTo("downloads.cancel").length, 0);
  assert.ok(s.f.tabs_.some((t) => t.id === JOB_TAB));
  assert.deepEqual(s.f.storage_.session, V.jobWindow.copy);
  // The next job window's open, which ends the left one first, answers another private window is open.
  assert.equal((await s.ask({ ...V.jobWindow.req, id: "next" })).error, "another private window is open");
  delete s.f.impl["downloads.search"];
  assert.deepEqual(await s.main({ ...V.endReq, id: "again" }), { ...V.endRes, id: "again" });
});

test("job_end answers job not closed while a job tab stays open, and when a download's cancel fails (then no tab closes)", async () => {
  const s = await setup();
  await s.openJob();
  s.f.impl["downloads.search"] = async () => [{ id: 9, incognito: true, state: "in_progress" }];
  s.f.impl["downloads.cancel"] = async () => {
    throw new Error("cancel failed (test)");
  };
  assert.deepEqual(await s.main(V.endReq), { t: "res", id: V.endReq.id, ok: false, error: "job not closed" });
  assert.deepEqual(closeTargets(s.f), [], "no close while a download of the job may still run");
  assert.ok(s.f.tabs_.some((t) => t.id === JOB_TAB));
  assert.deepEqual(s.f.storage_.session, V.jobWindow.copy, "the key stays");
  delete s.f.impl["downloads.cancel"];
  s.f.impl["debugger.sendCommand"] = async () => ({ success: true }); // Chrome drops the close
  s.f.impl["tabs.remove"] = async () => {
    throw new Error("No tab with id");
  };
  s.sendMain({ ...V.endReq, id: "stays" });
  await flush(12);
  await s.fire(2000);
  await s.fire(2000);
  await flush(12);
  assert.deepEqual(s.resOf("stays"), [{ t: "res", id: "stays", ok: false, error: "job not closed" }]);
  assert.equal(s.r.map.isJob(JOB_TAB), true);
});

test("a link change ends the job window, with the download guard first; with none open, it makes no chrome call for the job", async () => {
  const s = await setup();
  await s.openJob();
  const order = [];
  s.f.impl["downloads.search"] = async () => {
    order.push("guard");
    return [{ id: 9, incognito: true, state: "in_progress" }];
  };
  s.f.impl["downloads.cancel"] = async (id) => {
    order.push("cancel " + id);
  };
  s.f.chrome.tabs.onRemoved.addListener((id) => order.push("closed " + id));
  s.port().fireMessage({ t: "link", up: true });
  await flush(24);
  assert.ok(!s.f.tabs_.some((t) => t.id === JOB_TAB), "the job tab closed");
  assert.deepEqual(order, ["guard", "cancel 9", "closed " + JOB_TAB]);
  assert.deepEqual(s.f.storage_.session, {});
  const mark = s.f.calls.length;
  s.port().fireMessage({ t: "link", up: true });
  await flush(24);
  assert.ok(!callsSince(s.f, mark).some(([p]) => p === "downloads.search" || p === "tabs.query"), "no chrome call for the job");
});

test("no job window stays unknown at a worker's start: a read of the copy that fails, and the key job:opening of an open that the worker did not finish, close every incognito tab, with the download guard", async () => {
  const left = { id: JOB_TAB, windowId: WIN.id, incognito: true, url: "https://www.linkedin.com/feed/x" };
  // The read of the copy fails.
  const s = await setup({
    tabs: [REGULAR, left],
    beforeStart: (f) => {
      f.impl["storage.session.get"] = async () => {
        throw new Error("read failed (test)");
      };
    },
  });
  await flush(24);
  assert.ok(s.f.callsTo("downloads.search").some(([q]) => q.state === "in_progress"), "the download guard");
  assert.deepEqual(s.f.tabs_.map((t) => t.id), [7], "the job window that the copy may name closed");
  assert.equal(s.r.job.open, false);
  // The worker stopped during a job window's open: its key job:<windowId> never came, job:opening did.
  const t = await setup({ tabs: [REGULAR, left], copy: { "job:opening": true, "tab:7": "my-repo" } });
  await flush(24);
  assert.deepEqual(t.f.tabs_.map((x) => x.id), [7]);
  assert.deepEqual(t.f.storage_.session, { "tab:7": "my-repo" }, "job:opening went");
  // A late read of the copy that names job:opening (after the start's check): the next link change closes every
  // incognito tab.
  const late = await setup({ tabs: [REGULAR] });
  late.f.tabs_.push({ ...left });
  late.f.targets_.push({ id: "T" + JOB_TAB, tabId: JOB_TAB, type: "page", attached: false });
  late.r.job.restored({ "job:opening": true });
  late.port().fireMessage({ t: "link", up: true });
  await flush(24);
  assert.deepEqual(late.f.tabs_.map((x) => x.id), [7], "the link change closed the window that no key named");
  assert.equal(late.r.job.open, false);
  // The open writes job:opening before windows.create and removes it after the window's key.
  const u = await setup();
  const seen = [];
  u.f.chrome.storage.onChanged.addListener((changes) => seen.push(...Object.keys(changes).map((k) => k + (changes[k].newValue === undefined ? " -" : " +"))));
  const plain = u.f.impl["windows.create"];
  u.f.impl["windows.create"] = async (data) => {
    seen.push("windows.create");
    return plain(data);
  };
  await u.openJob();
  assert.deepEqual(seen, ["job:opening +", "windows.create", "job:70 +", "job:opening -"]);
  assert.deepEqual(u.f.storage_.session, V.jobWindow.copy);
  // A write of job:opening that fails opens no window.
  const w = await setup();
  w.f.impl["storage.session.set"] = async () => {
    throw new Error("quota (test)");
  };
  assert.equal((await w.ask(V.jobWindow.req)).error, "quota (test)");
  assert.equal(w.f.callsTo("windows.create").length, 0, "no window opens");
});

test("the worker's start closes every incognito tab when the copy names a job window or a job tab (also a tab whose key never came), and the job keys go", async () => {
  const left = { id: JOB_TAB, windowId: WIN.id, incognito: true, url: "https://www.linkedin.com/feed/x" };
  const popup = { id: 72, windowId: 66, incognito: true, url: "https://www.linkedin.com/feed/y" };
  const nokey = { id: 75, windowId: 67, incognito: true, url: "https://www.linkedin.com/feed/z" };
  const s = await setup({ tabs: [REGULAR, left, popup, nokey], copy: { "job:70": true, "jobtab:72": true, "tab:7": "my-repo" } });
  await flush(24);
  assert.deepEqual(s.f.tabs_.map((t) => t.id), [7], "every incognito tab closed");
  assert.deepEqual(s.f.storage_.session, { "tab:7": "my-repo" }, "the job keys went; the agent tab's key stays");
  assert.equal(s.r.job.open, false);
});

test("a start's sweep that is still owed: the job's runs at the next private window's open, before that window opens; act_end's and fetch_end's leave a job tab", async () => {
  let closable = (id) => id !== 65;
  const closing = (f) => {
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
  };
  const stuck = async (copy, rules = []) => {
    closable = (id) => id !== 65;
    const s = await setup({
      tabs: [REGULAR, { id: 65, windowId: 67, incognito: true, url: "https://www.linkedin.com/c" }],
      copy,
      scopes: null,
      beforeStart: (f) => {
        f.sessionRules_ = structuredClone(rules);
        closing(f);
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
    s.f.dropOtr();
    return s;
  };
  // The job's owed sweep (a job window in the copy): the act window's open runs it first, then opens.
  const s = await stuck({ "job:70": true });
  assert.equal(s.r.job.open, true, "the job's end is still owed");
  assert.deepEqual(jobKeys(s.f), ["job:70"]);
  await s.openAct();
  assert.equal(s.r.job.open, false, "the act window's open ended it");
  assert.deepEqual(jobKeys(s.f), []);
  assert.ok(s.f.tabs_.some((t) => t.id === ACT_TAB), "the act tab is open");
  // The act's owed sweep (its left rules) and the fetch's leave a job tab.
  for (const [rules, end] of [[A.rules, A.endReq], [F.rules, F.endReq]]) {
    const t = await stuck(null, rules);
    await t.openJob();
    assert.equal((await t.main(end)).ok, true);
    assert.ok(t.f.tabs_.some((x) => x.id === JOB_TAB), `${end.op}'s owed sweep leaves the job tab`);
    assert.equal(t.r.map.isJob(JOB_TAB), true);
  }
});

// ---- the downloads (C10) ----

test("downloads.search gives a job's incognito items and downloads.cancel takes them while a job tab is open and no act or fetch tab is; not before, not after", async () => {
  const s = await setup();
  const items = structuredClone(V.downloadItems);
  s.f.impl["downloads.search"] = async (q) => items.filter((d) => q.id === undefined || d.id === q.id);
  const ids = async (id) => (await s.ask({ id, op: "downloads.search", args: [{}] })).data.map((d) => d.id);
  assert.deepEqual(await ids("before"), [3], "no job: the incognito item stays out");
  assert.equal((await s.ask({ id: "c0", op: "downloads.cancel", args: [9] })).error, "not an agent download");
  await s.openJob();
  assert.deepEqual(await ids("during"), [3, 9]);
  assert.deepEqual((await s.ask(V.searchReq)).data, [items[1]]);
  assert.equal((await s.ask(V.cancelReq)).ok, true);
  assert.deepEqual(s.f.callsTo("downloads.cancel"), [[9]]);
  assert.equal((await s.main(V.endReq)).ok, true);
  assert.deepEqual(await ids("after"), [3]);
  assert.equal((await s.ask({ id: "c1", op: "downloads.cancel", args: [9] })).error, "not an agent download");
});

test("the fetch window's download cancel cancels none while a job tab is open and no fetch tab is (its rules left)", async () => {
  const s = await setup();
  await s.openFetch();
  s.f.impl["declarativeNetRequest.updateSessionRules"] = async (d) => {
    if ((d.removeRuleIds ?? []).includes(FETCH_RULE_ID) && !(d.addRules ?? []).length) throw new Error("Rule failure (test)");
    const kept = s.f.sessionRules_.filter((r) => !(d.removeRuleIds ?? []).includes(r.id));
    s.f.sessionRules_ = [...kept, ...structuredClone(d.addRules ?? [])];
  };
  assert.equal((await s.main(F.endReq)).error, "rules not removed");
  s.f.dropOtr();
  await s.openJob();
  s.f.chrome.downloads.onCreated.fire({ id: 50, incognito: true, state: "in_progress" });
  await flush();
  assert.deepEqual(s.f.callsTo("downloads.cancel"), [], "the job's download stays: C11's rule handles Chrome's copy");
  assert.equal((await s.main(V.endReq)).ok, true);
  s.f.chrome.downloads.onCreated.fire({ id: 51, incognito: true, state: "in_progress" });
  await flush();
  assert.deepEqual(s.f.callsTo("downloads.cancel"), [[51]], "no job tab: the left rules' cancel again");
});

test("downloads.erase: one item of the default context that is not in progress, after a search of it; an incognito item, an item in progress and a bad arg are refused; an unknown id erases nothing", async () => {
  const s = await setup();
  const items = [{ id: 3, state: "complete", incognito: false }];
  s.f.impl["downloads.search"] = async (q) => items.filter((d) => d.id === q.id);
  // Chrome's erase gives the ids that it erased: none for an unknown id.
  s.f.impl["downloads.erase"] = async (q) => items.filter((d) => d.id === q.id).map((d) => d.id);
  assert.deepEqual(await s.ask(V.erase.req), V.erase.res);
  assert.deepEqual(s.f.callsTo("downloads.search"), [[{ id: 3 }]]);
  assert.deepEqual(s.f.callsTo("downloads.erase"), [V.erase.chrome[1]]);
  for (const v of V.eraseErrors) {
    if (v.item) items.push(v.item);
    assert.deepEqual(await s.ask(v.req), { t: "res", ch: "bridge", id: v.req.id, ok: false, error: v.error }, v.note);
  }
  assert.equal(s.f.callsTo("downloads.erase").length, 1, "no other erase goes to Chrome");
  assert.deepEqual((await s.ask({ id: "none", op: "downloads.erase", args: [77] })).data, [], "an unknown id: nothing to erase");
  assert.equal(s.f.callsTo("downloads.erase").length, 1, "and no erase goes to Chrome for it");
  // Also while a job tab is open: a job's item is never erased.
  await s.openJob();
  assert.equal((await s.ask({ id: "during", op: "downloads.erase", args: [9] })).error, "not an agent download");
});

// ---- the hello (C4) ----

test("the hello names the feature job, and job_cookies and job_end are ops of channel main", async () => {
  assert.ok(FEATURES.includes("job"));
  assert.deepEqual(V.features, [...FEATURES]);
  const ops = mainOps({});
  assert.equal(typeof ops.job_cookies, "function");
  assert.equal(typeof ops.job_end, "function");
  const s = await setup();
  const hello = s.port().posted.find((m) => m.t === "hello");
  assert.ok(hello.features.includes("job"));
});

// ---- the job window on a Mac (receiver 0.3.25; agent-browser's design note, section 12) ----

// A Mac: the platform's read, and windows.get and windows.update of the job window with a state that Chrome keeps
// (firstState at the create; update sets it). `stuck` keeps the state; `getFails` and `updateFails` fail those calls;
// `late`: the reads after the update that still give the old state.
function macWindows(f, { firstState = "normal", stuck = false, getFails = false, updateFails = false, late = 0 } = {}) {
  f.impl["runtime.getPlatformInfo"] = async () => ({ os: "mac", arch: "arm64" });
  f.winState_ = {};
  const create = f.impl["windows.create"];
  f.impl["windows.create"] = async (data) => {
    const w = await create(data);
    if (data.incognito === true) f.winState_[w.id] = firstState;
    return w;
  };
  f.impl["windows.get"] = async (windowId, opts) => {
    if (getFails) throw new Error("No window with id: " + windowId);
    const p = f.lateState_;
    if (p && p.id === windowId && p.reads-- <= 0) {
      f.winState_[windowId] = p.state;
      f.lateState_ = null;
    }
    const w = structuredClone(WIN);
    w.id = windowId;
    w.state = f.winState_[windowId] ?? "normal";
    if (!opts || opts.populate !== true) delete w.tabs;
    return w;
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
const macSetup = (o = {}, extra = {}) => setup({ ...extra, beforeStart: (f) => macWindows(f, o) });
// A request whose answer can wait for step 7's reads: the timers of MINIMIZE_READ_MS fire one at a time until it comes.
async function askMac(s, req) {
  s.send({ t: "req", ...req });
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
const winCalls = (f, mark) => callsSince(f, mark).filter(([p]) => ["windows.create", "windows.get", "windows.update"].includes(p));

test("on a Mac, step 7: the receiver reads the job window after the create, minimizes a normal one and reads it again; the answer is the window of the last read", async () => {
  const s = await macSetup();
  const mark = s.f.calls.length;
  assert.deepEqual(await s.ask(V.macCheck.req), V.macCheck.res);
  assert.deepEqual(winCalls(s.f, mark), V.macCheck.chrome, "create, read, minimize, read again");
  assert.equal(s.r.map.isJob(JOB_TAB), true, "the job tab stays");
  assert.deepEqual(s.f.storage_.session, V.jobWindow.copy);
});

test("on a Mac with shape A the first read finds the window minimized: no update; on Linux there is no step 7", async () => {
  const s = await macSetup({ firstState: "minimized" });
  const mark = s.f.calls.length;
  assert.deepEqual(await s.ask(V.macShapeA.req), V.macShapeA.res);
  assert.deepEqual(winCalls(s.f, mark), V.macShapeA.chrome, "create and one read");
  const l = await setup();
  const at = l.f.calls.length;
  assert.deepEqual(await l.ask(V.macWindow.req), V.macWindow.res, "Linux answers Chrome's window as before");
  assert.deepEqual(winCalls(l.f, at).map(([p]) => p), ["windows.create"], "no read and no update on Linux");
});

test("on a Mac a window that stays normal, or a read or an update that fails, ends the job window: job window not minimized, and no job tab and no job key stay", async () => {
  for (const o of [{ stuck: true }, { getFails: true }, { updateFails: true }]) {
    const s = await macSetup(o);
    const mark = s.f.calls.length;
    const { res } = await askMac(s, V.macNotMinimized.req);
    assert.deepEqual(res, V.macNotMinimized.res, JSON.stringify(o));
    assert.equal(s.r.map.isJob(JOB_TAB), false, "no job tab stays");
    assert.ok(!s.f.tabs_.some((t) => t.id === JOB_TAB), "the job window's tab closed");
    assert.deepEqual(jobKeys(s.f), [], "no job key stays");
    const reads = winCalls(s.f, mark).filter(([p]) => p === "windows.get").length;
    assert.equal(reads, o.stuck ? 1 + V.macNotMinimized.readsAfterUpdate : 1, `${JSON.stringify(o)}: the reads`);
  }
});

test("on a Mac, step 7 reads the window again 100 ms apart while Chrome still gives it normal after the update (receiver 0.3.26): a window that Chrome gives minimized only at the 4th read opens, and the answer is that read's window", async () => {
  assert.deepEqual([MINIMIZE_READ_MS, MINIMIZE_READS], [100, V.macNotMinimized.readsAfterUpdate], "C10's step 7: 100 ms apart, at most 20 reads after the update");
  const s = await macSetup({ late: V.macLate.lateReads });
  const mark = s.f.calls.length;
  const { res, fired } = await askMac(s, V.macLate.req);
  assert.deepEqual(res, V.macLate.res);
  assert.deepEqual(winCalls(s.f, mark), V.macLate.chrome, "create, read, minimize, then a read every 100 ms until it is minimized");
  assert.equal(fired, V.macLate.lateReads, "one wait of 100 ms before each read after the first one after the update");
  assert.equal(s.r.map.isJob(JOB_TAB), true, "the job tab stays");
  assert.deepEqual(s.f.storage_.session, V.jobWindow.copy);
});

test("the job's background tab: tabs.create into the job window with active false, about:blank and a job tab as openerTabId is a job popup (scope, bridge.tabScope, key jobtab:<id>, no key tab:<id>), attached eagerly", async () => {
  const s = await setup();
  assert.equal((await s.ask({ id: "eager", op: "bridge.attachNew", args: [true] })).ok, true);
  await s.openJob();
  // Chrome adds the tab and fires tabs.onCreated before the call answers.
  s.f.impl["tabs.create"] = async (props) => {
    const t = structuredClone(V.backgroundTab.res.data);
    s.f.tabs_.push({ id: t.id, windowId: t.windowId, incognito: true, url: "about:blank", openerTabId: t.openerTabId });
    s.f.targets_.push({ id: "T" + t.id, tabId: t.id, type: "page", attached: false });
    s.f.chrome.tabs.onCreated.fire({ ...t });
    assert.deepEqual(props, V.backgroundTab.chrome[1][0]);
    return t;
  };
  const mark = s.f.calls.length;
  assert.deepEqual(await s.ask(V.backgroundTab.req, 40), V.backgroundTab.res);
  assert.deepEqual(s.f.callsTo("tabs.create").slice(-1), [V.backgroundTab.chrome[1]], "Chrome gets the props as they came");
  assert.equal(s.r.map.scopeOf(73), V.scope);
  assert.equal(s.r.map.isJob(73), true, "a job popup");
  assert.deepEqual(s.r.map.list(), V.backgroundTab.tabScopes);
  assert.deepEqual(s.f.storage_.session, V.backgroundTab.copy, "the key jobtab:73, no key tab:73");
  assert.ok(callsSince(s.f, mark).some(([p, a]) => p === "debugger.attach" && a[0].tabId === 73), "attached eagerly");
  assert.ok(!callsSince(s.f, mark).some(([p]) => p === "windows.update"), "no minimize: it is the job's own tab");
  // job_end closes it with the job window.
  assert.deepEqual(await s.main(V.endReq), { ...V.endRes, data: { closed: 2 } });
});

test("each other tabs.create into a job window, and an openerTabId anywhere else, gets not an agent window with no chrome call", async () => {
  const s = await setup();
  await s.openJob();
  for (const v of V.backgroundTabErrors) {
    const before = s.f.callsTo("tabs.create").length;
    const res = await s.ask(v.req);
    assert.deepEqual(res, { t: "res", ch: "bridge", id: v.req.id, ok: false, error: v.error }, v.note);
    assert.equal(s.f.callsTo("tabs.create").length, before, `${v.note}: no chrome call`);
  }
});

test("the second line on a Mac: a page's popup of a job tab that the receiver did not open minimizes its window and each job window; on Linux nothing", async () => {
  const s = await macSetup({ firstState: "minimized" });
  assert.deepEqual(await s.ask(V.macShapeA.req), V.macShapeA.res);
  const mark = s.f.calls.length;
  await s.popup(74, JOB_TAB, { windowId: 75 });
  const updates = callsSince(s.f, mark).filter(([p]) => p === "windows.update").map(([, a]) => a);
  assert.deepEqual(updates.sort((a, b) => a[0] - b[0]), [[70, { state: "minimized" }], [75, { state: "minimized" }]], "the popup's window and the job window");
  assert.equal(s.r.map.isJob(74), true, "the tab stays a job popup");
  const l = await setup();
  await l.openJob();
  const at = l.f.calls.length;
  await l.popup(74, JOB_TAB, { windowId: 75 });
  assert.ok(!callsSince(l.f, at).some(([p]) => p === "windows.update"), "Linux: no minimize");
});

test("a replaced job tab and a replaced popup tab of the job window stay openers of the job's background tab: tabs.onReplaced moves the window of the removed tab to the added tab", async () => {
  const s = await setup();
  await s.openJob();
  let next = 90;
  s.f.impl["tabs.create"] = async (props) => {
    const t = { id: next++, windowId: props.windowId, index: 1, active: false, incognito: true, openerTabId: props.openerTabId, url: "", pendingUrl: "about:blank", title: "", status: "loading" };
    s.f.tabs_.push({ id: t.id, windowId: t.windowId, incognito: true, url: "about:blank", openerTabId: t.openerTabId });
    s.f.targets_.push({ id: "T" + t.id, tabId: t.id, type: "page", attached: false });
    s.f.chrome.tabs.onCreated.fire({ ...t });
    return t;
  };
  const replace = async (added, removed) => {
    s.f.tabs_ = s.f.tabs_.filter((t) => t.id !== removed);
    s.f.tabs_.push({ id: added, windowId: WIN.id, incognito: true, url: "https://www.linkedin.com/feed/x" });
    s.f.targets_.push({ id: "T" + added, tabId: added, type: "page", attached: false });
    s.f.chrome.tabs.onReplaced.fire(added, removed);
    await flush(16);
  };
  const background = (id, opener) => s.ask({ id, op: "tabs.create", args: [{ url: "about:blank", active: false, windowId: WIN.id, openerTabId: opener }, V.scope] }, 40);
  // The job window's first tab, replaced (a prerender).
  await replace(80, JOB_TAB);
  assert.equal(s.r.map.isJob(80), true);
  const a = await background("bg80", 80);
  assert.equal(a.ok, true, `the added first tab is an opener: ${a.error}`);
  assert.equal(s.r.map.isJob(a.data.id), true);
  // A popup tab in the job window, replaced.
  await s.popup(74, 80, { windowId: WIN.id });
  assert.equal(s.r.map.isJob(74), true);
  await replace(81, 74);
  assert.equal(s.r.map.isJob(81), true);
  const b = await background("bg81", 81);
  assert.equal(b.ok, true, `the added popup tab is an opener: ${b.error}`);
  // The removed tabs are no openers.
  assert.equal((await background("bg74", 74)).error, "not an agent window");
});
