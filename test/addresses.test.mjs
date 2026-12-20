// The IP addresses of a list in the receiver (C4, set_scopes' addresses; C5, an address entry): the address rule of
// shared/domains.js against test/vectors/addresses.json, the parse of the key with and without the hello's feature,
// the guard, the closing rule, the retry of a popup, the address rules of DNR, and the name-only paths, which still
// refuse an IP address.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as shared from "../shared/domains.js";
import * as agentLib from "../agent/lib/domains.js";
import { addressDomain, addressRules, addressRulesName, publicAllowRules, publicBlockRule, scopeRules } from "../agent/dnr.js";
import { FEATURES } from "../agent/link.js";
import { RETRY_AFTER_MS } from "../agent/popups.js";
import { ADDRESSES, MAX_ADDRESSES, parseScopes, shrinks } from "../agent/scopes.js";
import { flush, startReceiver } from "./receiver-harness.mjs";

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const A = read("./vectors/addresses.json");
const H = read("./vectors/hello.json");
const B = read("./vectors/bridge.json");
const S = read("./vectors/scopes.json");

// The merge guard's floor (rules 9 and 89) is in force from the worker's start; these tests read the other rules.
const noFloor = (rules) => rules.filter((r) => r.id !== 9 && r.id !== 89);
const blank = (id, windowId = 1) => ({ id, windowId, url: "about:blank" });
const page = (id, url) => ({ id, windowId: 1, url });
const targetsOf = (ids) => ids.map((id) => ({ id: "T" + id, tabId: id, type: "page" }));
const nav = (s, event, tabId, url, more = {}) => s.f.chrome.webNavigation[event].fire({ tabId, frameId: 0, url, ...more });
const blanks = (s, tabId) => s.f.callsTo("tabs.update").filter(([id, props]) => id === tabId && props.url === "about:blank");
const notice = (tab, host, scope, from = null) => ({ t: "blocked", tab, host, scope, from });
const withoutFeature = () => FEATURES.filter((f) => f !== ADDRESSES);

// md-lead's list is md, with two addresses; v-lead has another list; the remote scope linux/web-1 has md too, and its
// key counts (a remote scope never gets addresses); the marked tabs have md (operator), never addresses.
const SET = {
  lists: { md: ["a.example"], v: ["b.example"] },
  scopes: { "md-lead": "md", "v-lead": "v", "linux/web-1": "md" },
  default: null,
  operator: "md",
  addresses: { "md-lead": ["10.0.1.1", "::1"], "linux/web-1": ["10.0.1.1"] },
};

// ---- the address rule (C5) ----

test("every case of addresses.json: normalizeAddress, normalizeListEntry and addressCovers, in shared/ and in the agent's copy", () => {
  for (const d of [shared, agentLib]) {
    for (const c of A.address) {
      const want = Object.hasOwn(c, "entry") ? { ok: true, entry: c.entry } : { ok: false, reason: c.reason };
      assert.deepEqual(d.normalizeAddress(c.in), want, `address ${JSON.stringify(c.in)}`);
      if (want.ok) assert.deepEqual(d.normalizeAddress(c.entry), want, `${c.entry} is canonical`);
    }
    for (const c of A.listEntry) {
      const want = Object.hasOwn(c, "entry") ? { ok: true, kind: c.kind, entry: c.entry } : { ok: false, reason: c.reason };
      assert.deepEqual(d.normalizeListEntry(c.in), want, `listEntry ${JSON.stringify(c.in)}`);
    }
    for (const c of A.match) assert.equal(d.addressCovers(c.addresses, c.url), c.covers, `${c.url} by ${JSON.stringify(c.addresses)}`);
  }
  assert.ok(A.address.length + A.listEntry.length + A.match.length >= 89, "the vectors' cases");
  assert.equal(MAX_ADDRESSES, A.cap, "the cap of a scope's value is the cap of a list");
});

