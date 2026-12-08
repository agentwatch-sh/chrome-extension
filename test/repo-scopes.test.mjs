// The repo profiles in the receiver (C4, "The repo profiles"; agent-browser's C11, the receiver's part): the hello's
// features repo_scopes and travel_scopes, a repo-shaped set_scopes whose scopes each have "*" (local scopes, and with
// travel_scopes remote ones, on a travel's link), the content setting's host check, C5's public rules for several "*"
// scopes (one block rule 91, two allow rules for each scope) and the sweep of one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FEATURES } from "../agent/link.js";
import * as scopes from "../agent/scopes.js";
import * as dnr from "../agent/dnr.js";
import { NEW_TAB_URL } from "../agent/receiver.js";
import { flush, startReceiver } from "./receiver-harness.mjs";

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const H = read("./vectors/hello.json");
const S = read("./vectors/scopes.json");
const noFloor = (rules) => rules.filter((r) => r.id !== dnr.FLOOR_RULE_ID && r.id !== dnr.FLOOR_INITIATOR_RULE_ID);
const BOX = ["box.example.net", "box"];
const repo = (names, more = {}) => ({ lists: {}, scopes: Object.fromEntries(names.map((n) => [n, "*"])), default: null, operator: "*", exclude: BOX, ...more });
const REPO = repo(["md-lead", "md-worker-2"]);
const STAR_BOX = { lists: {}, scopes: { "web-blanket": "*" }, default: null, operator: null, exclude: BOX };
const blank = (id) => ({ id, windowId: 1, url: "about:blank" });
const rule = (s, id) => noFloor(s.f.sessionRules_).find((r) => r.id === id);
const ids = (s) => noFloor(s.f.sessionRules_).map((r) => r.id).sort((a, b) => a - b);
const pair = (id, tabIds) => dnr.publicAllowRules(id, tabIds, BOX);
const block = (tabIds) => dnr.publicBlockRule(tabIds, BOX);
// n "*" scopes, each with one open tab (1000 + i).
const many = (n) => {
  const names = Array.from({ length: n }, (_, i) => `md-${String(i).padStart(3, "0")}`);
  return { names, tabs: names.map((_, i) => blank(1000 + i)), tabIds: names.map((_, i) => 1000 + i), copy: Object.fromEntries(names.map((name, i) => [`tab:${1000 + i}`, name])) };
};

test("the hello names the feature repo_scopes, as hello.json does", () => {
  assert.ok(FEATURES.includes("repo_scopes"), "FEATURES has repo_scopes");
  assert.deepEqual([...FEATURES], H.hello.features);
});

test("a repo-shaped set_scopes (no list, no default, the operator's \"*\", local scopes that each have \"*\") gives each scope the public class minus exclude, with refused 0", () => {
  for (const msg of [REPO, repo(["md-lead"]), repo(["md-lead", "md-worker-2"], { exclude: [] })]) {
    const set = scopes.parseScopes(msg);
    assert.equal(set.refused, 0, JSON.stringify(msg));
    for (const scope of Object.keys(msg.scopes)) {
      assert.equal(set.listOf(scope), "*", scope);
      assert.ok(scopes.isPublicList(set.entriesOf(scope)), scope);
      assert.equal(scopes.listCovers(set.entriesOf(scope), "news.example.org"), true);
      assert.equal(scopes.listCovers(set.entriesOf(scope), "127.0.0.1"), false);
    }
    assert.deepEqual([...set.exclude], msg.exclude);
    assert.equal(set.operator, "*");
    assert.equal(set.listOf("md-other"), null, "a scope that the object does not name has no list");
  }
  const { exclude, ...noExclude } = REPO;
  assert.equal(exclude.length, 2);
  const absent = scopes.parseScopes(noExclude);
  assert.deepEqual([absent.listOf("md-lead"), absent.listOf("md-worker-2"), absent.refused], [null, null, 2], "C11: a good exclude; an absent one fails closed");
  assert.ok(S.cases.some((c) => c.in.operator === "*" && !Object.hasOwn(c.in, "exclude") && Object.values(c.in.scopes).includes("*") && c.refused > 0), "scopes.json has the repo shape with no exclude");
  assert.ok(S.cases.some((c) => c.in.operator === "*" && Object.keys(c.applies.scopes).length > 1 && c.refused === 0 && Object.values(c.applies.scopes).every((l) => l === "*")), "scopes.json has a repo-shaped object");
});

