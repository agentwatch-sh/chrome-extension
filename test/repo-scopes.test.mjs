// The repo profiles in the receiver (C4, "The repo profiles"; agent-browser's C11, the receiver's part): the hello's
// feature repo_scopes, a repo-shaped set_scopes whose local scopes each have "*", the content setting's host check,
// C5's public rules for several "*" scopes (one block rule 91, two allow rules for each scope) and the sweep of one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FEATURES } from "../agent/link.js";
import * as scopes from "../agent/scopes.js";
import * as dnr from "../agent/dnr.js";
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
const pair = (id, tabIds) => dnr.publicRules(id, tabIds, BOX).slice(0, 2);
const block = (tabIds) => dnr.publicRules(100, tabIds, BOX)[2];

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
  assert.deepEqual([absent.listOf("md-lead"), absent.refused, [...absent.exclude]], ["*", 0, []], "an absent exclude excludes no more name (C4)");
  assert.ok(S.cases.some((c) => c.in.operator === "*" && Object.keys(c.applies.scopes).length > 1 && c.refused === 0 && Object.values(c.applies.scopes).every((l) => l === "*")), "scopes.json has a repo-shaped object");
});

test("every other \"*\" stays as C4 says: in a mixed object each \"*\" counts 1 in refused and applies as null", () => {
  const cases = [
    ["a remote scope", repo(["md-lead"], { scopes: { "md-lead": "*", "linux/web-1": "*" } }), 2],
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
  const res = await s.set(repo(["md-lead"]));
  assert.deepEqual(res, { rules: 3, closed: 2, refused: 0 });
  assert.deepEqual(s.f.tabs_.map((t) => t.id), [7, 3]);
  assert.deepEqual(noFloor(s.f.sessionRules_), [...pair(100, [7]), block([7])]);
  assert.ok(S.sweep.some((v) => v.in.operator === "*" && Object.values(v.in.scopes).includes("*") && v.closes.length > 0), "scopes.json has the sweep of one of two \"*\" scopes");
});

test("the rule ids for many \"*\" scopes: two for each scope from 100, the lowest free pair, one rule 91; 495 scopes fit Chrome's 1000 regex rules with the fetch window's 8", async () => {
  const n = 495;
  const names = Array.from({ length: n }, (_, i) => `md-${String(i).padStart(3, "0")}`);
  const tabs = names.map((_, i) => blank(1000 + i));
  const copy = Object.fromEntries(names.map((name, i) => [`tab:${1000 + i}`, name]));
  const s = await startReceiver({ tabs: [...tabs, blank(3)], copy });
  const res = await s.set(repo(names));
  assert.equal(res.rules, 2 * n + 1);
  const all = noFloor(s.f.sessionRules_);
  assert.deepEqual(all.map((r) => r.id).filter((id) => id !== 91), Array.from({ length: 2 * n }, (_, i) => 100 + i));
  assert.equal(all.filter((r) => r.id === 91).length, 1);
  assert.equal(rule(s, 91).condition.tabIds.length, n);
  // The fetch window's 8 regexFilters (rules 79 to 86) and rule 5's (dynamic) share Chrome's 1000 regex rules with them.
  const regex = all.filter((r) => typeof r.condition.regexFilter === "string").length + 2 * dnr.REFUSED_ADDRESSES.length + 1;
  assert.equal(regex, 1000, "495 \"*\" scopes with an open tab fill the regex rules; one more does not fit");
  assert.ok(all.length + 86 <= 5000, "inside MAX_NUMBER_OF_SESSION_RULES with every other session rule");
  // A closed tab frees its scope's pair; the scope's next tab takes the lowest free pair.
  s.f.tabs_ = s.f.tabs_.filter((t) => t.id !== 1010);
  s.f.chrome.tabs.onRemoved.fire(1010, { windowId: 1, isWindowClosing: false });
  await flush();
  assert.equal(rule(s, 120), undefined);
  const created = (await s.answer({ id: "m", op: "tabs.create", args: [{ url: "about:blank" }, "md-010"] })).data.id;
  await flush();
  assert.deepEqual(rule(s, 120).condition.tabIds, [created], "the lowest free pair");
});