test("addressHostCovers takes a host as the URL parser gives it: IPv6 in brackets, IPv4 bare; never a name or another address", () => {
  const { addressHostCovers } = shared;
  assert.equal(addressHostCovers(["::1"], "[::1]"), true);
  assert.equal(addressHostCovers(["10.0.1.1"], "10.0.1.1"), true);
  assert.equal(addressHostCovers(["10.0.1.1"], "10.0.1.10"), false);
  assert.equal(addressHostCovers(["10.0.1.1"], "a.example"), false);
  assert.equal(addressHostCovers(["::ffff:a00:101"], "10.0.1.1"), false);
  assert.equal(addressHostCovers([], "10.0.1.1"), false);
  assert.equal(addressHostCovers(null, "10.0.1.1"), false);
  assert.equal(addressHostCovers(["10.0.1.1"], undefined), false);
});

test("normalizeEntry stays the name rule: it refuses each address of the vectors, an IPv4 or a bracketed one with \"an IP address is not allowed\"", () => {
  for (const c of A.address.filter((x) => Object.hasOwn(x, "entry"))) {
    assert.equal(shared.normalizeEntry(c.in).ok, false, JSON.stringify(c.in));
    assert.equal(shared.normalizeEntry(c.entry).ok, false, c.entry);
  }
  for (const s of ["10.0.1.1", "127.0.0.1", "[::1]", "[2001:DB8::A]"]) assert.equal(shared.normalizeEntry(s).reason, "an IP address is not allowed", s);
});

// ---- C4: the key, the feature ----

test("the hello names the feature addresses, as hello.json does", () => {
  assert.ok(FEATURES.includes(ADDRESSES));
  assert.deepEqual([...FEATURES], H.hello.features);
  assert.ok(typeof H.addressesNote === "string" && H.addressesNote.includes("addresses"));
});

test("parseScopes applies addresses only with the feature: without it the key is ignored, with no count, and the rest applies the same", () => {
  for (const v of S.cases.filter((c) => c.feature === "addresses")) {
    const on = parseScopes(v.in);
    const off = parseScopes(v.in, { addresses: false });
    assert.deepEqual(off.addresses, {}, v.note);
    for (const k of ["lists", "scopes", "default", "operator"]) assert.deepEqual(off[k], on[k], `${v.note}: ${k}`);
    assert.ok(off.refused <= on.refused, v.note);
  }
  const off = parseScopes({ ...SET, addresses: 5 }, { addresses: false });
  assert.equal(off.refused, 0, "a bad key counts nothing without the feature");
  const on = parseScopes(SET);
  assert.deepEqual(on.addressesOf("md-lead"), ["10.0.1.1", "::1"]);
  assert.equal(on.refused, 2, "the remote scope's key and its entry");
  for (const s of ["linux/web-1", "v-lead", "md-new", undefined, null]) assert.deepEqual(on.addressesOf(s), [], String(s));
});

test("the worker removal: a scope that keeps its list and loses an address shrinks; a gain, the same set in another order, or a scope whose list ends does not", () => {
  const set = (addresses, scope = "md") => parseScopes({ lists: { md: ["a.example"] }, scopes: { "md-lead": scope }, default: null, ...(addresses ? { addresses: { "md-lead": addresses } } : {}) });
  const last = set(["10.0.1.1", "::1"]);
  assert.equal(shrinks(last, set(["::1", "10.0.1.1"])), false);
  assert.equal(shrinks(last, set(["10.0.1.1", "::1", "10.0.1.2"])), false);
  assert.equal(shrinks(last, set(["10.0.1.1"])), true);
  assert.equal(shrinks(last, set(null)), true);
  assert.equal(shrinks(last, set(null, null)), false, "the scope has no list: its tabs close (the sweep)");
  assert.equal(shrinks(set(null), last), false);
});

// ---- C5: the guard ----

async function guardSetup() {
  const s = await startReceiver({
    tabs: [blank(5), blank(6), blank(7), blank(8), blank(3)],
    copy: { "tab:5": "md-lead", "tab:6": "v-lead", "tab:7": "linux/web-1" },
    scopes: SET,
  });
  s.f.autoNavigate = false;
  s.r.map.mark(8);
  return s;
}

// The guard's verdict at both layers: true when it let the tab stay.
async function stays(s, tabId, url) {
  const before = { blanks: blanks(s, tabId).length, notices: s.notices().length };
  for (const event of ["onBeforeNavigate", "onCommitted"]) nav(s, event, tabId, url);
  await flush();
  const blocked = blanks(s, tabId).length > before.blanks;
  assert.equal(s.notices().length > before.notices, blocked, `${tabId} ${url}: a notice exactly when the tab goes to about:blank`);
  return !blocked;
}