test("every other \"*\" stays as C4 says: in a mixed object each \"*\" counts 1 in refused and applies as null", () => {
  const cases = [
    ["a local scope with null", repo([], { scopes: { "md-lead": "*", "md-ended": null } }), 1],
    ["a local scope with a list name", repo([], { scopes: { "md-lead": "*", "md-x": "md" } }), 1],
    ["a name that is no scope", repo([], { scopes: { "md-lead": "*", "a//b": "*" } }), 2],
    ["a list", repo(["md-lead", "md-worker-2"], { lists: { md: ["a.example"] } }), 2],
    ["a default", repo(["md-lead", "md-worker-2"], { default: "md" }), 2],
    ["no default", (({ default: _, ...m }) => m)(REPO), 3],
    ["the operator null", repo(["md-lead", "md-worker-2"], { operator: null }), 2],
    ["no operator", (({ operator: _, ...m }) => m)(REPO), 2],
    ["the operator a list name", repo(["md-lead", "md-worker-2"], { operator: "md" }), 2],
    ["a bad exclude", repo(["md-lead", "md-worker-2"], { exclude: ["box.example.net."] }), 2],
    ["exclude not a list", repo(["md-lead", "md-worker-2"], { exclude: "box" }), 2],
    ["no exclude", (({ exclude: _, ...m }) => m)(REPO), 2],
  ];
  for (const [why, msg, refused] of cases) {
    const set = scopes.parseScopes(msg);
    assert.equal(set.refused, refused, why);
    for (const [scope, v] of Object.entries(msg.scopes)) if (v === "*") assert.equal(set.listOf(scope), null, `${why}: ${scope}`);
    assert.equal(set.repo, false, why);
  }
  assert.ok(S.cases.some((c) => c.in.operator === "*" && Object.values(c.in.scopes ?? {}).includes("*") && c.refused > 0), "scopes.json has a mixed object that fails closed");
});

test("the blanket shape stays as today: its \"*\" applies, it is no repo shape, and its content setting check stays the lists' union", async () => {
  const set = scopes.parseScopes(STAR_BOX);
  assert.deepEqual([set.listOf("web-blanket"), set.refused, set.repo], ["*", 0, false]);
  assert.equal(scopes.parseScopes(REPO).repo, true);
  const s = await startReceiver({ scopes: STAR_BOX });
  const res = await s.answer({ id: "cs", op: "contentSettings.set", args: ["location", { primaryPattern: "https://example.org/*", setting: "allow" }] });
  assert.equal(res.error, "bad args", "a blanket scope's host is no host that a list covers");
});

test("the content setting's host check: with a repo-shaped reference it takes a host of the public class minus exclude, and a \"*.\" pattern only when no name of exclude is under it", async () => {
  const s = await startReceiver({ scopes: REPO });
  let n = 0;
  const set = async (primaryPattern) => (await s.answer({ id: `cs${n++}`, op: "contentSettings.set", args: ["location", { primaryPattern, setting: "allow" }] })).ok;
  for (const p of ["https://example.org/*", "*://news.example.org/*", "*://*.example.org/*", "http://a-b.example.com:8080/*", "https://notbox.example.net/*", "*://*.other.example.net/*"]) {
    assert.equal(await set(p), true, p);
  }
  for (const p of ["https://box.example.net/*", "https://a.box.example.net/*", "*://*.example.net/*", "*://*.net/*", "http://localhost/*", "http://printer.local/*",
    "https://10.0.0.1/*", "https://box/*", "https://Example.org/*", "https://router.home.arpa/*"]) {
    assert.equal(await set(p), false, p);
  }
  // A set_scopes of another shape is the reference again: the lists' union, as before.
  await s.set({ lists: { md: ["a.example"] }, scopes: { "md-lead": "md" }, default: null, operator: "*" });
  assert.equal(await set("https://example.org/*"), false);
  assert.equal(await set("https://a.example/*"), true);
});