test("the guard lets a scope's tab open its scope's addresses, on every port and in every spelling, in addition to its list", async () => {
  const s = await guardSetup();
  for (const url of ["http://10.0.1.1/", "https://10.0.1.1:8443/admin?x=1", "http://user@10.0.1.1/", "http://0x0a000101/", "http://[::1]:3000/", "http://[0:0:0:0:0:0:0:1]/", "https://a.example/"]) {
    assert.equal(await stays(s, 5, url), true, url);
  }
  for (const url of ["http://10.0.1.10/", "http://[::ffff:10.0.1.1]/", "http://127.0.0.1/", "http://b.example/"]) assert.equal(await stays(s, 5, url), false, url);
  assert.deepEqual(s.notices().at(-1), notice(5, "b.example", "md-lead", "a.example"));
  assert.ok(s.notices().some((n) => n.tab === 5 && n.host === "10.0.1.10" && n.scope === "md-lead"), "the notice names the address that it blocked");
});

test("the guard refuses a scope's address to another scope, to a remote scope, to the operator's marked tabs and to a tab of no scope", async () => {
  const s = await guardSetup();
  assert.equal(await stays(s, 6, "http://10.0.1.1/"), false, "another scope");
  assert.equal(await stays(s, 7, "http://10.0.1.1/"), false, "a remote scope: its key counts and applies none");
  assert.equal(await stays(s, 7, "https://a.example/"), true, "the remote scope keeps its list");
  assert.equal(await stays(s, 8, "http://10.0.1.1/"), false, "a marked tab has its operator list only");
  assert.equal(await stays(s, 8, "https://a.example/"), true);
  assert.equal(await stays(s, 3, "http://10.0.1.1/"), false, "a tab of no scope: the union of the lists holds no address");
  s.r.map.addOrphan(9);
  s.f.tabs_.push(blank(9));
  assert.equal(await stays(s, 9, "http://10.0.1.1/"), false, "a tab of the orphan set");
});

test("without the feature the guard refuses the address: a receiver without it ignores the key", async () => {
  const s = await guardSetup();
  assert.equal(await stays(s, 5, "http://10.0.1.1/"), true);
  s.r.features = withoutFeature();
  await s.set(SET);
  assert.deepEqual(s.r.map.current.addresses, {});
  assert.equal(await stays(s, 5, "http://10.0.1.1/"), false);
  assert.equal(await stays(s, 5, "https://a.example/"), true, "its list stays");
});

// ---- C5: the closing rule ----

test("the closing rule keeps a scope's tab on one of its addresses; the set_scopes that takes the address away closes it", async () => {
  const s = await startReceiver({
    tabs: [page(5, "http://10.0.1.1:8080/"), page(6, "http://[::1]/x"), page(7, "http://10.0.1.1/"), blank(3)],
    copy: { "tab:5": "md-lead", "tab:6": "md-lead", "tab:7": "v-lead" },
    targets: targetsOf([5, 6, 7, 3]),
  });
  const res = await s.set(SET);
  assert.equal(res.closed, 1, "only v-lead's tab closes: its list holds no address");
  assert.deepEqual(s.f.tabs_.map((t) => t.id), [5, 6, 3]);
  const next = await s.set({ ...SET, addresses: { "md-lead": ["10.0.1.1"] } });
  assert.equal(next.closed, 1, "the tab on ::1 closes");
  assert.deepEqual(s.f.tabs_.map((t) => t.id), [5, 3]);
});

// ---- C10: the retry of a popup ----

const POPUP = B.eventVectors.find((v) => v.chrome && v.chrome[0] === "tabs.onCreated" && v.chrome[1][0].id === 9).chrome[1][0];
const NAV_TARGET = B.eventVectors.find((v) => v.chrome && v.chrome[0] === "webNavigation.onCreatedNavigationTarget");
const BLOCKED = "net::ERR_BLOCKED_BY_CLIENT";