test("C5's public rules with two \"*\" scopes: each scope has its own two allow rules (ids 100 and up), and one block rule 91 holds the tabs of both", async () => {
  const s = await startReceiver({
    tabs: [blank(7), blank(8), blank(9), blank(3)],
    copy: { "tab:7": "md-lead", "tab:8": "md-worker-2", "tab:9": "md-lead" },
  });
  const res = await s.set(REPO);
  assert.deepEqual(res, { rules: 5, closed: 0, refused: 0 });
  assert.deepEqual(noFloor(s.f.sessionRules_), [...pair(100, [7, 9]), ...pair(102, [8]), block([7, 9, 8])]);
  assert.equal(noFloor(s.f.sessionRules_).filter((r) => r.id === dnr.PUBLIC_BLOCK_RULE_ID).length, 1, "one rule 91");
  assert.equal(rule(s, 91).condition.regexFilter, dnr.publicBlockFilter(BOX), "its pattern comes only from the object's exclude");
  // A new tab of one scope changes that scope's pair and rule 91 only.
  const mark = s.f.calls.length;
  const tab = await s.answer({ id: "c1", op: "tabs.create", args: [{ url: "about:blank" }, "md-worker-2"] });
  assert.equal(tab.ok, true);
  await flush();
  const updates = s.f.calls.slice(mark).filter(([p]) => p === "declarativeNetRequest.updateSessionRules").map(([, [d]]) => d);
  assert.deepEqual(updates, [{ removeRuleIds: [102, 103, 91], addRules: [...pair(102, [8, tab.data.id]), block([7, 9, 8, tab.data.id])] }]);
  assert.deepEqual(rule(s, 100), pair(100, [7, 9])[0], "the other scope's rules stay");
});

test("rule 91 comes with the first tab of a \"*\" scope and goes with the last", async () => {
  const s = await startReceiver({ tabs: [blank(3)] });
  assert.deepEqual((await s.set(REPO)).rules, 0, "no tab: no rule");
  assert.deepEqual(ids(s), []);
  const a = (await s.answer({ id: "a", op: "tabs.create", args: [{ url: "about:blank" }, "md-lead"] })).data.id;
  await flush();
  assert.deepEqual(noFloor(s.f.sessionRules_), [...pair(100, [a]), block([a])], "the first tab brings rule 91");
  const b = (await s.answer({ id: "b", op: "tabs.create", args: [{ url: "about:blank" }, "md-worker-2"] })).data.id;
  await flush();
  assert.deepEqual(rule(s, 91), block([a, b]));
  for (const id of [a, b]) {
    s.f.tabs_ = s.f.tabs_.filter((t) => t.id !== id);
    s.f.chrome.tabs.onRemoved.fire(id, { windowId: 1, isWindowClosing: false });
    await flush();
    if (id === a) assert.deepEqual(noFloor(s.f.sessionRules_), [...pair(102, [b]), block([b])], "md-lead's pair goes; rule 91 keeps md-worker-2's tab");
  }
  assert.deepEqual(ids(s), [], "the last tab's close removes rule 91");
});