test("the retry: a popup's first request to its scope's address, blocked by the late rule, gets one reload and no notice; another address gets the notice", async () => {
  const s = await startReceiver({ tabs: [blank(7), blank(3)], copy: { "tab:7": B.scope }, scopes: { ...B.setScopes, addresses: { [B.scope]: ["10.0.1.1"] } } });
  let now = 1000;
  s.r.clock.now = () => now;
  const waiting = [];
  s.f.impl["declarativeNetRequest.updateSessionRules"] = (d) => new Promise((resolve) => waiting.push({ d, resolve }));
  const release = async () => {
    delete s.f.impl["declarativeNetRequest.updateSessionRules"];
    for (const w of waiting.splice(0)) {
      s.f.sessionRules_ = [...s.f.sessionRules_.filter((r) => !(w.d.removeRuleIds ?? []).includes(r.id)), ...structuredClone(w.d.addRules ?? [])];
      w.resolve();
    }
    await flush();
  };
  const open = (id, url) => {
    s.f.tabs_.push({ id, windowId: 1, url: "", pendingUrl: url });
    s.f.targets_.push({ id: "F" + id, tabId: id, type: "page", attached: false });
    s.f.chrome.tabs.onCreated.fire({ ...structuredClone(POPUP), id, openerTabId: 7, pendingUrl: url });
    s.f.chrome.webNavigation.onCreatedNavigationTarget.fire({ ...NAV_TARGET.chrome[1][0], sourceTabId: 7, tabId: id, url });
  };
  const block = (id, url) => {
    s.f.chrome.webRequest.onErrorOccurred.fire({ tabId: id, frameId: 0, type: "main_frame", url, method: "GET", error: BLOCKED });
    nav(s, "onErrorOccurred", id, url, { error: BLOCKED });
  };
  open(9, "http://10.0.1.1/router");
  await flush();
  block(9, "http://10.0.1.1/router");
  now += RETRY_AFTER_MS + 20;
  await release();
  assert.deepEqual(s.f.callsTo("tabs.reload"), [[9]], "one reload of the covered address");
  assert.deepEqual(s.notices(), []);
  s.f.impl["declarativeNetRequest.updateSessionRules"] = (d) => new Promise((resolve) => waiting.push({ d, resolve }));
  open(10, "http://10.0.1.2/");
  await flush();
  block(10, "http://10.0.1.2/");
  now += RETRY_AFTER_MS + 20;
  await release();
  assert.deepEqual(s.f.callsTo("tabs.reload"), [[9]], "no reload of another address");
  assert.deepEqual(s.notices(), [notice(10, "10.0.1.2", B.scope)]);
});

// ---- C5: the address rules of DNR ----

test("the address rules: priority 2, main frames by requestDomains of the addresses (IPv6 in brackets), frames of the addresses only under a top-level page of the addresses, the scope's tabs", () => {
  const domains = ["10.0.1.1", "[fe80::1]", "[::ffff:a00:101]"];
  assert.deepEqual(addressRules(100, ["10.0.1.1", "fe80::1", "::ffff:a00:101"], [7, 9]), [
    { id: 100, priority: 2, action: { type: "allow" }, condition: { requestDomains: domains, resourceTypes: ["main_frame"], tabIds: [7, 9] } },
    { id: 101, priority: 2, action: { type: "allow" }, condition: { requestDomains: domains, topDomains: domains, resourceTypes: ["sub_frame", "object"], tabIds: [7, 9] } },
  ]);
  // Without topDomains a public page, data: or about:blank in the tab could frame the address (static rule 3 blocks it).
  const [main, frames] = addressRules(100, ["::1"], [3]);
  assert.deepEqual(frames.condition.topDomains, ["[::1]"], "the frame rule's top-level condition, in requestDomains' form");
  assert.ok(!Object.hasOwn(main.condition, "topDomains"), "the main frame has no top-level condition");
  assert.deepEqual(scopeRules(104, { addresses: ["::1"] }, [3]), addressRules(104, ["::1"], [3]), "the model's address entries");
  assert.equal(addressDomain("127.0.0.1"), "127.0.0.1");
  assert.equal(addressDomain("::1"), "[::1]");
  assert.ok(addressRulesName("md-lead").startsWith("*") && addressRulesName("md-lead") !== "*", "never a list name and never rule 8's name");
});