test("the sweep of one of two \"*\" scopes: its tabs close, its two rules go and its tabs leave rule 91; the other scope keeps its rules", async () => {
  const s = await startReceiver({
    tabs: [blank(7), blank(8), blank(9), blank(3)],
    copy: { "tab:7": "md-lead", "tab:8": "md-worker-2", "tab:9": "md-worker-2" },
  });
  await s.set(REPO);
  assert.deepEqual(ids(s), [91, 100, 101, 102, 103]);
  const mark = s.f.calls.length;
  const res = await s.set(repo(["md-lead"]));
  assert.deepEqual(res, { rules: 3, closed: 2, refused: 0 });
  // The set_scopes' rule update comes before the close: the swept tabs keep rule 91 until they close.
  const [first] = s.f.calls.slice(mark).filter(([p]) => p === "declarativeNetRequest.updateSessionRules").map(([, [d]]) => d);
  assert.deepEqual(first.addRules, [...pair(100, [7]), block([7, 8, 9])]);
  assert.deepEqual(s.f.tabs_.map((t) => t.id), [7, 3]);
  await flush();
  assert.deepEqual(noFloor(s.f.sessionRules_), [...pair(100, [7]), block([7])], "a closed tab leaves rule 91");
  assert.ok(S.sweep.some((v) => v.in.operator === "*" && Object.values(v.in.scopes).includes("*") && v.closes.length > 0), "scopes.json has the sweep of one of two \"*\" scopes");
});

async function heldSweep(held) {
  const s = await startReceiver({ tabs: [blank(7), blank(8), blank(3)], copy: { "tab:7": "md-lead", "tab:8": "md-worker-2" } });
  await s.set(REPO);
  s.f.impl["debugger.getTargets"] = async () => [];
  s.f.impl["tabs.remove"] = async (id) => {
    if (held.includes(id)) throw new Error("Tab " + id + " holds a dialog");
    s.f.closeTab(id);
  };
  await s.set(repo(["md-lead"])).catch(() => {});
  await flush();
  assert.equal(s.r.map.isOrphan(8), true);
  assert.deepEqual(rule(s, 91), block([7, 8]), "the swept tab stays in rule 91");
  return s;
}
const close = async (s, id) => {
  s.f.tabs_ = s.f.tabs_.filter((t) => t.id !== id);
  s.f.chrome.tabs.onRemoved.fire(id, { windowId: 1, isWindowClosing: false });
  await flush();
};

test("a swept tab whose close failed leaves rule 91 at its later close", async () => {
  const s = await heldSweep([8]);
  await close(s, 8);
  assert.deepEqual(rule(s, 91), block([7]), "its close starts the rule update");
});

test("a popup and a replaced tab of a swept tab whose close fails join rule 91 until they close; rule 91 goes when no tab is left in it", async () => {
  const s = await heldSweep([8, 50, 60]);
  s.f.tabs_.push(blank(50));
  s.f.chrome.webNavigation.onCreatedNavigationTarget.fire({ tabId: 50, sourceTabId: 8, sourceFrameId: 0, url: "about:blank" });
  await flush();
  assert.equal(s.r.map.isOrphan(50), true);
  assert.ok(s.f.tabs_.some((t) => t.id === 50), "its close failed");
  assert.deepEqual(rule(s, 91), block([7, 8, 50]), "the popup joins rule 91");
  s.f.tabs_ = s.f.tabs_.filter((t) => t.id !== 8);
  s.f.tabs_.push(blank(60));
  s.f.chrome.tabs.onReplaced.fire(60, 8);
  await flush();
  assert.equal(s.r.map.isOrphan(60), true);
  assert.deepEqual(rule(s, 91), block([7, 50, 60]), "the added tab takes the removed tab's place");
  await close(s, 7);
  assert.deepEqual(noFloor(s.f.sessionRules_), [block([50, 60])], "no tab of a \"*\" scope is left, and rule 91 stays for the others");
  await close(s, 50);
  assert.deepEqual(rule(s, 91), block([60]));
  await close(s, 60);
  assert.deepEqual(ids(s), [], "the last tab's close removes rule 91");
});