test("a list-shaped scope with addresses: its own pair of address rules beside its list's pair; a new tab joins both; its last tab's close removes them", async () => {
  const s = await startReceiver({ tabs: [blank(5), blank(6), blank(3)], copy: { "tab:5": "md-lead", "tab:6": "md-two" }, targets: targetsOf([5, 6, 3]) });
  const res = await s.set({ lists: { md: ["a.example"] }, scopes: { "md-lead": "md", "md-two": "md" }, default: null, addresses: { "md-lead": ["10.0.1.1", "::1"] } });
  assert.deepEqual(res, { rules: 4, closed: 0, refused: 0 });
  assert.deepEqual(noFloor(s.f.sessionRules_), [...addressRules(100, ["10.0.1.1", "::1"], [5]), ...scopeRules(102, ["a.example"], [5, 6])], "md-two's tab gets the list only");
  s.f.trackNewTabs = true;
  const tab = await s.answer({ id: "c1", op: "tabs.create", args: [{ url: "about:blank" }, "md-lead"] });
  assert.equal(tab.ok, true);
  const id = tab.data.id;
  assert.deepEqual(noFloor(s.f.sessionRules_).filter((r) => r.id <= 101), addressRules(100, ["10.0.1.1", "::1"], [5, id]), "the new tab joins the address rules");
  assert.deepEqual(noFloor(s.f.sessionRules_).find((r) => r.id === 102).condition.tabIds, [5, 6, id], "and its list's rules");
  s.f.closeTab(5);
  s.f.closeTab(id);
  await flush();
  assert.deepEqual(noFloor(s.f.sessionRules_), scopeRules(102, ["a.example"], [6]), "md-lead has no tab: its address rules go");
});

test("a repo-shaped scope with addresses: its public pair, one more pair for its addresses, and rule 91 for local names only", async () => {
  const s = await startReceiver({ tabs: [blank(5), blank(6)], copy: { "tab:5": "web-1", "tab:6": "web-2" } });
  const res = await s.set({ lists: {}, scopes: { "web-1": "*", "web-2": "*" }, default: null, operator: "*", exclude: [], addresses: { "web-1": ["10.0.1.1", "::1"] } });
  assert.equal(res.refused, 0);
  assert.deepEqual(noFloor(s.f.sessionRules_), [
    ...addressRules(100, ["10.0.1.1", "::1"], [5]),
    ...publicAllowRules(102, [5], []),
    ...publicAllowRules(104, [6], []),
    publicBlockRule([5, 6], []),
  ]);
  const block = new RegExp(publicBlockRule([5], []).condition.regexFilter);
  for (const u of ["http://10.0.1.1/", "http://[::1]:8080/"]) assert.ok(!block.test(u), `rule 91 does not block ${u}`);
});

test("a scope of the blanket shape gets no address rules: its key counts", async () => {
  const s = await startReceiver({ tabs: [blank(5)], copy: { "tab:5": "web-blanket" } });
  const res = await s.set({ lists: {}, scopes: { "web-blanket": "*" }, default: null, addresses: { "web-blanket": ["10.0.1.1"] } });
  assert.equal(res.refused, 2);
  assert.ok(!noFloor(s.f.sessionRules_).some((r) => r.condition.requestDomains), "no rule by requestDomains");
});

test("a later set_scopes that drops a scope's addresses while its tabs stay open removes its address rules; its list's rules stay", async () => {
  const s = await startReceiver({ tabs: [blank(5), blank(6)], copy: { "tab:5": "md-lead", "tab:6": "md-lead" } });
  const set = { lists: { md: ["a.example"] }, scopes: { "md-lead": "md" }, default: null };
  await s.set({ ...set, addresses: { "md-lead": ["10.0.1.1"] } });
  assert.deepEqual(noFloor(s.f.sessionRules_), [...addressRules(100, ["10.0.1.1"], [5, 6]), ...scopeRules(102, ["a.example"], [5, 6])]);
  const res = await s.set(set);
  assert.deepEqual(res, { rules: 2, closed: 0, refused: 0 });
  assert.deepEqual(noFloor(s.f.sessionRules_), scopeRules(100, ["a.example"], [5, 6]), "no rule by an address");
  assert.deepEqual(s.f.tabs_.map((t) => t.id), [5, 6], "the tabs stay open");
  await s.set({ ...set, addresses: { "md-lead": [] } });
  assert.deepEqual(noFloor(s.f.sessionRules_), scopeRules(100, ["a.example"], [5, 6]), "an empty value gives no rule");
});