test("a popup that joins rule 91 while the update that removes it runs gets rule 91 again", async () => {
  const s = await heldSweep([8, 50]);
  await close(s, 7);
  assert.deepEqual(noFloor(s.f.sessionRules_), [block([8])]);
  const UPDATE = "declarativeNetRequest.updateSessionRules";
  let release;
  s.f.impl[UPDATE] = (d) => new Promise((resolve) => {
    release = () => {
      delete s.f.impl[UPDATE];
      resolve(s.f.chrome.declarativeNetRequest.updateSessionRules(d));
    };
  });
  await close(s, 8);
  assert.equal(typeof release, "function", "the update that removes rule 91 runs");
  s.f.tabs_.push(blank(50));
  s.f.chrome.webNavigation.onCreatedNavigationTarget.fire({ tabId: 50, sourceTabId: 8, sourceFrameId: 0, url: "about:blank" });
  await flush();
  assert.equal(s.r.map.isOrphan(50), true);
  release();
  await flush();
  assert.deepEqual(noFloor(s.f.sessionRules_), [block([50])], "the popup's own update brings rule 91 back for it");
  await close(s, 50);
  assert.deepEqual(ids(s), []);
});

test("a tabs.onReplaced of a swept tab whose added tab closed first: the removed tab leaves rule 91", async () => {
  const s = await heldSweep([8]);
  s.f.chrome.tabs.onRemoved.fire(61, { windowId: 1, isWindowClosing: false });
  s.f.tabs_ = s.f.tabs_.filter((t) => t.id !== 8);
  s.f.chrome.tabs.onReplaced.fire(61, 8);
  await flush();
  assert.equal(s.r.map.isOrphan(61), false, "the added tab gets nothing");
  assert.deepEqual(rule(s, 91), block([7]));
});

test("the rule ids for many \"*\" scopes: two for each scope from 100, the lowest free pair, one rule 91; at most 499 scopes with an open tab fit Chrome's 1000 regex rules, and with more than 495 the fetch window's rules do not", async () => {
  const { names, tabs, tabIds, copy } = many(499);
  const s = await startReceiver({ tabs: [...tabs, blank(3)], copy });
  const res = await s.set(repo(names));
  assert.equal(res.rules, 2 * 499 + 1);
  const all = noFloor(s.f.sessionRules_);
  assert.deepEqual(all.map((r) => r.id).filter((id) => id !== 91), Array.from({ length: 2 * 499 }, (_, i) => 100 + i));
  assert.deepEqual(rule(s, 91), block(tabIds));
  assert.ok(all.length + 86 <= 5000, "inside MAX_NUMBER_OF_SESSION_RULES with every other session rule");
  await assert.rejects(s.r.rules.setFetch([3]), /regex/, "499 scopes: the fetch window's 8 do not fit");
  await s.set(repo(names.slice(0, 496)));
  await assert.rejects(s.r.rules.setFetch([3]), /regex/, "496 scopes: they still do not fit");
  await s.set(repo(names.slice(0, 495)));
  assert.equal((await s.r.rules.setFetch([3])).length, 11, "495 scopes: they fit");
  await s.r.rules.removeFetch();
  // A closed tab frees its scope's pair; the scope's next tab takes the lowest free pair.
  s.f.tabs_ = s.f.tabs_.filter((t) => t.id !== 1010);
  s.f.chrome.tabs.onRemoved.fire(1010, { windowId: 1, isWindowClosing: false });
  await flush();
  assert.equal(rule(s, 120), undefined);
  const created = (await s.answer({ id: "m", op: "tabs.create", args: [{ url: "about:blank" }, "md-010"] })).data.id;
  await flush();
  assert.deepEqual(rule(s, 120).condition.tabIds, [created], "the lowest free pair");
});

test("a rule update past Chrome's regex limit fails closed: the allow rules and rule 8 go, and rule 91 stays for every \"*\" tab", async () => {
  const { names, tabs, tabIds, copy } = many(500);
  const s = await startReceiver({ tabs: [...tabs, blank(3)], copy });
  s.f.regexLimit_ = 2000;
  await s.set(repo(names));
  // The operator's own tab at Chrome's New Tab page gets rule 8 (the operator's "*").
  s.f.chrome.tabs.onCreated.fire({ id: 20, windowId: 1, index: 0, active: true, url: "", pendingUrl: NEW_TAB_URL });
  await flush();
  assert.deepEqual(rule(s, dnr.MARKED_RULE_ID).condition.tabIds, [20]);
  s.f.regexLimit_ = 1000;
  await assert.rejects(s.set(repo(names)), /regex/);
  assert.deepEqual(noFloor(s.f.sessionRules_), [block(tabIds)], "only rule 91 is left, for each tab of a \"*\" scope");
  // The next tab's update is a full replace, which fails again: rule 91 stays and takes the new tab.
  s.f.impl["tabs.create"] = async (props) => ({ id: 77, windowId: 1, ...props });
  const t = await s.answer({ id: "n", op: "tabs.create", args: [{ url: "about:blank" }, "md-000"] });
  assert.equal(t.ok, false);
  assert.deepEqual(ids(s), [91]);
  assert.deepEqual(rule(s, 91).condition.tabIds.toSorted((a, b) => a - b), [77, ...tabIds]);
});

// The feature travel_scopes (C4, the repo profiles; agent-browser docs/contracts/C12.md, the travel): a travel's link
// sends the repo shape with remote scopes (<box>/<session>, C11's remote pattern), each with "*".
test("the hello names the feature travel_scopes, as hello.json does", () => {
  assert.ok(FEATURES.includes("travel_scopes"), "FEATURES has travel_scopes");
  assert.ok(H.hello.features.includes("travel_scopes"));
  assert.deepEqual([...FEATURES], H.hello.features);
});

test("with travel_scopes the repo shape also takes a remote scope with \"*\": alone, several, or beside local scopes; each gets the public class minus exclude", () => {
  for (const names of [["linux/web-1"], ["linux/web-1", "mac.x_1/S-2"], ["md-lead", "linux/web-1"], ["linux", "linux/web-1"]]) {
    const set = scopes.parseScopes(repo(names));
    assert.equal(set.refused, 0, names.join());
    assert.equal(set.repo, true, names.join());
    for (const scope of names) {
      assert.equal(set.listOf(scope), "*", scope);
      assert.ok(scopes.isPublicList(set.entriesOf(scope)), scope);
      assert.equal(scopes.listCovers(set.entriesOf(scope), "news.example.org"), true);
      for (const host of ["127.0.0.1", "box.example.net", "a.box.example.net", "printer.local"]) assert.equal(scopes.listCovers(set.entriesOf(scope), host), false, host);
    }
    assert.equal(set.listOf("linux/web-9"), null, "a remote scope that the object does not name has no list");
  }
  assert.ok(S.cases.some((c) => c.in.operator === "*" && c.refused === 0 && Object.keys(c.applies.scopes).some((k) => k.includes("/")) && Object.values(c.applies.scopes).every((l) => l === "*")),
    "scopes.json has a repo-shaped object with a remote scope");
});