test("without the feature no address rule exists: the DNR model holds the list's rules only, for a list-shaped and a repo-shaped scope", async () => {
  const s = await startReceiver({ tabs: [blank(5)], copy: { "tab:5": "md-lead" } });
  s.r.features = withoutFeature();
  const res = await s.set({ lists: { md: ["a.example"] }, scopes: { "md-lead": "md" }, default: null, addresses: { "md-lead": ["10.0.1.1", "::1"] } });
  assert.deepEqual(res, { rules: 2, closed: 0, refused: 0 }, "the key counts nothing");
  assert.deepEqual(noFloor(s.f.sessionRules_), scopeRules(100, ["a.example"], [5]));
  const t = await startReceiver({ tabs: [blank(5)], copy: { "tab:5": "web-1" } });
  t.r.features = withoutFeature();
  await t.set({ lists: {}, scopes: { "web-1": "*" }, default: null, operator: "*", exclude: [], addresses: { "web-1": ["10.0.1.1"] } });
  assert.deepEqual(noFloor(t.f.sessionRules_), [...publicAllowRules(100, [5], []), publicBlockRule([5], [])]);
});

// ---- the name-only paths ----

test("the name-only paths still refuse an IP address while the scope lists it: a list entry, exclude, export_storage, import, cookies_remove, the pay and job domains, the merge guard, a content setting", async () => {
  const s = await startReceiver({ tabs: [blank(5)], copy: { "tab:5": "md-lead" }, scopes: SET });
  assert.deepEqual(s.r.map.current.addressesOf("md-lead"), ["10.0.1.1", "::1"]);
  const listed = parseScopes({ ...SET, lists: { md: ["a.example", "10.0.1.1", "[::1]"] } });
  assert.deepEqual(listed.lists.md, ["a.example"], "an address is no entry of lists");
  assert.equal(listed.refused, 4, "2 entries and the remote scope's key with its entry");
  const blanket = parseScopes({ lists: {}, scopes: { "web-blanket": "*" }, default: null, exclude: ["10.0.1.1"] });
  assert.equal(blanket.listOf("web-blanket"), null, "an address in exclude: the * fails closed");
  const main = async (id, req) => {
    s.sendMain({ t: "req", id, ...req });
    await flush();
    const [res] = s.resOf(id);
    return res.ok ? null : res.error;
  };
  assert.equal(await main("e1", { op: "export_storage", origin: "http://10.0.1.1", max_bytes: 1000 }), "bad request");
  assert.equal(await main("e2", { op: "export_storage", origin: "http://[::1]", max_bytes: 1000 }), "bad request");
  assert.equal(await main("i1", { op: "import", state: { domain: "10.0.1.1", origin: "http://10.0.1.1", url: "http://10.0.1.1/", cookies: [], storage: {} } }), "invalid state");
  assert.equal(await main("c1", { op: "cookies_remove", hosts: ["10.0.1.1"] }), "bad request");
  assert.equal(await main("j1", { op: "job_cookies", tab: 5, domain: "10.0.1.1" }), "bad request");
  assert.equal(await main("p1", { op: "pay_cookies_copy", tab: 5, domain: "10.0.1.1" }), "bad request");
  assert.equal(await main("p2", { op: "pay_merchant_block", tab: 5, domain: "10.0.1.1", on: true }), "bad request");
  const guard = await s.answer({ id: "g1", op: "bridge.mergeGuard", args: [{ hosts: ["10.0.1.1"], tabs: [] }] });
  assert.equal(guard.error, "bad args");
  const setting = await s.answer({ id: "s1", op: "contentSettings.set", args: ["location", { primaryPattern: "http://10.0.1.1/*", setting: "allow" }] });
  assert.equal(setting.error, "bad args");
});