test("a remote scope keeps the rest of the repo shape: with a list name or null, beside a name of neither pattern, with a list, with no exclude or in a blanket shape, each \"*\" fails closed", () => {
  const cases = [
    ["a remote scope with a list name", repo([], { scopes: { "linux/web-1": "*", "linux/web-2": "md" } }), 1],
    ["a remote scope with null", repo([], { scopes: { "linux/web-1": "*", "linux/web-2": null } }), 1],
    ["a local scope with null beside a remote one", repo([], { scopes: { "linux/web-1": "*", "md-ended": null } }), 1],
    ["a name of neither pattern", repo([], { scopes: { "linux/web-1": "*", "a/b/c": "*" } }), 2],
    ["a box part only", repo([], { scopes: { "linux/web-1": "*", "linux/": "*" } }), 2],
    ["a list", repo(["linux/web-1"], { lists: { md: ["a.example"] } }), 1],
    ["no exclude", (({ exclude: _, ...m }) => m)(repo(["linux/web-1"])), 1],
    ["the operator null", repo(["linux/web-1"], { operator: null }), 1],
    ["a default", repo(["linux/web-1"], { default: "md" }), 1],
    ["the operator a list name", repo(["linux/web-1"], { operator: "md" }), 1],
    ["a bad exclude", repo(["linux/web-1"], { exclude: ["box.example.net."] }), 1],
    ["a blanket shape", { lists: {}, scopes: { "linux/web-1": "*" }, default: null, operator: null, exclude: BOX }, 1],
  ];
  for (const [why, msg, refused] of cases) {
    const set = scopes.parseScopes(msg);
    assert.equal(set.refused, refused, why);
    assert.equal(set.repo, false, why);
    for (const [scope, v] of Object.entries(msg.scopes)) if (v === "*") assert.equal(set.listOf(scope), null, `${why}: ${scope}`);
  }
  assert.ok(S.cases.some((c) => c.in.operator === "*" && Object.entries(c.in.scopes ?? {}).some(([k, v]) => k.includes("/") && v !== "*") && c.refused > 0),
    "scopes.json has a repo shape whose remote scope has no \"*\", which fails closed");
});

test("C5's public rules for a travel's remote scope: its own two allow rules, and one rule 91 for the tabs of the local and the remote \"*\" scopes", async () => {
  const s = await startReceiver({
    tabs: [blank(7), blank(8), blank(9), blank(3)],
    copy: { "tab:7": "md-lead", "tab:8": "linux/web-1", "tab:9": "linux/web-1" },
  });
  const res = await s.set(repo(["md-lead", "linux/web-1"]));
  assert.deepEqual(res, { rules: 5, closed: 0, refused: 0 });
  // The ids of the scope rules follow the map's order: each scope's pair is found by its tabs.
  const pairOf = (tabIds) => {
    const first = noFloor(s.f.sessionRules_).find((r) => r.id >= 100 && r.id % 2 === 0 && JSON.stringify(r.condition.tabIds) === JSON.stringify(tabIds));
    assert.ok(first, "a pair for the tabs " + tabIds);
    assert.deepEqual(noFloor(s.f.sessionRules_).filter((r) => r.id === first.id || r.id === first.id + 1), pair(first.id, tabIds));
    return first.id;
  };
  const local = pairOf([7]);
  const remote = pairOf([8, 9]);
  assert.deepEqual([local, remote].sort(), [100, 102]);
  assert.deepEqual(rule(s, 91).condition.tabIds.slice().sort(), [7, 8, 9]);
  assert.deepEqual(rule(s, 91), block(rule(s, 91).condition.tabIds), "one rule 91, with the object's exclude");
  assert.deepEqual(ids(s), [91, 100, 101, 102, 103]);
  // A new tab of the remote scope joins its pair and rule 91.
  const tab = await s.answer({ id: "c1", op: "tabs.create", args: [{ url: "about:blank" }, "linux/web-1"] });
  assert.equal(tab.ok, true);
  s.f.tabs_.push(blank(tab.data.id));
  await flush();
  assert.equal(pairOf([8, 9, tab.data.id]), remote);
  assert.equal(pairOf([7]), local);
  assert.deepEqual(rule(s, 91).condition.tabIds.slice().sort((a, b) => a - b), [7, 8, 9, tab.data.id]);
  // A set_scopes that leaves the remote scope out sweeps its tabs, and its rules go.
  const swept = await s.set(repo(["md-lead"]));
  assert.deepEqual(swept, { rules: 3, closed: 3, refused: 0 });
  await flush();
  assert.deepEqual(noFloor(s.f.sessionRules_).filter((r) => r.id !== 91).map((r) => r.condition.tabIds), [[7], [7]]);
  assert.deepEqual(rule(s, 91), block([7]));
});
