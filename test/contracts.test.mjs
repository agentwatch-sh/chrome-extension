// Contracts C4 (the allowlists and the hello) and C10 (the bridge):
// docs/protocol.md is the master, and test/vectors/bridge.json, scopes.json
// and hello.json are its shared vectors. The receiver, the relay and the
// daemon check their code against the same vectors. These tests keep the
// vectors and the text in step; the small reference rules below follow the
// text, so a vector that breaks a rule fails here first. C11's master text,
// its vectors and their tests moved to agent-browser (docs/contracts/C11.md,
// test/vectors/endpoint.json, test/contracts-c11.test.ts) in board task
// ab-v16.94.1; this file checks the short C11 that names them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { CHANNELS, MAX_TO_DAEMON, PART_BYTES, ChannelJoiner, splitParts } from "../agent/wire.js";
import { NEW_TAB_WAIT_MS, OPENER_WAIT_MS, RETRY_AFTER_MS, RETRY_START_MS, RULE_QUIET_MS } from "../agent/popups.js";
import { normalizeAddress, normalizeEntry } from "../shared/domains.js";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const protocol = read("docs/protocol.md");
const bridge = JSON.parse(read("test/vectors/bridge.json"));
const scopesV = JSON.parse(read("test/vectors/scopes.json"));
const helloV = JSON.parse(read("test/vectors/hello.json"));
const blockedV = JSON.parse(read("test/vectors/blocked.json"));
const actV = JSON.parse(read("test/vectors/act.json"));

// The text of one contract: from its "### Cn." heading to the next "### ".
function section(name) {
  const start = protocol.indexOf(`\n### ${name}. `);
  assert.ok(start >= 0, `docs/protocol.md has a section ${name}`);
  const next = protocol.indexOf("\n### ", start + 1);
  return protocol.slice(start, next < 0 ? undefined : next);
}
const C4 = section("C4");
const C5 = section("C5");
const C10 = section("C10");
const C11 = section("C11");

// The rows of the Markdown table under a header line: first cell (a code span) -> the other cells.
function table(text, header) {
  const lines = text.split("\n");
  const at = lines.indexOf(header);
  assert.ok(at >= 0, `the table ${header}`);
  const rows = new Map();
  for (const line of lines.slice(at + 2)) {
    if (!line.startsWith("| ")) break;
    const cells = line.slice(2, -2).split(" | ").map((c) => c.trim());
    const m = /^`([^`]+)`$/.exec(cells[0]);
    assert.ok(m, `the first cell is one code span: ${line}`);
    rows.set(m[1], cells.slice(1));
  }
  return rows;
}

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
// Whether a contract's text says s, whatever its line breaks.
const flat = (t) => t.replace(/\s+/g, " ");
const says = (text, s) => flat(text).includes(flat(s));

const opByName = new Map(bridge.ops.map((o) => [o.op, o]));
const evByName = new Map(bridge.events.map((e) => [e.ev, e]));
const K = bridge.constants;

// ---- C4: the allowlists (set_scopes) and the hello ----

// C4's rules for set_scopes. The relay applies the same rules to its allowlist line (C10, C11).
const NAME = new RegExp(scopesV.pattern);
// A scope is local (NAME) or remote, <box>/<session> (stage 5, board ab-v16.94.7.2: C11's two patterns). A list name
// keeps NAME only.
const REMOTE = new RegExp(scopesV.remotePattern);
const anyScope = (v) => typeof v === "string" && (NAME.test(v) || REMOTE.test(v));
// A valid name (C4): a string that matches the scope pattern. A field that must name a list and
// holds neither a valid name nor null (nor "*" for operator) counts 1 in refused and applies as null.
const validName = (v) => typeof v === "string" && NAME.test(v);
const normalized = (e) => {
  const r = normalizeEntry(e);
  return r.ok && r.entry === e;
};
// C4, the blanket profile (board ab-4wh, review M6 and I1): a local scope's "*" applies only in a blanket-shaped object
// (lists an empty object, default null, operator null or absent, exactly one scope) whose exclude, when present, is a
// list of at most 8 names of at most 512 characters in all, each as C5 writes an entry (one label allowed, no IP
// literal, no trailing dot). Else the "*" counts 1 and applies as null.
const EXCLUDE_LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;
const excludeName = (e) => typeof e === "string" && e.length <= 253 && e.split(".").every((l) => EXCLUDE_LABEL.test(l)) && !/^[0-9.]+$/.test(e);
const goodExclude = (x) => x === undefined || (Array.isArray(x) && x.length <= 8 && x.join("").length <= 512 && x.every(excludeName));
const blanketShape = (msg) => isObj(msg.lists) && Object.keys(msg.lists).length === 0 && msg.default === null && (msg.operator === undefined || msg.operator === null)
  && isObj(msg.scopes) && Object.keys(msg.scopes).length === 1 && goodExclude(msg.exclude);
// The repo shape (C4, the repo profiles): the operator's "*", and one scope or more, each with "*": a local scope, or with
// the feature travel_scopes (travel false: a receiver or a relay without it) a remote one (a travel's link).
const repoShape = (msg, travel = true) => isObj(msg.lists) && Object.keys(msg.lists).length === 0 && msg.default === null && msg.operator === "*"
  && isObj(msg.scopes) && Object.keys(msg.scopes).length > 0 && Object.entries(msg.scopes).every(([s, v]) => (travel ? anyScope(s) : NAME.test(s)) && v === "*") && Array.isArray(msg.exclude) && goodExclude(msg.exclude);
// C4, the IP addresses of a list: a key of addresses applies only for a local scope that scopes names with a list in this
// object (a list name of lists, or a "*" that applies), never in a blanket-shaped object; its value only as an array of at
// most 32 entries, each once, and of it only the canonical addresses. A receiver or a relay without the feature
// (addresses false) ignores the key.
const canonicalAddress = (e) => normalizeAddress(e).entry === e;
function applySetScopes(msg, { travel = true, addresses: withAddresses = true } = {}) {
  let refused = 0;
  const lists = {};
  if (isObj(msg.lists)) {
    for (const [name, v] of Object.entries(msg.lists)) {
      if (!NAME.test(name) || !Array.isArray(v)) {
        refused += 1 + (Array.isArray(v) ? v.length : 0); // the list, and each of its entries
        continue;
      }
      const ok = v.filter(normalized);
      refused += v.length - ok.length;
      lists[name] = ok;
    }
  } else refused += 1;
  const scopes = {};
  if (isObj(msg.scopes)) {
    for (const [scope, v] of Object.entries(msg.scopes)) {
      if (!anyScope(scope)) refused += 1; // applies as absent
      else if (v === "*" && (repoShape(msg, travel) || (NAME.test(scope) && blanketShape(msg)))) scopes[scope] = "*"; // the public host class
      else if (!(v === null || validName(v))) {
        refused += 1;
        scopes[scope] = null; // no list, no fall-back to default
      } else scopes[scope] = v;
    }
  } else refused += 1;
  let def = null;
  if (validName(msg.default)) def = msg.default;
  else if (msg.default !== null) refused += 1; // also a missing default
  if (!isObj(msg.scopes)) def = null; // no scope gets default while the scopes are not known
  let operator = null;
  if (Object.hasOwn(msg, "operator") && msg.operator !== null) {
    const o = msg.operator;
    if (o === "*") operator = "*";
    else if (validName(o)) operator = Object.hasOwn(lists, o) ? o : null;
    else refused += 1;
  }
  // A scope's list: its scopes entry when it has one (no fall-back), else default for a local scope
  // only: a remote scope that scopes does not name has no list (fail closed; board ab-v16.94.7.2).
  const listOf = (scope) => {
    const name = Object.hasOwn(scopes, scope) ? scopes[scope] : NAME.test(scope) ? def : null;
    if (name === "*") return "*";
    return name !== null && Object.hasOwn(lists, name) ? name : null;
  };
  const addresses = {};
  if (withAddresses && Object.hasOwn(msg, "addresses")) {
    if (!isObj(msg.addresses)) refused += 1;
    else {
      for (const [scope, v] of Object.entries(msg.addresses)) {
        const keyOk = NAME.test(scope) && Object.hasOwn(scopes, scope) && listOf(scope) !== null && !blanketShape(msg);
        const valueOk = Array.isArray(v) && v.length <= 32 && new Set(v).size === v.length;
        if (!keyOk || !valueOk) {
          refused += 1 + (Array.isArray(v) ? v.length : 0);
          continue;
        }
        addresses[scope] = v.filter(canonicalAddress);
        refused += v.length - addresses[scope].length;
      }
    }
  }
  return { lists, scopes, default: def, operator, refused, listOf, addresses };
}
// The relay's allowlist line (C11): C4's rules, the roots with --peer-check, and a line with a
// roots field that a relay without --peer-check applies as no line at all.
// An item of roots: an object with an integer pid from 2 and an integer start from 0, both at most
// 2^53 - 1 (Number.isSafeInteger); its other fields are ignored.
const isRoot = (r) => isObj(r) && Number.isSafeInteger(r.pid) && r.pid > 1 && Number.isSafeInteger(r.start) && r.start >= 0;
function applyLine(line, peerCheck) {
  if (!peerCheck && Object.hasOwn(line, "roots")) return { failClosed: true };
  const a = applySetScopes(line);
  let roots = null;
  if (peerCheck) {
    roots = {};
    if (isObj(line.roots)) {
      for (const [scope, list] of Object.entries(line.roots)) {
        if (NAME.test(scope) && Array.isArray(list)) roots[scope] = list.filter(isRoot).map(({ pid, start }) => ({ pid, start }));
      }
    }
  }
  return { ...a, roots };
}
const applied = (a) => ({ lists: a.lists, scopes: a.scopes, default: a.default, operator: a.operator });
// A vector's applies without its addresses (a case with no addresses applies none).
const appliesOf = (v) => {
  const { addresses, ...rest } = v.applies;
  return [rest, addresses ?? {}];
};

test("C4 states the set_scopes request and answer, and the receiver's hello with features", () => {
  assert.ok(C4.includes('`{"t":"req","id":"<id>","op":"set_scopes","lists":{"<list>":["a.example"]},"scopes":{"<scope>":"<list>"},"default":"<list>"}`'));
  assert.ok(C4.includes('`{"rules":<scope rules in force>,"closed":<tabs closed>,"refused":<entries, list names and scopes refused>}`'));
  assert.ok(C4.includes("The daemon waits 10 s for `ping` and `set_scopes`"));
  assert.ok(C4.includes("`" + JSON.stringify({ ...helloV.hello, version: "<manifest version>" }) + "`"), "C4 shows the hello");
  // The feature act: the act of the stored sign-ins (board ab-v16.97.3); the feature fetch: PageFetch's fetch window (board ab-v16.102);
  // the feature blanket: a local scope's "*" (board ab-4wh.2).
  assert.deepEqual(helloV.hello.features, ["scopes", "act", "fetch", "pay", "blanket", "repo_scopes", "export_storage", "travel_scopes", "job", "self_reload", "session_cookies", "cookies_keep", "addresses", "close_all"]);
  assert.deepEqual(helloV.hello.channels, CHANNELS);
  assert.ok(C4.includes("`test/vectors/hello.json`") && C4.includes("`test/vectors/scopes.json`"), "C4 names the vectors");
});

test("the rollout: each side meets the other's old form and fails closed, with C4's texts", () => {
  for (const { hello } of helloV.oldHellos) assert.ok(!(hello.features ?? []).includes("scopes"), "an old receiver's hello names no scopes");
  const old = helloV.toOldReceiver;
  assert.deepEqual(old.req.domains, [], "an empty list: the old receiver blocks every site");
  assert.ok(C4.includes("`" + JSON.stringify({ ...old.req, id: "<id>" }) + "`"), "C4 shows the old request");
  assert.ok(C4.includes(`"${old.browserPage}"`), "C4 shows the Browser page text");
  const { req, res } = helloV.fromOldDaemon;
  assert.equal(req.op, "set_allowlist");
  assert.deepEqual(Object.keys(res).sort(), ["error", "id", "ok", "t"], "channel main: no ch");
  assert.equal(res.id, req.id);
  assert.equal(res.ok, false);
  assert.ok(C4.includes("`" + JSON.stringify({ ...res, id: "<id>" }) + "`"), "C4 shows the answer");
});

// ---- C4 and C5: blocked and the guard (part 1c, board ab-v16.33) ----

// The host that C5's guard judges: an http:/https: URL's, a blob: URL's inner origin's (when that is
// http:/https:); null for any other URL and for a blob: URL of an opaque origin.
function guardHostOf(url) {
  let m = /^blob:(.*)$/.exec(url);
  const raw = m ? m[1] : url;
  m = /^(https?):\/\/([^/:?#]+)(:[0-9]+)?([/?#]|$)/.exec(raw);
  return m ? m[2].toLowerCase() : null;
}
// C5's covered set of the vector's tab, by the last set_scopes (null: none since the worker's start):
// "*" (every host), a list of entries, or null (no host).
function coveredSet(v) {
  if (v.tab.restore) return [v.tab.restore]; // the restore tab of a running import: its domain only
  if (v.in === null || v.tab.orphan) return null;
  const a = applySetScopes(v.in);
  if (v.tab.scope) {
    const name = a.listOf(v.tab.scope);
    return name === null ? null : a.lists[name];
  }
  if (v.tab.marked) return a.operator === "*" ? "*" : a.operator === null ? null : a.lists[a.operator];
  return [...new Set(Object.values(a.lists).flat())]; // a tab of no scope: the union of the lists
}
const coversHost = (entry, host) => host === entry || host.endsWith("." + entry);

test("each guard vector follows C5's guard: the host that it judges and the covered set of its tab", () => {
  const kinds = new Set();
  for (const v of blockedV.guard) {
    const keys = Object.keys(v.tab);
    assert.ok(keys.length <= 1 && keys.every((k) => ["scope", "marked", "orphan", "restore"].includes(k)), `${v.note}: one kind of tab`);
    kinds.add(keys[0] ?? "none");
    if (v.tab.scope) assert.ok(anyScope(v.tab.scope), v.note);
    if (v.tab.restore) assert.equal(normalizeEntry(v.tab.restore).entry, v.tab.restore, v.note);
    const host = guardHostOf(v.url);
    assert.equal(host, v.host, `${v.note}: the host`);
    const set = coveredSet(v);
    const blocks = host !== null && !(set === "*" || (set !== null && set.some((e) => coversHost(e, host))));
    assert.equal(blocks, v.blocks, v.note);
  }
  assert.deepEqual([...kinds].sort(), ["marked", "none", "orphan", "restore", "scope"], "every kind of tab");
  const has = (f) => blockedV.guard.some(f);
  assert.ok(has((v) => v.url.startsWith("blob:") && v.blocks), "a blob: URL of another site");
  assert.ok(has((v) => v.url.startsWith("blob:null/") && v.host === null), "an opaque blob:");
  assert.ok(has((v) => v.tab.marked && v.in?.operator === "*" && !v.blocks), "a marked tab with *");
  assert.ok(has((v) => v.tab.marked && typeof v.in?.operator === "string" && v.in.operator !== "*" && v.blocks), "a marked tab with a list name");
  assert.ok(has((v) => v.tab.marked && v.in && !Object.hasOwn(v.in, "operator") && v.host !== null && v.blocks), "a marked tab with no operator value");
  assert.ok(has((v) => v.tab.orphan && v.blocks && coveredSet({ ...v, tab: {} }).some((e) => coversHost(e, v.host))), "the orphan set: no host, also one on the union");
  assert.ok(has((v) => v.tab.restore && v.in?.operator === "*" && v.blocks), "the restore tab: its domain only");
  assert.ok(has((v) => v.in && !isObj(v.in.scopes) && v.tab.scope && v.blocks), "a set_scopes that is not applied fails closed for a scope's tab");
  assert.ok(has((v) => v.in === null && v.blocks), "before the first set_scopes");
  for (const s of [
    "The guard judges by the lists of the last `set_scopes`, as the scope rules do, not by the last applied one, as the closing rule does",
    "The host of a `blob:` URL is its inner origin's host. A `blob:` URL of an opaque origin (`blob:null/...`), and `about:`, `data:`, `chrome:` and `file:` URLs, have no host",
    "for the restore tab of a running import its `domain` only (rules 6 and 7), from its mark to the import's end",
    "`test/vectors/blocked.json`",
    // Part 1c's live test: the measures as built.
    "against a warm worker layer 2 did not win, also not for a page's own navigation",
    "its page ran in 0 of 80, and its request reached the site in 80 of 80",
    "Popups of a scope-A page to its own site",
    "Back restored that page from the cache (no request) in 3 of 3 runs, and the guard sent the tab to `about:blank`",
  ]) assert.ok(says(C5, s), `C5 says: ${s}`);
  assert.ok(!says(C5, "reports there (not measured)"), "the back/forward cache is measured now");
  // The lead's decisions on PR #23: Q1 from in C4, Q2 the closing rule and the import judge a blob: page by its inner origin, Q3 the fact.
  assert.ok(says(C4, "`from` is the host of the tab's last main-frame commit that C5's guard let stay, so a host that the guard sent away never becomes `from`"), "C4: from");
  assert.ok(says(C5, "closes every tab whose `http:`/`https:` host its list does not cover (a `blob:` page counts by its inner origin's host, as for the guard below"), "C5: the closing rule and blob:");
  assert.ok(says(section("C6"), "Close every tab of the default context whose origin equals `origin` (a `blob:` page by its inner origin"), "C6: the import's close and blob:");
  assert.ok(says(C5, "So in the own-page form the worker's page commits and runs its scripts before layer 3 sends it away (80 of 80)"), "C5: the fact of Q3");
  // The operator's decision on ab-7wg (2026-11-06): service workers stay on; C5 states it and its residues, and waits on no answer.
  assert.ok(says(C5, "The operator chose to keep service workers on (board item ab-7wg, 2026-11-06, the recommended option)"), "C5: the decision of ab-7wg");
  assert.ok(says(C5, "- The guard (service workers stay on: the operator chose the design's choice 2 a, board items ab-8zv and ab-7wg; the residues are below)"), "C5: the guard's heading");
  // review-27 notes 2 and 3, review-28 B1 (board ab-v16.73): the two residues are those of a worker of another scope's site: the own-page form as
  // measured (from memory, no request) and the pass-on form of ab-8zv; a worker of a host on no list is a case of its own (ab-v16.74).
  assert.ok(says(C5, "so the build stays as it is, with two residues for a worker of another scope's site. (1) The own-page form: such a worker can answer a navigation of a scope's tab with its own page (no request); that page commits and runs its scripts for some tens of ms (the measures above) before layer 3 sends the tab away, and a client attached to the tab can read it meanwhile."), "C5: the residue of ab-7wg, the own-page form");
  assert.ok(says(C5, "(2) The pass-on form (board item ab-8zv): such a worker that passes the navigation on sends its request to its site, with the site's cookies, and the site's answer comes back to the worker; its page does not run (the measure below). In both forms, both scopes are the operator's own agents, and no site outside the lists is reached."), "C5: the residue of ab-7wg, the pass-on form");
  // review-28b notes 1 and 2 (board ab-v16.74): the case of a host on no list with its measured effects, and the build that closes it
  // except while the operator's own tab is on that host (ab-214).
  assert.ok(says(C5, "A worker of a host on no list, registered from a marked tab with `\"*\"`, can also answer a navigation of a scope's tab (measured, board ab-v16.73, receiver 0.3.4: the worker's own page committed and ran in 80 of 80; the cached signed-in page ran in 36 of 40, and its request sent the sign-in cookie in 36 of 36; the client got the page's title in 116 of 116, in the bridge's `tabs.onUpdated`, which the relay sends as `Target.targetInfoChanged`; the client's own init script ran in the page in 58 of 58 and sent the title to the client's own site)."), "C5: the worker of a host on no list, measured (ab-v16.73)");
  assert.ok(says(C5, "From receiver 0.3.5 the receiver removes such a site's workers when no marked tab shows a frame of that site any more (the worker removal of the recorded origins, above; the operator's choice on board item ab-214)"), "C5: the worker of a host on no list, the build (ab-v16.74)");
  for (const s of ["asked the operator again", "this text changes when the answer changes the build", "can replace it with a block of service workers", "from its cache (no request)", "with this residue:", "until that build this case stays open"]) assert.ok(!says(C5, s), `C5 no longer says: ${s}`);
});

// Board ab-v16.74 (the operator's answer ab-214; review-30 and the lead's decisions): the worker removal of the recorded origins, as
// agent/workers.js builds it; review-28b note 3: the worker removal's sentence on a new scope and a scope with no list.
test("C5 states the worker removal of the recorded origins: every tab's origins, Chrome's origin filter, the site rule, the check, the events, the windows, the bound, the shared call, the residue, the cost and the measure", () => {
  for (const s of [
    "- The worker removal of the recorded origins (board ab-v16.74, receiver 0.3.5; the operator chose on board item ab-214, 2026-11-06, the recommended option: remove such a site's workers when the operator's tab leaves it;",
    "each web origin (`http:`/`https:`, and a `blob:` URL's inner origin) that a frame of any tab commits (`webNavigation.onCommitted`, the top frame and every sub-frame: a frame can register a worker for its own origin): the marked tabs whatever the `operator` value, the tabs of a scope, the restore tab of an import and every other tab",
    "one key per origin (`worker:<origin>`, the value `true`)",
    // review-30 B3.
    "`browsingData.remove({origins: [o]})` removes the worker of `o` itself (its first-party storage key) and every partitioned worker whose top-level site is the site of `o`",
    "It does not remove a worker that a frame of `o` registered under the top-level site of another page.",
    "the receiver never removes the workers of an origin while a marked tab shows a frame of the same site",
    "The site here is the scheme and the last two labels of the host (an IP address, or a host of one or two labels, as it is); the port does not count.",
    "The rule then keeps more workers, never fewer.",
    "a frame of such a host under a page of a listed site, in a scope's tab, got that worker's page in 5 of 5 (review-30; O11: the guard does not check frames)",
    // The check.
    "The receiver reads the frames of each marked tab (`webNavigation.getAllFrames`) and keeps the last read of each one",
    "For each recorded or waiting origin whose site no marked tab shows and that no list of the last applied `set_scopes` covers, the receiver calls `browsingData.remove({origins: [...]}, {serviceWorkers: true})`, in calls of at most 500 origins",
    "every list of `lists` counts, also the `operator` list and a list that no scope names (the listed sites keep their workers, board item ab-7wg)",
    "for example at the end of a session, when its scope's list becomes `null` (the removal of every worker, above, does not run then)",
    // review-30 B1 and note 4.
    "at each commit and at each navigation error (`webNavigation.onErrorOccurred`: a navigation that ends on an error page sends no `onCommitted`; review-30 B1) of a frame of any tab",
    "when a tab loses the mark or gets it at its `tabs.onCreated` or `tabs.onReplaced` (a popup that gets the mark at its navigation target starts no check: its own commits do)",
    // review-30 notes 1 and 2.
    "the removal ends at most about 4 x `REMOVAL_WAIT_MS` (8 s) after the event while each call ends in time",
    "A frame that a page script removes after its load sends no event (before the end of its load Chromium sends `onErrorOccurred`, review-30b note 6): that tab's last read still shows it, so its site stays shown until that tab's next frame event (a commit or a navigation error), its close, its replace or its mark loss. This window has no time limit while that tab has none of these",
    // review-30c B1: the reads, the work and the guard.
    "a check reads a marked tab again only after an event of its frames (a commit or a navigation error) or when it has no read yet, and reuses the last read of the other marked tabs",
    "Every loop of a check pauses (one task) after each 500 items: over frames, the record, the pending set and the follow-ups, and at a list end's removal of every worker over the shown origins before its call and over the parts after it; each removal call of at most 500 origins is a pause too.",
    // review-30e B1: a new mark or a list change stops the check before its next removal call.
    "A tab that gets the mark during the check (at `tabs.onReplaced` it can show an origin that it committed before the mark), or a change of the lists during the check, stops the check before its next removal call: it keeps the due origins, and one more check reads the new tab and decides",
    // review-30e notes 1 and 2.
    "Until that `set_scopes` a worker of a waiting origin stays, and the case of a host on no list stays open for it",
    // review-30f B1, notes 1 and 3.
    "Each stop (a new mark or a list change during the check, above) adds one more check, so while new marks or list changes keep coming during the checks (for example popups of a marked tab), the removal waits; each stop needs a new marked tab id or an applied `set_scopes` during that check",
    "After that call the record and the pending set lose only the origins that it did not keep (their workers are gone), except one that a tab committed again during the call",
    "A due origin that a list covers or whose site a marked tab shows then joins the record again (or the pending set, with the same bounds), so that a worker that its open page registers after the removal goes when that list ends or the tab leaves",
    "The same holds for a due origin that its part's last filter drops because a marked tab came to its site during the check (review-30g B1).",
    "(also of a site that a marked tab comes to during the check's loops, added with no pause before the call; review-30g B2)",
    "that origin gets no further check (the late-registration case, review-30g note 2).",
    "and of the origins that tabs commit during that check before the call (no read of the check shows them, its loops go over copies of the record and the pending set, and the bound can drop them;",
    // review-30h N1 to N3 (receiver 0.3.14).
    "Such an origin, and a due origin that a commit put back into the record or the pending set and that the check keeps, is then done: a stop of that check or a failed call later in it keeps due only the origins that the check has neither removed nor recorded again, so the next removal of a recorded origin gets a follow-up check of its own (review-30h N2;",
    "A due origin that a commit put back into the record or the pending set and that the check removes gets a follow-up check for that removal too (review-53 note 2;",
    "(4) A list end's removal of every worker keeps only the origins that are due when its check starts: an origin whose follow-up period still runs, or that the timer makes due during that check's pauses, is not kept",
    "of the origins that are due for a follow-up check (above) of those sites or that those lists cover (a removal took them out of the record, and their pages can have registered a worker again; review-30h N3, receiver 0.3.14)",
    "it drops them when it has decided what that removal keeps, just before its call, and notes none during the call (review-30g note 3, review-30h N1).",
    "(3) The follow-up sets hold at most 10,000 origins each: beyond 10,000 removed origins in one period of the follow-up timer, the others get no follow-up check",
    // review-30d B3: the shown sites come only from the reads and the marked commits during the check.
    "The version of a read is taken before the read, so an event of that tab during the read makes the read old for the next check",
    "The shown sites come only from these reads and from the sites of the marked tabs' commits during the running check (refused origins too), never from the record",
    // review-30b note 2: the follow-up check.
    "A follow-up check removes each origin of a removal again (unless it is listed or its site shown then), once, `RECHECK_MS` = 5000 ms to 2 x `RECHECK_MS` after that removal: one timer runs at a time",
    "A read that fails or comes late removes nothing: a worker of a shown origin would break the operator's open page. A removal that fails or comes late keeps its origins in the record or the pending set (Chrome can still end it later). Each logs one line with no origin, and the next check removes again; until then the case stays open.",
    // review-30b B1 and the lead's decision: the bound, its residue and its cost.
    "no page content, any number of frames or origins in any tab, can make the receiver remove a worker of a site that a marked tab shows, or of an origin that a list covers while that list is in force",
    "At the bound it refuses a new origin; it never evicts one",
    "A refused origin waits in a pending set in memory, at most `PENDING_MAX` = 10,000 origins, and each check handles it with the record's rules",
    "the receiver calls `browsingData.remove({excludeOrigins: [...]}, {serviceWorkers: true})` once: it removes every worker except those of the origins that the marked tabs show, of the recorded and waiting origins of their sites and of the recorded and waiting origins that the remaining lists cover",
    "A removal of every worker comes only from a list's end (and from C5's removal of every worker, above), never from page content.",
    "The residue of the bound, exactly: only beyond 1000 recorded and 10,000 waiting origins at once",
    // review-30c B3: the residue of the bound as the code does it.
    "(2) A new listed origin then loses its worker at the end of a list entry that covered such an origin (its own entry or the entry of another such origin), also when its own list stays in force",
    "The end of a list that covered no such origin removes nothing",
    "until a list end's removal of every worker (2, below: it keeps such an origin only when a marked tab's last read shows that origin itself, or when a tab commits it during that check before the call)",
    "also removes the partitioned workers of the listed third-party frames under that site",
    "about 50 KB at the bound",
    "The removals share one bounded call (`removeWorkers`)",
    // review-30b notes 1 and 3.
    "A frame on no list inside a scope's listed page, of the same site or a third-party one, loses its worker at the next check, so its offline pages and push stop",
    "A marked tab that Chrome discards sends no frame event, so its last read stays, and its sites stay shown until its reload",
    "the answer of a `set_scopes` depends only on its own removal, and the record keeps an origin until its own removal succeeds",
    "the operator's sites on no list lose their service workers when no marked tab shows a frame of their site any more, and the sites of a list lose theirs when no list covers them any more",
    "`test/live/workers.py`",
  ]) assert.ok(says(C5, s), s);
  // review-28b note 3: a new scope loses no entry; the workers of an old list's sites go by the record.
  assert.ok(says(C5, "Three changes do not remove the workers. A new scope: no list of it loses an entry."), "C5: a new scope");
  assert.ok(says(C5, "Those workers stay at this removal; the removal of the recorded origins (below) removes them when no list covers their host any more and no marked tab shows their site"), "C5: a scope with no list");
  assert.ok(!says(C5, "so no tab of them can reach a worker"), "C5 no longer says that no tab can reach such a worker");
  // review-30 note 3: the windows in the guard's sentence.
  assert.ok(says(C5, "so this case stays open only while the operator's own tab is on that site, and then for the windows of that removal: the end of its check (at most about 4 x `REMOVAL_WAIT_MS` while each call ends in time and no stop comes; while new marks or list changes stop its checks, longer), until the next frame event, close, replace or mark loss of the tab whose frame a page script removed (no time limit), until the next event after a failed read or removal, and for an origin that the bound did not keep (the residue of the bound, above)."), "C5: the windows of the case of a host on no list");
  for (const old of ["at a marked tab's leave", "MEASURE_PLACEHOLDER", "at the end of any list", "so the workers of its sites go at the next check", "one frame read of each marked tab for each check", "evicts the oldest", "it pauses (one task) after each 1000 items", "Each removal arms its own follow-up timer", "until the next check after a frame that a page script removes", "A tab that gets the mark during the reads stops the check", "leaves the decision to its own check"]) assert.ok(!says(C5, old), `C5 no longer says: ${old}`);
});

test("C4's blocked holds from (board ab-v16.33), each notice vector has C4's shape, and C5 states from and the once rule", () => {
  assert.ok(C4.includes('`{"t":"blocked","tab":<tab id>,"host":"<host>","scope":"<scope>","from":"<host>"}`'), "C4 shows blocked with from");
  assert.ok(says(C4, '`"scope":null` for a tab of no scope and `"from":null` for a tab with no listed host'));
  assert.ok(says(C4, "`test/vectors/blocked.json`"), "C4 names the vector");
  const host = (h) => typeof h === "string" && normalizeEntry(h).ok && normalizeEntry(h).entry === h;
  for (const { note, msg } of blockedV.notices) {
    assert.deepEqual(Object.keys(msg), ["t", "tab", "host", "scope", "from"], `${note}: the fields in C4's order`);
    assert.equal(msg.t, "blocked", note);
    assert.ok(Number.isInteger(msg.tab) && msg.tab >= 0, note);
    assert.ok(host(msg.host), `${note}: host`);
    assert.ok(msg.scope === null || anyScope(msg.scope), `${note}: scope`);
    assert.ok(msg.from === null || host(msg.from), `${note}: from`);
  }
  assert.ok(blockedV.notices.some((n) => n.msg.scope === null && n.msg.from === null), "a notice with both null");
  assert.ok(blockedV.notices.some((n) => n.msg.scope !== null && n.msg.from !== null), "a notice with both");
  for (const s of [
    "`from` is the tab's **last listed host**: the host of its last main-frame commit of an `http:`/`https:` URL (or of a `blob:` URL with such an inner origin) that the guard let stay, so never a host that the guard sent away",
    "A new popup with no such commit takes its opener's (`sourceTabId`, at its `webNavigation.onCreatedNavigationTarget`)",
    "`from` does not say who started the blocked navigation",
    "`scope` is the tab's scope (C10) when the notice goes",
    "A navigation starts at a main-frame `onBeforeNavigate` whose URL is not `about:blank`, and lasts until the next one: a redirect stays in it, and the receiver's own `about:blank` starts none",
  ]) assert.ok(says(C5, s), `C5 says: ${s}`);
});

test("each set_scopes vector applies by C4's rules, with its count in refused", () => {
  assert.ok(C11.includes("`" + scopesV.pattern + "`"), "list names and scopes share C11's pattern: the short C11 names it");
  assert.ok(C4.includes("`" + scopesV.pattern + "`"));
  const vectors = [...scopesV.cases, ...scopesV.raw.map((r) => ({ ...r, in: JSON.parse(r.json) }))];
  for (const v of vectors) {
    const a = applySetScopes(v.in);
    const [rest, addresses] = appliesOf(v);
    assert.deepEqual(applied(a), rest, v.note);
    assert.deepEqual(a.addresses, addresses, `${v.note}: addresses`);
    assert.equal(a.refused, v.refused, `${v.note}: refused`);
    for (const [scope, list] of Object.entries(v.listOf ?? {})) assert.equal(a.listOf(scope), list, `${v.note}: the list of ${scope}`);
    // The feature travel_scopes: a case marked with it applies otherwise without it (each "*" fails closed); every other
    // case applies the same with or without it, so a relay or a receiver without the feature can run it as it is.
    // The feature addresses: a case marked with it holds the key, which a side without the feature ignores (no
    // addresses, no count); every other case holds no key.
    assert.ok(!Object.hasOwn(v, "feature") || ["travel_scopes", "addresses"].includes(v.feature), `${v.note}: the feature marks are travel_scopes and addresses`);
    assert.equal(v.feature === "addresses", Object.hasOwn(v.in, "addresses"), `${v.note}: a case with addresses is marked so`);
    const without = applySetScopes(v.in, { travel: false });
    if (v.feature === "travel_scopes") {
      assert.notDeepEqual(applied(without), rest, `${v.note}: it needs the feature`);
      for (const [scope, val] of Object.entries(v.in.scopes)) if (val === "*") assert.equal(without.listOf(scope), null, `${v.note}: without the feature ${scope} fails closed`);
    } else {
      assert.deepEqual([applied(without), without.refused], [rest, v.refused], `${v.note}: the same without the feature`);
    }
    const noAddresses = applySetScopes(v.in, { addresses: false });
    assert.deepEqual([applied(noAddresses), noAddresses.addresses], [rest, {}], `${v.note}: without the feature addresses`);
    if (v.feature !== "addresses") assert.equal(noAddresses.refused, v.refused, `${v.note}: the same count without the feature addresses`);
    else assert.ok(noAddresses.refused <= v.refused, `${v.note}: without the feature addresses the key counts nothing`);
  }
  assert.equal(vectors.filter((v) => v.feature === "travel_scopes").length, 2, "two cases need travel_scopes");
  // Each rule of C4's addresses has a vector.
  const withA = vectors.filter((v) => v.feature === "addresses");
  const hasA = (f) => withA.some(f);
  const keys = (v) => (isObj(v.in.addresses) ? Object.entries(v.in.addresses) : []);
  const got = (v) => v.applies.addresses ?? {};
  assert.ok(hasA((v) => keys(v).some(([s]) => Object.hasOwn(got(v), s) && Object.values(v.applies.scopes).length > 0)), "a key that applies");
  assert.ok(hasA((v) => keys(v).some(([s]) => REMOTE.test(s) && !Object.hasOwn(got(v), s))), "a remote scope's key counts");
  assert.ok(hasA((v) => keys(v).some(([s]) => !Object.hasOwn(v.in.scopes ?? {}, s) && v.listOf?.[s] && !Object.hasOwn(got(v), s))), "a scope that scopes does not name, with the default list, gets none");
  assert.ok(hasA((v) => blanketShape(v.in) && keys(v).length > 0 && Object.keys(got(v)).length === 0), "a blanket-shaped object applies none");
  assert.ok(hasA((v) => v.in.operator === "*" && Object.values(v.applies.scopes).every((l) => l === "*") && Object.keys(got(v)).length > 0), "a repo-shaped object applies a local scope's");
  assert.ok(hasA((v) => keys(v).some(([s, a]) => Array.isArray(a) && a.length === 33 && !Object.hasOwn(got(v), s))), "33 entries: none");
  assert.ok(hasA((v) => keys(v).some(([s, a]) => Array.isArray(a) && a.length === 32 && got(v)[s]?.length === 32)), "32 entries apply");
  assert.ok(hasA((v) => keys(v).some(([s, a]) => Array.isArray(a) && new Set(a).size < a.length && !Object.hasOwn(got(v), s))), "an entry twice: none");
  assert.ok(hasA((v) => keys(v).some(([s, a]) => Array.isArray(a) && a.some((e) => !canonicalAddress(e)) && got(v)[s]?.length > 0)), "an entry left out, the others apply");
  assert.ok(hasA((v) => Object.hasOwn(v.in, "addresses") && !isObj(v.in.addresses)), "an addresses that is not an object");
  // Each rule of C4 has a vector.
  const has = (f) => scopesV.cases.some(f);
  const lists = (v) => (isObj(v.in.lists) ? v.in.lists : {});
  const scopes = (v) => (isObj(v.in.scopes) ? v.in.scopes : {});
  assert.ok(has((v) => Object.values(lists(v)).some((l) => Array.isArray(l) && l.some((e) => !normalized(e)))), "an entry that is not normalized");
  assert.ok(has((v) => Object.keys(lists(v)).some((n) => !NAME.test(n))), "a list name that does not match");
  assert.ok(has((v) => Object.values(lists(v)).some((l) => !Array.isArray(l))), "a list that is not an array");
  assert.ok(has((v) => Object.values(lists(v)).some((l) => Array.isArray(l) && l.length === 0)), "an empty list");
  assert.ok(has((v) => Object.values(scopes(v)).includes(null)), "a scope with null");
  assert.ok(has((v) => Object.entries(scopes(v)).some(([s, l]) => !NAME.test(s) || !(typeof l === "string" || l === null))), "a scope that applies as absent (a bad name) or as null (a bad value)");
  assert.ok(has((v) => Object.hasOwn(v.in, "lists") && !isObj(v.in.lists)), "lists that is not an object");
  assert.ok(has((v) => Object.hasOwn(v.in, "scopes") && !isObj(v.in.scopes)), "scopes that is not an object");
  assert.ok(has((v) => !Object.hasOwn(v.in, "default")), "a missing default");
  assert.ok(has((v) => Object.hasOwn(v.in, "default") && v.in.default !== null && typeof v.in.default !== "string"), "a bad default");
  assert.ok(has((v) => typeof v.in.default === "string" && !NAME.test(v.in.default)), "a default that is a string but not a valid name");
  assert.ok(has((v) => Object.entries(scopes(v)).some(([s, l]) => NAME.test(s) && l !== null && !validName(l))), "a scope value that is not a valid name");
  assert.ok(has((v) => Object.hasOwn(v.in, "scopes") && !isObj(v.in.scopes) && typeof v.in.default === "string" && v.applies.default === null), "scopes not an object: default applies as null");
  assert.ok(has((v) => [...Object.keys(lists(v)), ...Object.keys(scopes(v))].some((n) => n in Object.prototype)), "names that are properties of a JavaScript object");
  assert.ok(has((v) => typeof v.in.default === "string" && v.listOf && Object.values(v.listOf).includes(v.in.default)), "a scope that gets the default list");
  for (const o of ["*", null]) assert.ok(has((v) => Object.hasOwn(v.in, "operator") && v.in.operator === o), `the operator ${o}`);
  assert.ok(has((v) => typeof v.in.operator === "string" && NAME.test(v.in.operator) && v.applies.operator === null && v.refused === 0), "an operator name that is not in lists");
  assert.ok(has((v) => Object.hasOwn(v.in, "operator") && v.in.operator !== "*" && v.in.operator !== null && !(typeof v.in.operator === "string" && NAME.test(v.in.operator))), "a bad operator");
  // Stage 5 (board ab-v16.94.7.2): a remote scope with a list, the bad forms of one, and a list name with a "/".
  assert.ok(has((v) => Object.entries(v.applies.scopes).some(([s, l]) => REMOTE.test(s) && l !== null && v.listOf?.[s] === l)), "a remote scope with a list");
  for (const s of ["a/b/c", "/a", "a/"]) assert.ok(has((v) => Object.hasOwn(scopes(v), s) && !Object.hasOwn(v.applies.scopes, s)), `the scope ${s} applies as absent`);
  assert.ok(has((v) => Object.hasOwn(lists(v), "a/b") && !Object.hasOwn(v.applies.lists, "a/b")), "a list named a/b applies as absent");
  for (const f of ["scopes", "default", "operator"]) {
    const named = (v) => (f === "scopes" ? Object.values(scopes(v)) : [v.in[f]]).includes("a/b");
    assert.ok(has((v) => named(v) && !JSON.stringify(v.applies).includes('"a/b"')), `a/b in ${f} is no list name`);
  }
  // The fix round of PR #48: a remote scope that scopes does not name has no list, also with a default, and a local
  // one still gets default (B); a local scope and a remote scope with that box part each get their own list (C1).
  const unnamed = (v, isRemote) => Object.entries(v.listOf ?? {}).some(([s, l]) => !Object.hasOwn(scopes(v), s)
    && (isRemote ? REMOTE.test(s) && l === null : NAME.test(s) && l === v.applies.default));
  assert.ok(has((v) => typeof v.applies.default === "string" && Object.hasOwn(lists(v), v.applies.default) && unnamed(v, true) && unnamed(v, false)),
    "a remote scope that scopes does not name has no list under a default; a local one gets the default");
  assert.ok(has((v) => Object.keys(scopes(v)).some((s) => NAME.test(s) && Object.hasOwn(scopes(v), `${s}/web-1`) && v.listOf?.[s] !== v.listOf?.[`${s}/web-1`] && v.listOf?.[s] !== null && v.listOf?.[`${s}/web-1`] !== null)),
    "a local scope and a remote scope with that box part, each with its own list");
});

test("the remote scope pattern is two names of the local pattern with one /; a list name keeps the local pattern", () => {
  const name = scopesV.pattern.slice(1, -1);
  assert.equal(scopesV.remotePattern, `^${name}/${name}$`);
  for (const s of ["linux/web-1", "b.x_1/S-2"]) assert.ok(REMOTE.test(s) && !NAME.test(s) && anyScope(s), s);
  for (const s of ["a/b/c", "/a", "a/", "a//b"]) assert.ok(!anyScope(s), s);
  assert.ok(says(scopesV.remoteNote, "A list name (in lists, in a scope's value, default and operator) matches pattern only."));
});

test("each allowlist line vector applies by C4's rules and C11's roots", () => {
  for (const v of scopesV.lines) {
    const a = applyLine(v.line, v.peerCheck);
    if (v.failClosed) {
      assert.deepEqual(a, { failClosed: true }, v.note);
      continue;
    }
    assert.equal(a.failClosed, undefined, v.note);
    assert.deepEqual(a.roots, v.roots, v.note);
  }
  const has = (f) => scopesV.lines.some(f);
  const items = (v) => (isObj(v.line.roots) ? Object.values(v.line.roots).filter(Array.isArray).flat() : []);
  assert.ok(has((v) => v.peerCheck && !Object.hasOwn(v.line, "roots")), "the peer check, a line with no roots field");
  assert.ok(has((v) => v.peerCheck && Object.hasOwn(v.line, "roots") && !isObj(v.line.roots)), "roots that is not an object");
  assert.ok(has((v) => v.peerCheck && isObj(v.line.roots) && Object.keys(v.line.roots).some((s) => !NAME.test(s))), "a scope that does not match");
  assert.ok(has((v) => v.peerCheck && isObj(v.line.roots) && Object.values(v.line.roots).some((l) => !Array.isArray(l))), "a value that is not a list");
  assert.ok(has((v) => v.peerCheck && items(v).some((r) => !isRoot(r))), "a bad item");
  for (const [name, f] of [["pid 1", (r) => r?.pid === 1], ["pid 2", (r) => r?.pid === 2 && isRoot(r)], ["start 0", (r) => r?.start === 0 && isRoot(r)], ["start -1", (r) => r?.start === -1],
    ["2^53 - 1", (r) => r?.start === Number.MAX_SAFE_INTEGER && isRoot(r)], ["2^53", (r) => r?.start === 2 ** 53 || r?.pid === 2 ** 53], ["a string pid", (r) => typeof r?.pid === "string"],
    ["a fraction", (r) => Number.isFinite(r?.start) && !Number.isInteger(r.start)], ["another field", (r) => isRoot(r) && Object.keys(r).length > 2]]) {
    assert.ok(has((v) => v.peerCheck && items(v).some(f)), `an item: ${name}`);
  }
  assert.ok(has((v) => !v.peerCheck && v.failClosed && v.line.roots === null), "a relay without --peer-check and roots null");
  assert.ok(has((v) => !v.peerCheck && v.failClosed && isObj(v.line.roots)), "a relay without --peer-check and a line with roots");
  assert.ok(has((v) => Object.hasOwn(v.line, "operator")), "the relay ignores the operator field");
});

// ---- C5: the list per scope ----

test("C5 holds the per-scope block: a tab's list, the scope rules, rules 6 to 8, and no rule 2 or 4", () => {
  for (const s of ["**tab's list**", "**scope rules**", "`updateSessionRules`", "session rule id 6", "session rule id 7", "session rule id 8", "Dynamic rules 2 and 4 are gone", "`MAX_NUMBER_OF_SESSION_RULES`"]) {
    assert.ok(C5.includes(s), `C5 says ${s}`);
  }
});

test("the per-scope rules are the contract in force: no target block and no set_allowlist rule is left", () => {
  assert.ok(!protocol.includes("Target (board ab-v16.23)"), "no target block");
  assert.ok(!/\bC(4|5|6|10|11)'s target\b/.test(protocol), "no reference to a target block");
  for (const [name, text] of [["C5", C5], ["C10", C10], ["C11", C11]]) assert.ok(!text.includes("set_allowlist"), `${name} names no set_allowlist`);
});

// ---- C10: the constants ----

test("C10 states each constant of the bridge vector with its value", () => {
  for (const [name, value] of Object.entries(K)) {
    assert.ok(C10.includes(`\`${name} = ${value}\``), `C10 has \`${name} = ${value}\``);
  }
});

test("the bridge vector's link constants are the receiver's, and the limits fit together", () => {
  assert.equal(K.MAX_TO_DAEMON, MAX_TO_DAEMON);
  assert.equal(K.PART_BYTES, PART_BYTES);
  assert.ok(CHANNELS.includes("bridge"));
  assert.ok(K.WAIT_DEFAULT_MS <= K.WAIT_MAX_MS);
  assert.ok(K.MAX_REQUEST > MAX_TO_DAEMON);
  assert.ok(K.MAX_BYTES_IN_FLIGHT >= K.MAX_REQUEST, "the largest request always fits when nothing is in flight");
  // A result part, base64 and its envelope, stays under the daemon's line limit.
  assert.ok(Math.ceil(K.RESULT_PART_BYTES / 3) * 4 + 256 < MAX_TO_DAEMON);
  assert.equal(K.MAX_RESULT % K.RESULT_PART_BYTES, 0);
  assert.ok(C10.includes(`n above ${K.MAX_RESULT / K.RESULT_PART_BYTES}`), "C10 names the largest part count");
});

test("C4 names the result parts and the limits of C10", () => {
  assert.ok(C4.includes("`MAX_BYTES_IN_FLIGHT`"));
  assert.ok(C4.includes("`MAX_RESULT`"));
  assert.ok(C4.includes('{"t":"part","ch":"bridge"'));
  assert.ok(!C4.includes("`MAX_IN_FLIGHT`"), "no global count of requests in flight");
});

// ---- C10: the ops and the events ----

test("C10's op table names exactly the ops of the vector, with the same args, result and default wait", () => {
  const rows = table(C10, "| Op | Args | Result | Default wait | What the receiver does |");
  // The receiver's ops, then the daemon's own ops (board ab-v16.70): rows of the same table, never ops of the receiver.
  const daemonByName = new Map(bridge.daemonOps.map((o) => [o.op, o]));
  assert.deepEqual([...rows.keys()].sort(), [...opByName.keys(), ...daemonByName.keys()].sort());
  for (const name of opByName.keys()) assert.ok(!name.startsWith("daemon."), `${name}: the prefix daemon. is reserved`);
  for (const [name, cells] of rows) {
    const d = daemonByName.get(name);
    if (d) {
      assert.ok(name.startsWith("daemon."), name);
      assert.equal(cells[0], "`[" + d.args.join(", ") + "]`", `${name}: args`);
      assert.equal(cells[1], d.result, `${name}: result`);
      assert.equal(cells[2], d.wait, `${name}: wait`);
      assert.equal(d.inFlightKey, name === "daemon.blocked" ? "blocked" : "pointer", `${name}: its own in-flight key`);
      assert.ok(cells[3].startsWith("Nothing: the daemon answers it itself and never forwards it") && cells[3].includes("A receiver that gets one answers `unknown op`."), `${name}: the receiver's part`);
      continue;
    }
    const o = opByName.get(name);
    assert.equal(cells[0], "`[" + o.args.join(", ") + "]`", `${name}: args`);
    assert.equal(cells[1], o.result, `${name}: result`);
    assert.equal(cells[2], "`" + o.defaultWait + "`", `${name}: default wait`);
    // B1: every CDP command waits up to the largest wait by default; the chrome.* ops do not.
    assert.equal(o.defaultWait, name === "debugger.sendCommand" ? "WAIT_MAX_MS" : "WAIT_DEFAULT_MS", name);
  }
});

test("no op reads or writes cookies, the allowlist, the DNR rules or the import", () => {
  for (const name of opByName.keys()) {
    assert.ok(!/^(cookies|declarativeNetRequest|dnr|browsingData|scripting|storage)\./.test(name), name);
    assert.ok(!["import", "set_allowlist", "set_scopes", "ping"].includes(name), name);
  }
});

test("C10's event table names exactly the events of the vector, with the same fields", () => {
  const rows = table(C10, "| Event | Fields | When |");
  assert.deepEqual([...rows.keys()].sort(), [...evByName.keys()].sort());
  for (const [name, cells] of rows) {
    const spec = evByName.get(name);
    for (const f of [...spec.fields, ...spec.optional]) assert.ok(cells[0].includes(`"${f}"`), `${name}: field ${f}`);
  }
});

test("each op names only arg kinds that C10 defines; a name with ? is an optional last arg", () => {
  for (const kind of Object.keys(bridge.kinds)) assert.ok(C10.includes("`" + kind + "`"), `C10 defines the kind ${kind}`);
  for (const o of bridge.ops) {
    assert.ok(Number.isInteger(o.required) && o.required >= 0 && o.required <= o.args.length, o.op);
    for (const kind of o.kinds) assert.ok(Object.hasOwn(bridge.kinds, kind), `${o.op}: kind ${kind}`);
    assert.equal(o.kinds.length, o.args.length, o.op);
    o.args.forEach((a, i) => assert.equal(a.endsWith("?"), i >= o.required, `${o.op}: ${a}`));
  }
});

// The arg check that C10 states: the count, then the kind of each arg.
const int = (x) => Number.isInteger(x);
const onlyKeys = (o, keys) => Object.keys(o).every((k) => keys.includes(k));
const covered = (host) => bridge.allowlist.some((d) => host === d || host.endsWith("." + d));
// A new tab or window opens at about:blank only (C10, each tab's scope).
const newUrl = (u) => u === "about:blank";
const SCOPE = { test: anyScope }; // a scope of C4 and C11, local or remote (test/vectors/scopes.json)
function patternFits(p) {
  const m = /^(\*|https?):\/\/(\*\.)?([a-z0-9.-]+)(:\d{1,5})?\/\*$/.exec(String(p));
  return m !== null && covered(m[3]);
}
function kindFits(kind, a) {
  switch (kind) {
    case "id": return int(a) && a >= 0;
    case "object": return isObj(a);
    case "string": return typeof a === "string" && a.length > 0;
    case "method": return typeof a === "string" && a.length > 0 && (!a.startsWith("Target.") || bridge.targetMethods.includes(a));
    case "boolean": return typeof a === "boolean";
    case "target":
      return isObj(a) && int(a.tabId) && a.tabId >= 0 && onlyKeys(a, ["tabId", "sessionId"]) &&
        (!Object.hasOwn(a, "sessionId") || (typeof a.sessionId === "string" && a.sessionId.length > 0));
    case "contentType": return bridge.contentTypes.includes(a);
    case "scope": return typeof a === "string" && SCOPE.test(a);
    case "newTab":
      // openerTabId: only the job's background tab (C10, the job window; receiver 0.3.25).
      return isObj(a) && onlyKeys(a, ["url", "active", "windowId", "index", "openerTabId"]) && newUrl(a.url) &&
        (!Object.hasOwn(a, "active") || typeof a.active === "boolean") &&
        ["windowId", "index", "openerTabId"].every((k) => !Object.hasOwn(a, k) || (int(a[k]) && a[k] >= 0));
    case "tabUpdate": return isObj(a) && onlyKeys(a, ["active"]) && typeof a.active === "boolean";
    case "newWindow":
      return isObj(a) && onlyKeys(a, ["url", "focused", "left", "top", "width", "height", "state", "incognito"]) && newUrl(a.url) &&
        (!Object.hasOwn(a, "focused") || typeof a.focused === "boolean") &&
        ["left", "top", "width", "height"].every((k) => !Object.hasOwn(a, k) || int(a[k])) &&
        (!Object.hasOwn(a, "incognito") || a.incognito === true);
    // The mark of an act window (board ab-v16.97.3), a fetch window or a job window.
    case "mark": return a === "act" || a === "fetch" || a === "job";
    case "windowUpdate":
      return isObj(a) && Object.keys(a).length > 0 && onlyKeys(a, ["left", "top", "width", "height", "state", "focused"]) &&
        (!Object.hasOwn(a, "focused") || typeof a.focused === "boolean") &&
        ["left", "top", "width", "height"].every((k) => !Object.hasOwn(a, k) || int(a[k]));
    case "contentDetails":
      return isObj(a) && onlyKeys(a, ["primaryPattern", "setting"]) && ["allow", "block"].includes(a.setting) && patternFits(a.primaryPattern);
    // The merge guard's floor (board ab-v16.99): normalized C5 hosts and tab ids, at most 16 and 1024.
    case "mergeGuard":
      return isObj(a) && onlyKeys(a, ["hosts", "tabs"]) && Array.isArray(a.hosts) && a.hosts.length <= 16 &&
        a.hosts.every((h) => typeof h === "string" && normalizeEntry(h).ok && normalizeEntry(h).entry === h) &&
        Array.isArray(a.tabs) && a.tabs.length <= 1024 && a.tabs.every((t) => int(t) && t >= 0);
    default: return false;
  }
}
// The pair rule of windows.create (C10, board ab-v16.97.3; the mark fetch since board ab-v16.102, the mark job since
// the job window): incognito only with a mark, and a mark only with incognito true.
const pairFits = (o, args) => o.op !== "windows.create" || ["act", "fetch", "job"].includes(args[2]) === Object.hasOwn(args[0], "incognito");
function argsFit(o, args) {
  if (!Array.isArray(args) || args.length < o.required || args.length > o.args.length) return false;
  return args.every((a, i) => kindFits(o.kinds[i], a)) && pairFits(o, args);
}

const waitFits = (req) => !Object.hasOwn(req, "wait") || (int(req.wait) && req.wait >= 1 && req.wait <= K.WAIT_MAX_MS);

test("each request vector is a valid bridge request, and its res has the C10 shape", () => {
  assert.ok(bridge.requests.length >= opByName.size, "at least one request per op");
  const seen = new Set();
  for (const v of bridge.requests) {
    const { req, res } = v;
    assert.equal(req.t, "req");
    assert.ok(!Object.hasOwn(req, "ch"), "a request names no channel: its parts do (C4)");
    assert.equal(typeof req.id, "string");
    const o = opByName.get(req.op);
    assert.ok(o, `known op ${req.op}`);
    seen.add(req.op);
    assert.ok(argsFit(o, req.args ?? []), `${req.id}: args fit ${req.op}`);
    assert.ok(waitFits(req), `${req.id}: wait`);
    assert.deepEqual(Object.keys(res).sort(), ["ch", "data", "id", "ok", "t"]);
    assert.equal(res.t, "res");
    assert.equal(res.ch, "bridge");
    assert.equal(res.id, req.id);
    assert.equal(res.ok, true);
    assert.ok(res.data === null || typeof res.data === "object", `${req.id}: data is an object, a list or null`);
    if (o.result === "`null`") assert.equal(res.data, null, `${req.id}: ${req.op} answers null`);
    // The chrome call the receiver makes for it (null: the receiver's own op).
    if (req.op.startsWith("bridge.")) assert.equal(v.chrome, null);
    else if (req.op === "tabs.remove") {
      // The receiver's close of the per-scope build (C10, board ab-v16.41): Target.closeTarget through chrome.debugger.
      assert.deepEqual([v.chrome[0], v.chrome[1][0], v.chrome[1][1], Object.keys(v.chrome[1][2])], ["debugger.sendCommand", { tabId: req.args[0] }, "Target.closeTarget", ["targetId"]], `${req.id}: the receiver's close`);
    } else assert.ok(Array.isArray(v.chrome) && v.chrome[0].startsWith(req.op.split(".")[0] + "."), `${req.id}: chrome call`);
  }
  assert.deepEqual([...seen].sort(), [...opByName.keys()].sort(), "every op has a request vector");
  assert.ok(bridge.requests.some((v) => Object.keys(v.req).some((k) => !["t", "id", "op", "args", "wait"].includes(k))), "a vector with a field that the receiver ignores");
});

test("each bad request vector breaks one C10 rule and gets an error text of C10", () => {
  const kinds = new Set();
  for (const v of bridge.badRequests) {
    const { req, error } = v;
    assert.ok(C10.includes("`" + error + "`"), `C10 names the error \`${error}\``);
    assert.deepEqual(v.res, { t: "res", ch: "bridge", id: req.id, ok: false, error });
    const o = opByName.get(req.op);
    if (error === "unknown op") assert.equal(o, undefined, req.id);
    else if (error === "bad args") assert.ok(!argsFit(o, req.args ?? []), req.id);
    else if (error === "bad wait") assert.ok(argsFit(o, req.args ?? []) && !waitFits(req), req.id);
    else if (error === "no list for this scope") {
      // The scope check of tabs.create and windows.create (board ab-v16.41): the samples' last applied set_scopes gives the scope no list.
      assert.ok(["tabs.create", "windows.create"].includes(req.op), `${req.id}: only tabs.create and windows.create check the scope's list`);
      assert.ok(argsFit(o, req.args) && waitFits(req), `${req.id}: only the scope check fails`);
      assert.equal(applySetScopes(bridge.setScopes).listOf(req.args[1]), null, `${req.id}: the scope has no list`);
    } else assert.ok(argsFit(o, req.args ?? []) && waitFits(req), `${req.id}: only the tab check fails`);
    if (error === "not an agent tab") kinds.add(req.op);
  }
  // S4 and S6: the restore tab and the receiver's own pages are never bridge tabs.
  for (const op of ["debugger.attach", "debugger.detach", "tabs.update", "tabs.remove"]) assert.ok(kinds.has(op), `not an agent tab: ${op}`);
});

test("each event vector is a valid bridge event", () => {
  const seen = new Set();
  for (const v of bridge.eventVectors) {
    const { ev } = v;
    assert.equal(ev.t, "ev");
    assert.equal(ev.ch, "bridge");
    const spec = evByName.get(ev.ev);
    assert.ok(spec, `known event ${ev.ev}`);
    seen.add(ev.ev);
    for (const f of spec.fields) assert.ok(Object.hasOwn(ev, f), `${ev.ev}: field ${f}`);
    for (const k of Object.keys(ev)) assert.ok(["t", "ch", "ev", ...spec.fields, ...spec.optional].includes(k), `${ev.ev}: field ${k} is in C10`);
    if (v.chrome !== null) assert.equal(v.chrome[0], ev.ev, "the chrome event of the same name");
  }
  assert.deepEqual([...seen].sort(), [...evByName.keys()].sort(), "every event has a vector");
});

test("bridge.tooLarge names what the relay needs for its default action", () => {
  const big = bridge.eventVectors.filter((v) => v.ev.ev === "bridge.tooLarge").map((v) => v.ev);
  assert.ok(big.length >= 3);
  for (const ev of big) {
    if (ev.of === "debugger.onEvent") assert.equal(typeof ev.method, "string");
    if (/^Fetch\./.test(ev.method ?? "")) assert.equal(typeof ev.requestId, "string", "a Fetch event names its request");
  }
  for (const m of ["Fetch.requestPaused", "Fetch.authRequired", "Page.javascriptDialogOpening"]) {
    assert.ok(big.some((ev) => ev.method === m), `a vector for ${m}`);
    assert.ok(C10.includes("`" + m + "`"), `C10 names the default action for ${m}`);
  }
  assert.ok(big.some((ev) => typeof ev.sessionId === "string"), "a vector of a child session");
  // The action strings: the vector's note and C10 each carry them, not only the event names.
  const actions = {
    "Fetch.requestPaused": ["Fetch.continueRequest"],
    "Fetch.authRequired": ["Fetch.continueWithAuth", "CancelAuth"],
    "Page.javascriptDialogOpening": ["Page.handleJavaScriptDialog", "accept: false"],
  };
  const c10Actions = {
    "Fetch.requestPaused": ["`Fetch.continueRequest` with the `requestId`"],
    "Fetch.authRequired": ["`Fetch.continueWithAuth`", '{"response":"CancelAuth"}'],
    "Page.javascriptDialogOpening": ["`Page.handleJavaScriptDialog` with", '{"accept":false}'],
  };
  const notes = bridge.eventVectors.filter((v) => v.ev.ev === "bridge.tooLarge");
  for (const [m, strings] of Object.entries(actions)) {
    const v = notes.find((n) => n.ev.method === m);
    for (const str of strings) assert.ok(v.note.includes(str), `the vector note of ${m} names ${str}`);
    for (const str of c10Actions[m]) assert.ok(C10.includes(str), `C10 names ${str} for ${m}`);
  }
});

test("the result parts vector splits and joins as C4 parts do", () => {
  const v = bridge.resultParts;
  assert.equal(v.ch, "bridge");
  assert.ok(v.parts.length > 1);
  assert.deepEqual(splitParts(v.id, v.res, v.part_bytes, "bridge"), v.parts);
  const j = new ChannelJoiner();
  let out = null;
  for (const p of v.parts) out = j.push(p);
  assert.deepEqual(out, { ch: "bridge", req: v.res }, "the joined bytes are the res");
  assert.equal(v.res.t, "res");
  assert.equal(v.res.id, v.id);
});

test("the daemon's answers and lines to the relay are in C10, with their full shape", () => {
  const errors = new Set();
  for (const { res } of bridge.daemonAnswers) {
    assert.deepEqual(Object.keys(res).sort(), ["ch", "error", "id", "ok", "t"]);
    assert.equal(res.t, "res");
    assert.equal(res.ch, "bridge");
    assert.equal(res.ok, false);
    assert.ok(C10.includes("`" + res.error + "`"), res.error);
    errors.add(res.error);
  }
  assert.deepEqual([...errors].sort(), ["disconnected", "not connected", "timeout", "too large"]);
  assert.ok(C10.includes('`{"t":"res","ch":"bridge","id":"<id>","ok":false,"error":"<text>"}`'));
  for (const line of bridge.daemonLines) {
    assert.equal(typeof line.t, "string");
    assert.ok(C10.includes(`\`{"t":"${line.t}"`), `C10 shows a line {"t":"${line.t}"...}`);
    for (const k of Object.keys(line)) assert.ok(C10.includes(`"${k}":`), `C10 shows the field ${k}`);
  }
});

// ---- C10: each tab's scope ----

test("tabs.create and windows.create take the scope arg, and a new tab opens at about:blank only", () => {
  const SCOPED = ["tabs.create", "windows.create"];
  for (const name of SCOPED) {
    const o = opByName.get(name);
    assert.deepEqual([o.kinds[1], o.required], ["scope", 2], `${name}: the scope arg is required`);
  }
  // windows.create's optional third arg: the mark of an act window (board ab-v16.97.3).
  assert.deepEqual([opByName.get("tabs.create").args.length, opByName.get("windows.create").args, opByName.get("windows.create").kinds.at(-1)], [2, ["createData", "scope", "mark?"], "mark"]);
  assert.ok(SCOPE.test(bridge.scope));
  // Stage 5 (board ab-v16.94.7.2): a remote scope with a list gets its tab, as a local scope does.
  assert.ok(NAME.test(bridge.scope) && REMOTE.test(bridge.remoteScope) && applySetScopes(bridge.setScopes).listOf(bridge.remoteScope) !== null, "the remote scope of the samples has a list");
  assert.ok(bridge.requests.some((v) => v.req.op === "tabs.create" && v.req.args[1] === bridge.remoteScope && v.res.ok), "a positive tabs.create of a remote scope");
  for (const v of bridge.requests.filter((x) => SCOPED.includes(x.req.op))) {
    assert.ok([bridge.scope, bridge.remoteScope].includes(v.req.args[1]), v.req.id);
    assert.deepEqual(v.chrome[1], [v.req.args[0]], `${v.req.id}: the scope goes to the map, not to Chrome`);
  }
  const bad = bridge.badRequests.filter((v) => SCOPED.includes(v.req.op));
  assert.ok(bad.some((v) => v.req.args.length === 1), "no scope arg (an old relay)");
  assert.ok(bad.some((v) => v.req.args.length === 2 && /^https?:/.test(v.req.args[0].url ?? "")), "a site's URL");
  assert.ok(bad.some((v) => v.req.args.length === 2 && !kindFits("scope", v.req.args[1])), "a bad scope");
  assert.ok(bad.some((v) => v.req.op === "windows.create" && Object.hasOwn(v.req.args[0], "tabId")), "no op moves a tab");
  assert.ok(C10.includes("`[createProperties, scope]`") && C10.includes("`[createData, scope]`") && C10.includes("`[createData, scope, mark?]`"));
  assert.ok(bad.filter((v) => v.req.op === "windows.create" && !pairFits(opByName.get("windows.create"), v.req.args)).length >= 3, "the pair rule's vectors");
});

test("bridge.tabScope: its vectors name a tab and a scope, and C10 gives its order", () => {
  const evs = bridge.eventVectors.filter((v) => v.ev.ev === "bridge.tabScope");
  assert.ok(evs.length >= 2, "a popup and a replaced tab");
  for (const v of evs) {
    assert.equal(v.chrome, null, "the receiver's own event");
    assert.ok(int(v.ev.tabId) && v.ev.tabId >= 0);
    assert.ok(SCOPE.test(v.ev.scope));
  }
  assert.ok(C10.includes("Before the popup's `tabs.onCreated`, and before the replaced tab's `tabs.onReplaced`"));
});

test("the daemon's allowlist line is the confirmed set_scopes object; roots only for the relay", () => {
  const lines = bridge.daemonLines.filter((l) => l.t === "allowlist");
  assert.ok(lines.length >= 2);
  for (const l of lines) {
    assert.ok(!Object.hasOwn(l, "domains"), "the one list is gone");
    assert.ok(!Object.hasOwn(l, "keys"), "no keys");
    for (const k of ["lists", "scopes", "default"]) assert.ok(Object.hasOwn(l, k), k);
    assert.equal(applySetScopes(l).refused, 0, "the daemon sends only valid objects");
    if (Object.hasOwn(l, "roots")) {
      assert.ok(isObj(l.roots));
      for (const [scope, list] of Object.entries(l.roots)) assert.ok(NAME.test(scope) && Array.isArray(list) && list.every(isRoot) && list.length > 0, scope);
    }
  }
  assert.ok(lines.some((l) => isObj(l.roots)) && lines.some((l) => !Object.hasOwn(l, "roots")), "a line with roots and one without");
  assert.ok(says(C10, "each live session's roots (C11, the scope's session); the receiver never sees the roots"), "C10: the receiver never sees the roots");
  assert.ok(says(C10, '`"roots":{"<scope>":[{"pid":<pane pid>,"start":<pane start>}]}`'), "C10 shows the roots field");
});

// ---- C10 and C5: the orphan-tabs rules (board ab-v16.41) ----

test("the samples' last applied set_scopes: the union of its lists is the allowlist, and the samples' scope has a list", () => {
  const a = applySetScopes(bridge.setScopes);
  assert.equal(a.refused, 0, "the daemon sends only valid objects");
  assert.deepEqual([...new Set(Object.values(a.lists).flat())].sort(), [...bridge.allowlist].sort());
  assert.notEqual(a.listOf(bridge.scope), null, bridge.scope);
  const noList = bridge.badRequests.filter((v) => v.error === "no list for this scope");
  for (const op of ["tabs.create", "windows.create"]) assert.ok(noList.some((v) => v.req.op === op), `a no-list vector for ${op}`);
  assert.ok(noList.some((v) => Object.hasOwn(bridge.setScopes.scopes, v.req.args[1])), "a scope named null");
  assert.ok(noList.some((v) => !Object.hasOwn(bridge.setScopes.scopes, v.req.args[1])), "a scope that it does not name");
  assert.ok(C10.includes("`no list for this scope`"));
});

test("bridge.tabScopes: C10 states the op, its place in the steps of the link up, and its vector lists tabs and scopes", () => {
  const o = opByName.get("bridge.tabScopes");
  assert.deepEqual([o.args, o.required, o.defaultWait], [[], 0, "WAIT_DEFAULT_MS"]);
  const v = bridge.requests.find((r) => r.req.op === "bridge.tabScopes");
  assert.ok(Array.isArray(v.res.data) && v.res.data.length > 0, "a list");
  for (const e of v.res.data) {
    assert.deepEqual(Object.keys(e).sort(), ["scope", "tabId"]);
    assert.ok(int(e.tabId) && e.tabId >= 0 && SCOPE.test(e.scope), JSON.stringify(e));
  }
  assert.equal(new Set(v.res.data.map((e) => e.tabId)).size, v.res.data.length, "one item for each tab");
  for (const s of ["**steps of the link up**", "2. In the per-scope build only", "When `bridge.tabScopes` fails or times out", "Today's relay (before part 2) runs steps 1, 3 (the list only) and 4"]) {
    assert.ok(says(C10, s), `C10 says: ${s}`);
  }
});

// C10's window rule: the receiver first opens about:blank when no tab stays open other than the item's tabs and the
// tabs with a pending close.
const guardOf = (v) => !v.open.some((t) => !v.closes.includes(t) && !v.pending.includes(t));

test("the window rule: each vector follows C10's rule, also for a pending close (board ab-v16.43)", () => {
  for (const v of bridge.windowRule) {
    assert.ok(v.closes.every((t) => v.open.includes(t)), `${v.note}: an item closes open tabs`);
    assert.equal(guardOf(v), v.guard, v.note);
  }
  const has = (f) => bridge.windowRule.some(f);
  assert.ok(has((v) => v.guard && v.pending.length === 0 && v.open.length === 1), "the browser's only tab");
  assert.ok(has((v) => v.guard && v.pending.some((t) => v.open.includes(t))), "a pending close that is still open counts as closed");
  assert.ok(has((v) => !v.guard && v.pending.length > 0), "a pending close and a tab that stays");
  assert.ok(has((v) => v.closes.length > 1 && v.guard) && has((v) => v.closes.length > 1 && !v.guard), "an item with several closes");
  assert.ok(has((v) => v.guard && v.closes.some((t) => v.pending.includes(t))), "a later item closes a pending tab again (review-17 M1)");
  for (const s of ["**removal queue**", "**window rule**", "**pending close**", "`REMOVAL_WAIT_MS = 2000`", "a client's `Page.close`", "`windowRule`",
    // review-17: the receiver's close (H1), the fallback, a pending close closed again (M1), the gate and the link change (M4),
    // the limits of the item's calls (L1), the bound of the answer (L2), a child session's Page.close (L3), the memory-only limit (L5).
    "The **receiver's close**", "`Target.closeTarget` with the tab's target id", "`Detached while handling command.`", "The fallback: when the attach",
    "a later item that closes the tab (also a `tabs.remove` or an import's close) closes it again, by the receiver's close", "The gate opens at each of these ends", "drops every bridge request that waits in the queue or at a gate",
    "The query and that tab each have a limit of `REMOVAL_WAIT_MS`", "The bound of a `set_scopes` answer", "A `Page.close` on a child session of the tab",
    "The pending closes live in the worker's memory only", "the close of a new tab of `tabs.create` or `windows.create` whose scope lost its list during the op (a tab of the orphan set too) or whose rule update failed", "a restore tab that came after its step's deadline"]) {
    assert.ok(says(C10, s), `C10 says: ${s}`);
  }
  assert.ok(says(C5, "The sweep closes a tab with a pending close again, by the receiver's close"), "C5: the sweep does not skip a held tab");
  // Board ab-v16.63: the dropped close (a no-error answer with no tabs.onRemoved) gets the fallback; its numbers.
  for (const s of ["The **dropped close** (board ab-v16.63, receiver 0.3.4)", "a `Target.closeTarget` that reaches Chrome shortly before the tab's navigation commits answers `{\"success\":true}`, and the tab stays open with no `tabs.onRemoved`",
    "no `tabs.onRemoved` of the tab came `REMOVAL_WAIT_MS` after that answer, the command counts as dropped, and the second close runs", "when the command fails and the tab stays, or at a dropped close whose second close fails or is dropped too (above)",
    "The fallback of a dropped close is one more op of the tab's chain", "a failed fallback then ends the close `REMOVAL_WAIT_MS` after that answer",
    "Chrome answered `{\"success\":true}` in 1 to 3 ms each time"]) {
    assert.ok(says(C10, s), `C10 says: ${s}`);
  }
  assert.ok(says(C5, "that needs a failed attach or a dropped close whose second close fails or is dropped too (C10)"), "C5: a twice-dropped close can lead to a held fallback");
  // Board ab-v16.67 (receiver 0.3.13): the second close, the item's wait for a dropped close, the new bound, the measurement.
  const second = "The **second close** of a dropped close (board ab-v16.67, receiver 0.3.13). The receiver then sends one more "
    + "`Target.closeTarget` with the tab's target id: one op of the tab's chain, as the first one, through the same attachment "
    + "(or through an attach for the close when no attachment of this worker is left: a link change can end it), with the same "
    + "time limit and the same watch. Only when that command also fails, has not answered within `REMOVAL_WAIT_MS`, or is dropped "
    + "too (no `tabs.onRemoved` `REMOVAL_WAIT_MS` after its answer) does the fallback run (below).";
  const itemWait = "A dropped close ends at its second close, about `REMOVAL_WAIT_MS` after the command's answer, so after that wait. "
    + "The item then waits for it (board ab-v16.67, receiver 0.3.13): when a close of the item has not ended at the end of that wait "
    + "and its command answered with no error (a dropped close: its watch, its second close or its fallback still runs), the item "
    + "waits until that close ended, at most `DROPPED_WAIT_MS` = 2 x `REMOVAL_WAIT_MS` (4 s) more.";
  const bound = "An item ends at most five times `REMOVAL_WAIT_MS` (10 s) after it starts (its query, its `about:blank` tab, its wait, "
    + "and the wait for a dropped close, `DROPPED_WAIT_MS`; before receiver 0.3.13 three times, 6 s)";
  const daemon = "With a dropped close, the sweep's item at its bound and the key removals take up to six times `REMOVAL_WAIT_MS` (12 s): "
    + "so that item alone, or several long items, can make the answer later than the daemon's 10 s (C4).";
  for (const s of [second, itemWait, bound, daemon, "When a later close's command still runs on the tab at that time (a borrowed attachment, below), that command is the further `Target.closeTarget`",
    "A dialog that holds the fallback's `chrome.tabs.remove` ends the item at that limit: the tab counts as not closed and stays pending.",
    "A close that ended within the first wait adds no wait",
    "Then a second `Target.closeTarget` closed the tab 5 of 5 times with no dialog", "a `chrome.tabs.remove` opened the `beforeunload` dialog 5 of 5 times (5.0 to 7.8 ms after the call)",
    "Not measured: Google Chrome 157.0.8103.78."]) {
    assert.ok(says(C10, s), `C10 says: ${s}`);
  }
  for (const gone of ["the command counts as failed, and the fallback runs (below)", "A dropped close ends at its fallback, about `REMOVAL_WAIT_MS` after the command's answer, so after the item's wait",
    "An item ends at most three times `REMOVAL_WAIT_MS` (6 s) after it starts"]) {
    assert.ok(!says(C10, gone), `C10 no longer says: ${gone}`);
  }
  // review-17b: B1 (pending from the start of the close), N1 (the chain), N2 (step 3), N3 (a tab that the sweep cannot close leaves its scope).
  for (const s of ["a close is pending from the moment its item starts it (for the receiver's close, from the moment it joins the tab's chain; for a client's `Page.close`, from its send) until the tab's `tabs.onRemoved`, or until it fails and the tab stays (after the fallback too, and, when the receiver sent a `Target.closeTarget` command, only after that command also answered",
    "a late `Page.close` answer with no error leaves the close pending, and a late error ends it", "also one that still waits in the tab's chain, or is still in its attach",
    // review-17c: the chain op ends before a held fallback (note 1); the orphan set in C10 (T11, T12, T13); a new entry's limit (note 5).
    "The op ends when the command answered, or when the fallback called `chrome.tabs.remove`;", "The close stays pending outside the chain (below), so a held fallback never stops the tab's chain",
    "a tab of the sweep leaves its scope at the end of the item, into the orphan set", "the sweep takes such a tab out of its scope into the orphan set",
    "The limits of a tab that a sweep item does not close", "a window rule that failed or came late, with no close and no dialog", "the held `chrome.tabs.remove` call does not end",
    "The limit of a new entry", "the end of a sweep item that did not close the tab", "The receiver's close is one op of the tab's chain of attaches",
    "only when it made one: never the bridge's attachment", "lists no target for the tab", "it never detaches the attach of a receiver's close that runs"]) {
    assert.ok(says(C10, s), `C10 says: ${s}`);
  }
  // review-17c B1: both cases, the orphan set, the true limits.
  for (const s of ["A tab that the sweep's item does not close leaves its scope at the end of that item", "The item's window rule failed or came late (C10): then no close starts, and no dialog opens",
    "The receiver keeps the tab's id in the **orphan set**, in memory", "the guard and the closing rule treat it as a tab with no list", "Each later sweep item closes it again by the receiver's close, whatever its URL",
    "after a dismiss the page stays, and the held `chrome.tabs.remove` call does not end", "After a worker start the orphan set is gone", "its key leaves the copy. The answer waits for that removal",
    "The relay drops it from its model at its next `allowlist` line whose `scopes` and `lists` are objects", "except a tab of the orphan set"]) {
    assert.ok(says(C5, s), `C5 says: ${s}`);
  }
  assert.ok(!says(C5, "The case needs a failed attach, a `beforeunload` handler and a user activation of the page; its limit is a tab of no scope that stays open until someone answers its dialog"), "C5: the old, wrong limit is gone");
  // review-17c notes 3 and 4, and the C4 nits (T18).
  assert.ok(says(C4, "the copy's key removals of the sweep have ended"), "C4: the answer waits for the key removals");
  assert.ok(says(C4, "after an answer that came later than 10 s (C10, the bound of a `set_scopes` answer), the receiver's new rules are in force"), "C4: a late answer");
  assert.ok(says(C4, "After an `ok: false` of a failed worker removal (C5)"), "C4: an ok:false of a failed worker removal");
  // review-17d N4: each orphan-set text that part 1a builds from, and the full windowRuleNote.
  for (const [name, text, list] of [
    ["C5", C5, ["a tab of the orphan set (the sweep, below) has no list, so its `http:`/`https:` page closes", "but every host for a tab of the orphan set",
      "Rule 2 counts only an `ok` in time (C4: the daemon wrote its line)", "its next `allowlist` line whose `scopes` and `lists` are objects",
      "a removal that fails, or that has not ended within `REMOVAL_WAIT_MS`, makes the answer `ok: false`", "but the queue item does not",
      "a popup of a tab of the set, and the added tab of a `tabs.onReplaced` of a tab of the set",
      "as the removed tab of a `tabs.onReplaced`"]],
    ["C10", C10, ["a tab of the orphan set (C5, the sweep), and the operator's own tabs", "The sweep never closes a tab of no scope, except a tab of the orphan set",
      "`set_scopes` sweeps again, also the tabs of the orphan set", "The orphan set lives in memory too", "After a worker start such a tab is a plain tab of no scope",
      "never enters the map (review-17d): it joins the orphan set at once", "gets no key in the copy and no `bridge.tabScope`", "The orphan set spreads as the mark does",
      "whose id leaves the set", "a popup or a replaced tab whose scope has no list never enters the map: it is in the orphan set from the start",
      "a window rule that failed or came late (case 2)", "a command that has not answered within `REMOVAL_WAIT_MS` counts as failed, and the fallback runs",
      "and for the copy's key removals of the sweep", "it writes no entry, the new tab joins the orphan set"]],
    ["C4", C4, ["answered `ok` in time (within the 10 s, so the daemon wrote its `allowlist` line", "answered `ok` in time to a `set_scopes` that holds it",
      "A key removal that fails, or that has not ended within `REMOVAL_WAIT_MS`"]],
  ]) {
    for (const s of list) assert.ok(says(text, s), `${name} says: ${s}`);
  }
  assert.ok(!says(C10, "stays in its scope until the next applied `set_scopes`"), "C10: the false limit of a new entry is gone");
  // review-17e: B1 (rule 2's split and its restart gate), the second layer, N1 to N7, and the mutations that no test caught
  // (M3, M8, M10, M11, M12, M13, M15, M19, M32, M33).
  for (const [name, text, list] of [
    ["C4", C4, ["sends the second after the `ok` in time of the first", "no launch's scope and no name of the file enters a `set_scopes` until the first `set_scopes` of rule 1 is answered `ok` in time",
      "or of a failed key removal (C5, the sweep)", "(C10), makes the answer `ok: false` (C5, the sweep)"]],
    ["C5", C5, ["A tab leaves the set at its `tabs.onRemoved`", "also at its gate after a daemon restart", "from the first applied `set_scopes` after the worker's start on; it never enters the map",
      "a new tab of `tabs.create` or `windows.create` whose scope loses its list during the op"]],
    ["C10", C10, ["and closes in the removal queue by the receiver's close, with the window rule", "leaves it open in no scope, never in the ended scope",
      "also after the opener's own kept entry of its old scope has expired", "or has a kept entry of one (`TOMBSTONE_MS` after its close), joins the set",
      "it joins the orphan set and closes at once", "So neither a close that a dialog holds (case 1) nor a window rule that failed or came late (case 2) leaves it in its old scope, and a later session of the same name never gets it",
      "Before that first applied `set_scopes` the lists are not known yet: such a tab enters the map with its scope", "It also keeps the orphan-set membership of a tab that closed for `TOMBSTONE_MS`",
      "when the receiver sent a `Target.closeTarget` command, only after that command also answered", "a command that has not answered keeps the close pending, also when the fallback failed",
      "`debugger.attach`, `debugger.sendCommand`, `tabs.update` and `tabs.remove` of a tab of the orphan set", "`debugger.detach`, `tabs.get` and `bridge.release`",
      "a tab of the orphan set, not an entry of the map", "the end of a sweep item that did not close it, or a `tabs.onReplaced`"]],
  ]) {
    for (const s of list) assert.ok(says(text, s), `${name} says: ${s}`);
  }
  assert.ok(!says(C10, "also the entry of a popup that closed at once"), "C10: the stale kept-entry phrase is gone (review-17e N2)");
  // The second layer: an op of a tab of the orphan set gets not an agent tab, for each op that gives a client control of a tab.
  const orphanOps = bridge.badRequests.filter((v) => v.perScope && v.error === "not an agent tab").map((v) => v.req.op).sort();
  assert.deepEqual(orphanOps, ["debugger.attach", "debugger.sendCommand", "tabs.remove", "tabs.update"], "a vector for each refused op of an orphan-set tab");
  assert.equal(flat(bridge.windowRuleNote), flat("C10, removals and the last window (board ab-v16.41): one item of the receiver's removal queue. open: the tab ids of its tabs.query; pending: the tabs with a pending close (a close is pending from the moment its item starts it, for the receiver's close from the moment it joins the tab's chain, for a client's Page.close from its send, until the tab's tabs.onRemoved, or until it fails and the tab stays, after the fallback too and, when the receiver sent a Target.closeTarget command, only after that command also answered; a late answer counts as any answer); closes: the tabs that the item closes. guard: the receiver first opens an about:blank tab (not active, in no scope) in the window of the item's last tab, because no tab stays open other than the item's tabs and the pending ones."), "the full windowRuleNote");
  assert.ok(says(bridge.windowRuleNote, "a close is pending from the moment its item starts it"), "the windowRuleNote has the same definition");
  // review-17b N7 and review-17c note 7: no sentence lets the sweep, the closing rule or a later item skip a tab with a
  // pending close (also a paraphrase: "skips", "never closes ... again").
  for (const [name, text] of [["C5", C5], ["C10", C10]]) {
    for (const sentence of flat(text).split(/(?<=\.)\s+/)) {
      const skips = /\b(skips?|skipped|neither does|ignores?|ignored|alone|passes over)\b/i.test(sentence) || /\bnever close[sd]?\b[^.]*\bagain\b/i.test(sentence);
      assert.ok(!(skips && /pending close/i.test(sentence)), `${name}: no rule skips a tab with a pending close: ${sentence}`);
    }
  }
});

// Board ab-v16.88 (review-34 notes 1 and 2): step 3 of the cleanup waits for a running close command, and
// ends the attach of a receiver's close right after the close's op.
test("C10 step 3: the cleanup never ends an attachment while a close command runs, and ends a close's attach right after its op (board ab-v16.88)", () => {
  const step3 = "In the per-scope build it never detaches the attach of a receiver's close that runs: "
    + "each detach goes into the tab's chain, and the detach of each tab of the old link (a bridge tab, a tab that the attach "
    + "of a receiver's close holds, and a tab with an op in its chain) joins that chain at the link change, so it runs after the "
    + "close's op and before any op of the new connection (as `reset()` of `agent/attach.js` does). A tab that only "
    + "`chrome.debugger.getTargets()` reports, and that the new connection attached or whose op of the new connection runs, is "
    + "not detached. At a link change the cleanup never ends an attachment while a `Target.closeTarget` command of a receiver's "
    + "close runs on it (board ab-v16.88, receiver 0.3.12; at a worker's start the receiver knows no command of the worker "
    + "before it): while such a command has not answered (also after its time limit), the detach waits outside the tab's chain "
    + "for the answer, then checks again in the chain (a close of the new connection can borrow the attachment during the "
    + "wait). Until then a new bridge attach of the tab gets Chrome's error (`Another debugger is already attached to the "
    + "tab`). At a link change, when no close command runs, the attach of a receiver's close ends right after the close's op, "
    + "so a new bridge attach after that op finds the tab free. With no link change, a close's own attach stays after a "
    + "no-error answer until the tab closes or the dropped close's fallback ends it (after its second close: at once when "
    + "that close fails, `REMOVAL_WAIT_MS` after its answer when Chrome drops it too, or later while "
    + "a borrowed command still runs). The wait ends at the command's answer, at the tab's close (Chrome then fails the "
    + "command), or at the worker's restart, which drops the receiver's state; it has no time bound of its own, since a bound "
    + "would end an attachment while a command runs.";
  assert.ok(says(C10, step3), "C10 step 3 has the new text");
  // The old rule, and the first text of this board task (before its review: no "at a link change", no end of the wait).
  for (const gone of ["and a tab whose chain runs is not detached", "The cleanup never ends an attachment while",
    "(board ab-v16.88, receiver 0.3.12): while", "When no close command runs, the attach of a receiver's close ends"]) {
    assert.ok(!says(C10, gone), `C10 no longer says: ${gone}`);
  }
});

// review-81 note 3: after a bridge deadline each kind of close keeps its own end. Board ab-v16.90: the probe of a client's
// Page.close (it answers before its dialog opens, and an error comes only when Chrome did not start the close).
test("C10: after a bridge deadline a client's Page.close stays pending until tabs.onRemoved or its Chrome error, a receiver close until it fails; the measured Page.close (board ab-v16.90)", () => {
  assert.ok(says(C10, "A bridge deadline ends the request's wait for an answer, not a close that already went to Chrome: a client's `Page.close` stays pending until `tabs.onRemoved` or its Chrome error, and a receiver close until `tabs.onRemoved` or until it fails (above)."),
    "C10: each kind of close keeps its own end after a bridge deadline (review-81 note 3)");
  assert.ok(!says(C10, "that close stays pending until `tabs.onRemoved` or its Chrome error"), "C10: the old sentence, which fits only a client's Page.close, is gone");
  for (const s of [
    "Chrome answered `{}` in 0.4 to 1.8 ms (CDP: 0.2 to 0.5 ms), before the dialog opened",
    "brought no answer to that `Page.close`, and the dialog stayed open",
    "in that order, `{}`, and the close started (10 of 10, and 10 of 10 through CDP); in the other order, `Debugger is not attached to the tab with id: <id>.`, and no close started (4 of 4)",
    "No `Page.close` answered `Detached while handling command.`",
    "So a client's `Page.close` ends its pending close at an error only when Chrome did not start that close (in each measured case)",
  ]) {
    assert.ok(says(C10, s), `C10 says: ${s}`);
  }
});

// C5's sweep: at an applied set_scopes (scopes and lists are objects), every tab of the map whose scope has no list,
// and every tab of the orphan set, whatever its old scope; never another tab of no scope.
function sweepOf(msg, map, orphans = []) {
  if (!isObj(msg.scopes) || !isObj(msg.lists)) return { applied: false, closes: [] };
  const a = applySetScopes(msg);
  const closes = Object.entries(map).filter(([, scope]) => a.listOf(scope) === null).map(([id]) => Number(id));
  return { applied: true, closes: [...closes, ...orphans].sort((x, y) => x - y) };
}

test("the sweep: each vector closes the tabs whose scope has no list, and none at a set_scopes that is not applied", () => {
  for (const v of scopesV.sweep) {
    for (const [id, scope] of Object.entries(v.map)) assert.ok(/^\d+$/.test(id) && anyScope(scope), `${v.note}: ${id} -> ${scope}`);
    const orphans = Object.keys(v.orphans ?? {}).map(Number), noScope = v.noScope ?? [];
    for (const t of [...orphans, ...noScope]) assert.ok(!Object.hasOwn(v.map, String(t)), `${v.note}: tab ${t} is in no scope, so not in the map`);
    for (const old of Object.values(v.orphans ?? {})) assert.ok(anyScope(old), `${v.note}: the old scope ${old}`);
    assert.deepEqual(sweepOf(v.in, v.map, orphans), { applied: v.applied, closes: v.closes }, v.note);
  }
  const has = (f) => scopesV.sweep.some(f);
  const scopes = (v) => (isObj(v.in.scopes) ? v.in.scopes : {});
  assert.ok(has((v) => v.in.default === null && v.closes.some((t) => !Object.hasOwn(scopes(v), v.map[t]))), "a scope that is not named, with default null");
  assert.ok(has((v) => v.closes.some((t) => scopes(v)[v.map[t]] === null)), "a scope named null");
  assert.ok(has((v) => v.closes.some((t) => typeof scopes(v)[v.map[t]] === "string" && !Object.hasOwn(v.in.lists, scopes(v)[v.map[t]]))), "a list that is not in lists");
  assert.ok(has((v) => typeof v.in.default === "string" && Object.values(v.map).some((s) => !Object.hasOwn(scopes(v), s)) && v.closes.length === 0), "a scope that is not named, with a default list, stays");
  assert.ok(has((v) => typeof v.in.default === "string" && Object.hasOwn(v.in.lists, v.in.default) && v.closes.some((t) => REMOTE.test(v.map[t]) && !Object.hasOwn(scopes(v), v.map[t]))
    && Object.entries(v.map).some(([t, s]) => NAME.test(s) && !Object.hasOwn(scopes(v), s) && !v.closes.includes(Number(t)))), "a remote scope that is not named closes under a default list; a local one stays");
  assert.ok(has((v) => !v.applied && Object.hasOwn(v.in, "scopes") && !isObj(v.in.scopes)), "scopes not an object: no sweep");
  assert.ok(has((v) => !v.applied && Object.hasOwn(v.in, "lists") && !isObj(v.in.lists)), "lists not an object: no sweep");
  // A refused scopes entry (neither null nor a valid name) applies as null, and its tab closes.
  assert.ok(has((v) => v.applied && v.closes.some((t) => { const e = scopes(v)[v.map[t]]; return e !== undefined && e !== null && !validName(e); })), "a refused entry follows what applies");
  // review-17d N5: an orphan-set tab closes (also when its old scope has a list again), a plain tab of no scope stays, and no sweep
  // at a set_scopes that is not applied closes an orphan-set tab.
  // review-17e N6: the old scope of the orphan-set tab has a list again in that set_scopes, and the tab still closes.
  assert.ok(has((v) => v.applied && Object.entries(v.orphans ?? {}).some(([t, old]) => applySetScopes(v.in).listOf(old) !== null && v.closes.includes(Number(t))) && (v.noScope ?? []).length > 0), "an orphan-set tab whose old scope has a list again closes; a plain tab of no scope stays");
  assert.ok(has((v) => !v.applied && Object.keys(v.orphans ?? {}).length > 0 && v.closes.length === 0), "no sweep of the orphan set at a set_scopes that is not applied");
  for (const s of ["The sweep (board ab-v16.41", "An **applied** `set_scopes`", "at its rule update, before the sweep's `tabs.query`", "`sweep` in `test/vectors/scopes.json`"]) {
    assert.ok(says(C5, s), `C5 says: ${s}`);
  }
});

test("the orphan-tabs rules are in the text: the kept map, its copy and restore, the kept entries, and the daemon's rules", () => {
  for (const s of ["The map stays at each disconnect", "`chrome.storage.session`", "`tab:<id>`", "`TRUSTED_CONTEXTS`", "`RESTORE_MAX_MS = 2000`", "`TOMBSTONE_MS = 10000`", "never goes to `chrome.storage.local`", "A new entry after the sweep (board ab-v16.41)", "drops only a write for a tab that no longer exists"]) {
    assert.ok(says(C10, s), `C10 says: ${s}`);
  }
  assert.ok(says(C5, "keeps every session rule, the map and the marks"), "C5: the scope rules stay at a link change");
  const daemon = C4.slice(C4.indexOf("**The tabs of a session that ended (board ab-v16.41).**"));
  assert.ok(daemon.length > 100, "C4 has the daemon's rules");
  for (let i = 1; i <= 6; i++) assert.ok(daemon.includes(`\n${i}. `), `C4: rule ${i}`);
  for (const s of ["first complete read of its sessions", "a good read of zero sessions sends an empty `scopes`", "splits a merged update", "not at the next `link` up", "`end_scope` stays as it is", "Declined (the daemon lead"]) {
    assert.ok(says(daemon, s), `C4 says: ${s}`);
  }
  assert.ok(protocol.includes("The orphan-tabs rules (board task ab-v16.41"), "the intro says which build holds them");
});

// The sentences of a text, whatever their line breaks.
const sentences = (text) => flat(text).split(/(?<=\.)\s+/);

test("review-17f's notes (board ab-v16.48): the daemon's file and gate, the orphan set's ops, and the exceptions", () => {
  const daemon = C4.slice(C4.indexOf("**The tabs of a session that ended (board ab-v16.41).**"));
  // Note 1: the first set_scopes names every live session, except a scope that rule 2 keeps out; no sentence says it
  // without the exception.
  assert.ok(says(daemon, "1. The first `set_scopes` on each connection names every live session, except a scope that rule 2 keeps out: a name of the file of ended scopes, and the scope of a launch while rule 2's gate is shut"), "C4: rule 1's exception");
  assert.ok(says(C4, "names every live session, except a scope that rule 2 keeps out (the tabs of a session that ended, below: a name of the file of ended scopes, and the scope of a launch while rule 2's gate is shut)"), "C4: the set_scopes bullet's exception");
  assert.ok(says(protocol, "the daemon names every live session in its first `set_scopes` on each connection, except a scope that rule 2 of C4 keeps out"), "the intro's exception");
  const live = sentences(protocol).filter((x) => /names every live session/.test(x));
  assert.ok(live.length >= 3, "the three places");
  for (const x of live) assert.ok(/names every live session( in its first `set_scopes` on each connection)?, except a scope that rule 2 (of C4 )?keeps out/.test(x), `the exception: ${x}`);
  // Note 2: the daemon sends its current object again, also when no answer comes, and rule 2 applies to it.
  for (const s of ["When that answer is `ok: false`, comes late, or does not come (no answer within the 10 s, or the link drops before it), the daemon sends its current object again (the live sessions and the lists of that moment), still without a launch's scope and without the names of the file, until one gets an `ok` in time",
    "After a link drop that object is the first `set_scopes` of the next connection", "sends its current object again (agentwatch picks the delay; rule 2 below applies to it too)"]) {
    assert.ok(says(C4, s), `C4 says: ${s}`);
  }
  assert.ok(!says(C4, "sends that object again"), "C4: the old resend of that object is gone");
  // Note 3: the daemon lead's file of ended scopes, the restart gate, and the failure modes of the file with their fixes.
  for (const s of ["The **file of ended scopes**: a small file of mode 0600 in the daemon's state folder", "The daemon writes a name into it at the session's end",
    "It prunes the name when a `set_scopes` without the name (with a `default` list: with its `null`), sent after the write, gets an `ok` in time",
    "No `set_scopes` names a scope while its name is in the file, also when a new live session has that name",
    "an old X ends, a new X launches, and the daemon stops before the `ok` in time of the split's first `set_scopes`", "The **restart gate**",
    "after a daemon start no launch's scope and no name of the file enters a `set_scopes` until the first `set_scopes` of rule 1 is answered `ok` in time",
    "The failure modes of the file, and their fixes:", "A lost write:", "So the daemon writes the name first: before its `end_scope`, before its next `set_scopes`, and before a launch can take the name",
    "The write replaces the file in one step (a new file, then a rename), so a stop never leaves half a file",
    "A lost prune:", "the daemon removes a name from the file before any `set_scopes` names it again", "A stop of the box: the file needs no sync to disk",
    "A file that the daemon cannot read or parse at its start", "the daemon counts the name of every live session as a name of the file",
    "No `ok` in time for a long time", "the first `ok` in time prunes them all",
    "The `null` entries are the names of the file of rule 2 (the drop is its prune), so they stay over a daemon restart", "the daemon lead chose the file of rule 2, mail me680165"]) {
    assert.ok(says(daemon, s), `C4 says: ${s}`);
  }
  for (const s of ["the rule needs no daemon memory", "The `null` entries live in the daemon's memory only"]) assert.ok(!says(C4, s), `C4: the old text is gone: ${s}`);
  // Note 4: the worker-start exception in each place that says that a listless popup never enters the map or gets no event.
  for (const s of ["Not for a popup or a replaced tab whose scope has no list, from the first applied `set_scopes` after the worker's start on",
    "Before that first applied `set_scopes` such a tab enters the map with its scope and gets its `bridge.tabScope`",
    "From the first applied `set_scopes` after the worker's start on, a popup or a replaced tab whose scope has no list never enters the map",
    "Before that first applied `set_scopes` it enters the map with its scope, and that `set_scopes` sweeps it as any tab of its scope"]) {
    assert.ok(says(C10, s), `C10 says: ${s}`);
  }
  const never = [...sentences(C5), ...sentences(C10)].filter((x) => /never enters the map|Not for a popup or a replaced tab whose scope has no list/.test(x));
  assert.ok(never.length >= 4, "the four places");
  for (const x of never) assert.ok(x.includes("the first applied `set_scopes` after the worker's start"), `the worker-start exception: ${x}`);
  // Note 5: the queue list names the close of a new tab whose scope lost its list during the op.
  const queue = flat(C10.slice(C10.indexOf("Every path by which the receiver closes a tab runs in one queue"), C10.indexOf("One **item** runs at a time")));
  assert.ok(queue.includes("a new tab of `tabs.create` or `windows.create` whose scope lost its list during the op"), "C10: the queue list");
  // Note 6: the order of the two tab errors.
  assert.ok(says(C10, "4. The tab: first `not an agent tab`, then `not attached` (below). So a `debugger.sendCommand` of a tab of the orphan set that is not a bridge tab gets `not an agent tab` (vector b42)"), "C10: the order of the tab errors");
  // Notes 7 and 8: the ops of an orphan-set tab. The refused ops (b41 to b44) and the allowed ops (the request vectors
  // of tab 13) are the text's two lists, of one tab, and together every op that takes a tab.
  const refused = bridge.badRequests.filter((v) => v.perScope && v.error === "not an agent tab");
  const allowed = bridge.requests.filter((v) => v.perScope);
  const tabOf = (v) => (isObj(v.req.args[0]) ? v.req.args[0].tabId : v.req.args[0]);
  assert.deepEqual([...new Set([...refused, ...allowed].map(tabOf))], [13], "one tab of the orphan set");
  const spans = (t) => [...t.matchAll(/`([^`]+)`/g)].map((m) => m[1]).sort();
  const bullet = flat(C10.slice(C10.indexOf("- `not an agent tab`, in the per-scope build")));
  const refusedText = /: ((?:`[^`]+`,? (?:and )?)+)of a tab of the orphan set/.exec(bullet);
  const allowedText = /stay allowed for such a tab: ((?:`[^`]+`,? (?:and )?)+)\(/.exec(bullet);
  assert.ok(refusedText && allowedText, "C10 names both lists");
  assert.deepEqual(refused.map((v) => v.req.op).sort(), spans(refusedText[1]), "the refused vectors are the text's list");
  assert.deepEqual(allowed.map((v) => v.req.op).sort(), spans(allowedText[1]), "the allowed vectors are the text's list");
  assert.deepEqual(allowed.map((v) => v.req.op).sort(), ["bridge.release", "debugger.detach", "tabs.get"]);
  const tabOps = bridge.ops.filter((o) => o.args[0] === "tabId" || o.kinds[0] === "target").map((o) => o.op).sort();
  assert.deepEqual([...refused, ...allowed].map((v) => v.req.op).sort(), tabOps, "each op that takes a tab is refused or allowed, once");
  assert.ok(allowed.some((v) => v.req.op === "debugger.detach" && v.bridgeTab === true && v.chrome[0] === "debugger.detach"), "the relay ends the attachment of a bridge tab of the orphan set");
  assert.ok(allowed.some((v) => v.req.op === "tabs.get" && /^https:/.test(v.res.data.url)), "tabs.get reads the old page's URL");
  for (const s of ["The receiver's own close of such a tab is no bridge op, so the check does not stop it",
    "No connection sees a tab of the orphan set, so this check is a second layer too: an old model entry of the relay, or a client of the same name after a gap of rule 2, still gets no control of it",
    "These are the ops by which a client acts on a tab: it attaches to the tab, sends it a command, selects it or closes it",
    "A tab of the orphan set belongs to no live session, so no client acts on it, and only the receiver closes it (each later sweep item, C5)",
    "The limit of the refused `tabs.remove` (review-17f note 8): a late `end_scope` does not close a tab of the orphan set",
    "it gets `not an agent tab`, and the tab stays open until a later sweep item closes it, at the next applied `set_scopes` (C5), or until someone accepts its dialog",
    "`tabs.get` of such a tab stays allowed, although it reads the URL and the title of the old session's page (review-17f note 7)",
    "`tabs.query`, `debugger.getTargets` and the `tabs.onUpdated` events give the relay the URL and the title of every tab, also of a tab of the orphan set and of a marked tab, and the relay keeps them from the clients"]) {
    assert.ok(says(C10, s), `C10 says: ${s}`);
  }
  assert.ok(!says(C10, "These are the ops that give a client control of a tab"), "C10: the old reason is gone");
  assert.ok(says(scopesV.sweepNote, "whatever their URL and whatever their old scope's list"), "the sweepNote: the orphan set closes whatever its old scope's list");
  // Note 9: the check again right before the send (with review-18 note 4's wording: the call that acts on the tab, and no
  // await between the check and that call).
  for (const s of ["In the per-scope build the orphan-set check runs again right before the `chrome.*` call that acts on the tab, with no `await` between the check and the call",
    "it checks the orphan set again right before the `chrome.*` call that acts on the tab (the call that attaches to it, sends it a command, selects it or closes it; review-18 note 4)",
    "and whose tab joined the orphan set while it waited gets `not an agent tab`, and its call never goes to Chrome",
    "There is no `await` between that check and the call, so the tab cannot join the set between them",
    "The check reads the receiver's memory only, so the requests keep their order",
    "a `debugger.attach` in the tab's chain of attaches, a `tabs.remove` or a `Page.close` in the removal queue, a `debugger.sendCommand` at the gate of a `Page.close`",
    "and each later request of the tab gets the check", "An op of the removal queue gets the check when its item starts"]) {
    assert.ok(says(C10, s), `C10 says: ${s}`);
  }
  // Note 10: the wording of the kept entries and of a pending close with no command.
  assert.ok(!says(C10, "has such an entry takes its scope"), "C10: 'such an entry' is gone");
  assert.ok(says(C10, "A popup whose `sourceTabId` has a kept entry of the map takes that entry's scope (or its mark)"), "C10: the kept entry of the map");
  assert.ok(says(C10, "a close whose attach or `chrome.debugger.getTargets()` failed, or found no target, sent no command"), "C10: a close that sent no command");
});

// The part of a contract from a bold heading to the next bold heading.
function part(text, heading) {
  const start = text.indexOf(`**${heading}`);
  assert.ok(start >= 0, `the part ${heading}`);
  const next = text.indexOf("\n**", start + 1);
  return text.slice(start, next < 0 ? undefined : next);
}

test("the peer check replaces the key (board ab-v16.50): no key text is left, and the intro, C4 and C10 name the peer check", () => {
  for (const s of ["--keys", "X-Agentwatch-Key", "AGENTWATCH_BROWSER_CRED", '"keys"', "keys on", "Without keys", "without keys", "with keys", "the scope's key", "the key's 403", "the hash check",
    "timingSafeEqual", "?key=", "(ab-v16.35 and ab-v16.36)", "keysWithout", "~/.config/agentwatch/tokens/"]) {
    assert.ok(!says(protocol, s), `docs/protocol.md: no ${s}`);
  }
  for (const v of [scopesV, bridge]) assert.ok(!/"keys?"|keysOn|x-agentwatch-key|\?key=/i.test(JSON.stringify(v)), "no key in the vectors");
  // The intro (design 9.1).
  for (const s of ["for example the session's 403 text, or a count in `refused`", "the relay in part 2 (ab-v16.35, and ab-v16.51 for the peer check, which replaces ab-v16.36)",
    "The operator answered the design's choice 1 in ab-dm6 with no key system: the peer check (below) takes the place of the per-scope key",
    "The peer check (board task ab-v16.50; the design: agent-browser `docs/superpowers/specs/2026-11-05-peer-admission-design.md`, board ab-v16.47, sections 9 and 12)",
    "the relay reads the connecting process from the kernel and walks from it to the session's root, its tmux pane's process", "The daemon's `allowlist` line carries each session's roots (C10)",
    "The receiver does not change (C4)", "Until the relay starts with `--peer-check`, the scope stays advisory"]) {
    assert.ok(says(protocol.slice(0, protocol.indexOf("\n### C1. ")), s), `the intro says: ${s}`);
  }
  // C4: no new field; the endpoint in the environment; the end of a session drops its roots (ab-6gs).
  for (const s of ["(only when the operator allowed it: age-4ks, C11, the scope's session)",
    "With the peer check, the `allowlist` line that drops the scope (with 5 b: that names it `null`) also drops its roots, so no process of the ended session connects again, with any scope",
    "`set_scopes` carries no roots: the receiver never sees a pid"]) {
    assert.ok(says(C4, s), `C4 says: ${s}`);
  }
  assert.ok(!says(C4, '"roots"'), "C4: no roots field in set_scopes");
  // C10: the start flag and the line.
  for (const s of ["with `--peer-check` when the peer check is on (C11, the scope's session)",
    "A root change needs no `set_scopes`: the daemon writes a line with the new roots and the last confirmed object at once, after the pane's scope wait and only after the first `ok` on the current connection"]) {
    assert.ok(says(C10, s), `C10 says: ${s}`);
  }
});

test("review-18's notes (board ab-v16.50): the file of ended scopes, the freed names, note 9's wording, and literal checks", () => {
  const daemon = C4.slice(C4.indexOf("**The tabs of a session that ended (board ab-v16.41).**"));
  // Note 1: a write or a prune write that fails while the daemon runs.
  for (const s of ["A write that fails while the daemon runs (a full disk, a folder that it cannot write; review-18 note 1): the daemon keeps the name in memory as a name of the file, shows the error on the Browser page, and writes the file again at its next change",
    "No launch takes the name until its prune: a stop then loses only a name that no live session has, and rule 1 leaves it out",
    "A prune whose write fails is the same: the name stays a name of the file, in memory and in the file, the daemon shows the error, and no launch takes the name until a write without it succeeds"]) {
    assert.ok(says(daemon, s), `C4 says: ${s}`);
  }
  // Note 2: the unreadable file.
  assert.ok(says(daemon, "the daemon counts the name of every live session as a name of the file, shows the error on the Browser page, and writes the file again with those names before its first `set_scopes` (review-18 note 2). The tabs of every live session then close once (fail closed)"), "C4: the unreadable file");
  // Note 3: a freed name.
  assert.ok(says(daemon, "A freed name (review-18 note 3): when a prune frees the name of a live session (a new X that launched while X was in the file), or when the gate's first `ok` in time lets in the scope of a launch or a name of the file that a live session has, the daemon sends its next `set_scopes` at once, with that scope"), "C4: a freed name");
  // Note 4 is in review-17f's test (note 9). The old wording is gone.
  for (const s of ["right before the op's `chrome.*` call", "The check reads the receiver's memory with no `await`"]) assert.ok(!says(C10, s), `C10: the old wording is gone: ${s}`);
  // Note 5: the late answer sends the current object.
  assert.ok(says(C4, "The answer can come later than the 10 s (C10, the bound of a `set_scopes` answer); the daemon then sends its current object again, as above"), "C4: the late answer");
  assert.ok(!says(C4, "the daemon then sends the object again"), "C4: the old late-answer text is gone");
  // Note 6: the mutations that no test read (review-18 R03, R09 to R16, R18, R19, R22, R34 to R36): literal checks.
  for (const s of ["The new daemon finds X live, but X is in the file, so its first `set_scopes` leaves X out (rule 1)", "Without the file it would name X at once, and the new session X would get the old session's tabs",
    "A stop before the write then leaves no live session of the name, and rule 1 leaves it out", "and the new daemon keeps it out of one more `set_scopes`",
    "No `set_scopes` has named it since the write, so the new session of the name has no tab that could close", "after a browser restart `chrome.storage.session` is empty",
    "the file holds each name once, so it grows only with the names that end in that time", "So a session that ended while the daemon was down, which is in no file, also stays out of one `set_scopes` with an `ok` in time",
    "no agentwatch session launches while the daemon is down", "a missing file holds no name",
    "A scope that ended while the daemon was down is in no file: with 5 b it falls back to the `default` list after the restart, and the sweep does not close its tabs (a limit; with 5 a it does not exist)"]) {
    assert.ok(says(daemon, s), `C4 says: ${s}`);
  }
  for (const s of ["A marked tab is never a bridge tab (a bridge tab that gets the mark is detached: each tab's scope, below), so its check of `debugger.sendCommand` is one more layer",
    "A call that went to Chrome before its tab joined the set runs to its end (what stops a handler, below)",
    "An op of the removal queue gets the check when its item starts: a tab joins the set only at the end of a sweep item (or as a new tab), and one item runs at a time"]) {
    assert.ok(says(C10, s), `C10 says: ${s}`);
  }
  // R03 and R22: no sentence says it in other words without its exception.
  for (const x of sentences(protocol).filter((t) => /(names|lists) every live session/.test(t))) assert.ok(/names every live session( in its first `set_scopes` on each connection)?, except a scope that rule 2 (of C4 )?keeps out/.test(x), `the exception: ${x}`);
  for (const x of [...sentences(C5), ...sentences(C10)].filter((t) => /never enters the map|is never in the map|never gets into the map/.test(t))) assert.ok(x.includes("the first applied `set_scopes` after the worker's start"), `the worker-start exception: ${x}`);
  // R32: the tabs.get vector of tab 13 reads tab 13.
  for (const v of bridge.requests.filter((r) => r.perScope && r.req.op === "tabs.get")) assert.equal(v.res.data.id, v.req.args[0], "tabs.get answers the tab that it reads");
});

test("the bridge vector names all three sides", () => {
  for (const stage of ["stage 2", "stage 3", "stage 4"]) assert.ok(bridge.contract.includes(stage), stage);
});

// ---- C10 and C11: the agent pointer (board ab-v16.70) ----

// The daemon's own ops (C10): a reference of the daemon's checks, in the order of C10's table. The pointer vectors
// must get its answers; the daemon (agentwatch task age-0kh.28) and the relay (board ab-v16.71) test against the
// same vectors.
const PK = bridge.pointerConstants;
const DAEMON_OPS = new Set(bridge.daemonOps.map((o) => o.op));
const POINTER_CHECKS = ["unknown op", "bad args", "no display", "wrong display", "out of bounds", "busy", "not now", "too many moves", "pointer moved", "too late"];
const isInt = (x) => typeof x === "number" && Number.isInteger(x);
const isPoint = (q, keys) => isObj(q) && Object.keys(q).length === keys.length && keys.every((k) => Object.hasOwn(q, k) && isInt(q[k]));
const dist2 = (a, b) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2; // a distance is Euclidean, in integers
const inside = (q, w, h) => q.x >= 0 && q.x < w && q.y >= 0 && q.y < h;
const MOVE_KEYS = ["at", "from", "path", "width", "height", "notAfter", "views"];
// The arg of daemon.movePointer: exactly its keys, integers, the path's limits, at inside the request's own size, notAfter.
function moveFits(m, now) {
  if (!isObj(m) || Object.keys(m).length !== MOVE_KEYS.length || !MOVE_KEYS.every((k) => Object.hasOwn(m, k))) return false;
  if (!isInt(m.width) || m.width < 1 || !isInt(m.height) || m.height < 1 || !isInt(m.views) || m.views < 0) return false;
  if (!isPoint(m.at, ["x", "y"]) || !inside(m.at, m.width, m.height) || !isPoint(m.from, ["x", "y"])) return false;
  const path = m.path;
  if (!Array.isArray(path) || path.length < 1 || path.length > PK.POINTER_PATH_MAX_POINTS) return false;
  if (!path.every((q) => isPoint(q, ["x", "y", "dt"]) && q.dt >= PK.POINTER_DT_MIN_MS && q.dt <= PK.POINTER_DT_MAX_MS)) return false;
  if (path.reduce((s, q) => s + q.dt, 0) > PK.POINTER_PATH_MAX_MS) return false;
  if (!path.every((q, i) => dist2(i === 0 ? m.from : path[i - 1], q) <= PK.POINTER_STEP_MAX_PX ** 2)) return false;
  return isInt(m.notAfter) && m.notAfter >= 0 && m.notAfter - now <= PK.POINTER_AHEAD_MAX_MS;
}
// How a play that started ends (the world's play): an end position, or a failure or a kill and its answer (null: none).
const PLAY_ENDS = { fails: "no display", timeout: "no display", operatorInput: "not now", unitStop: "no display", linkChange: "disconnected", relayEnd: null, daemonStop: null };
const scriptOf = (path) => [...path.flatMap((q) => [`sleep ${q.dt / 1000}`, `mousemove ${q.x} ${q.y}`]), "getmouselocation"];
// The daemon's answer to a request in a world: { res, read, script }. skip: checks to leave out (for the order checks).
function daemonAnswer(req, w, skip = new Set()) {
  const fails = (name, cond) => !skip.has(name) && cond;
  const res = (body) => (body === null ? null : { t: "res", ch: "bridge", id: req.id, ...body });
  const no = (error, extra = {}) => ({ res: res({ ok: false, error, ...(extra.data ? { data: extra.data } : {}) }), read: extra.read ?? false, script: null });
  if (!DAEMON_OPS.has(req.op)) return no("unknown op");
  if (req.op === "daemon.blocked") return blockedArgsFit(req.args)
    ? { res: res({ ok: true, data: {} }), read: false, script: null } : no("bad args");
  const move = req.op === "daemon.movePointer";
  const args = req.args ?? [];
  const m = Array.isArray(args) ? args[0] : undefined;
  if (fails("bad args", !Array.isArray(args) || (move ? !(args.length === 1 && moveFits(m, w.now)) : args.length !== 0))) return no("bad args");
  if (fails("no display", w.xvfb === null || !w.xdotool)) return no("no display");
  if (move && fails("wrong display", m.width !== w.xvfb.width || m.height !== w.xvfb.height)) return no("wrong display");
  if (move && fails("out of bounds", ![m.from, ...m.path].every((q) => inside(q, m.width, m.height)))) return no("out of bounds");
  if (fails("busy", w.xCall)) return no("busy");
  const lv = w.liveView;
  if (move && fails("not now", lv !== null && (m.views !== lv.views || (lv.lastInputMs !== null && lv.lastInputMs < PK.POINTER_VIEW_QUIET_MS)))) return no("not now");
  if (fails("too many moves", move ? w.started.paths >= PK.POINTER_PATHS_PER_S : w.started.reads >= PK.POINTER_READS_PER_S)) return no("too many moves");
  const views = lv?.views ?? 0;
  if (w.pointer === null) return no("no display", { read: true }); // the read failed or did not end in POINTER_READ_MS
  if (!move) return { res: res({ ok: true, data: { x: w.pointer.x, y: w.pointer.y, width: w.xvfb.width, height: w.xvfb.height, views } }), read: true, script: null };
  if (fails("pointer moved", dist2(w.pointer, m.at) > PK.POINTER_NEAR_PX ** 2)) return no("pointer moved", { read: true, data: { x: w.pointer.x, y: w.pointer.y, views } });
  if (fails("too late", w.playAt > m.notAfter)) return no("too late", { read: true });
  const script = scriptOf(m.path);
  if (isObj(w.play)) return { res: res({ ok: true, data: { x: w.play.end.x, y: w.play.end.y, views } }), read: true, script };
  assert.ok(Object.hasOwn(PLAY_ENDS, w.play), `a known end of a play: ${w.play}`);
  return { res: PLAY_ENDS[w.play] === null ? null : res({ ok: false, error: PLAY_ENDS[w.play] }), read: true, script };
}
// A script's lines: a sleep line compares as a number of seconds, every other line as text.
const sameScript = (a, b) => (a === null || b === null ? a === b : a.length === b.length && a.every((l, i) => {
  const s = /^sleep (\d+(?:\.\d+)?)$/.exec(l), t = /^sleep (\d+(?:\.\d+)?)$/.exec(b[i]);
  return s && t ? Number(s[1]) === Number(t[1]) : l === b[i];
}));
const worldOfVector = (v) => ({ ...bridge.pointerWorld, ...(v.world ?? {}) });
const errorOf = (v) => (v.res === null ? "no answer" : v.res.ok ? "ok" : v.res.error);

test("C10 states the daemon's own ops (board ab-v16.70): the prefix, its place, the X calls, both ops, the play, the counts, the kills, the waits, the key and the data rule", () => {
  for (const [name, value] of Object.entries(PK)) assert.ok(C10.includes(`\`${name} = ${value}\``), `C10 has \`${name} = ${value}\``);
  for (const s of [
    // The prefix and its place (the daemon lead's answer 1).
    "The prefix `daemon.` is reserved: an op that starts with it is an op that the daemon answers itself. The daemon never forwards a `daemon.` op to the receiver, and it answers an unknown one `unknown op` itself.",
    "Its place in the daemon's handling of a relay line: after the parse and the duplicate-id check (the requests, above), before the link checks, and outside the daemon's queue and `MAX_BYTES_IN_FLIGHT`.",
    "So the daemon answers a `daemon.` op also while the link is down, and no bridge request waits behind it. The daemon does not use its `wait`.",
    "It also drops a line whose `id` still waits for its answer (the duplicate-id check), also the `id` of a `daemon.` op that runs.",
    "Then it answers a `daemon.` op itself, before its link checks (`not connected`, `disconnected`)",
    // The X calls (the daemon lead's answer 2 and the build notes of mail mbf51aeb).
    "The X calls run in a task of their own, one at a time, off the read lock of the relay's lines",
    "Each call runs `xdotool` by its absolute path, with no shell and no `--sync`, in an environment of only `DISPLAY=:<N>` and `XAUTHORITY=<the unit's X auth file>`.",
    "Its commands come from the checked integers only: absolute pointer moves and reads of the pointer, never a button, a key or a read of pixels.",
    "The daemon reads a failure from the exit code, not from standard error; a `getmouselocation` whose `x` and `y` it cannot parse is a failure too.",
    "the daemon records it in `unit.json` when it starts the Xvfb, and reads it from X once for an adopted unit; never from the current config",
    "Only the relay's link reaches the ops: no gateway route, CLI verb, socket or receiver message. No client method of C11 directly calls a `daemon.` op.",
    // The two ops and their fields.
    "`daemon.pointerAt`, args `[]`: one `xdotool getmouselocation`, with a timeout of `POINTER_READ_MS = 1000`.",
    "`views`, the count of the operator's live-view inputs (0 while there is no live view). The relay sends it as a probe at each link up",
    "`daemon.movePointer`, args `[move]`. `move` is an object with exactly these keys:",
    "`{x, y}` in `0..width-1` and `0..height-1` of the request's `width` and `height`. A relay that does not know the place sends `daemon.pointerAt` first.",
    "The daemon does not play it: the first step is measured from it.",
    "(120 is the parse bound)",
    "so a path holds at most 93 points (93 x 16 = 1488 ms). Each step (from `from` to the first point, then from point to point) is at most `POINTER_STEP_MAX_PX = 50` px",
    "`notAfter`: whole ms on `CLOCK_MONOTONIC`, which every process of the box shares, so a step of the wall clock does not change it.",
    "The relay reads it as `process.hrtime.bigint() / 1000000n` (Linux), never with `performance.now()`",
    "and sends its clock plus `POINTER_START_MS = 300`. The daemon reads its clock as `time.monotonic_ns() // 1000000` (injected for its tests). The daemon starts no path after `notAfter`.",
    "Each number of `move` is an integer: a JSON number with no fraction part (`true` and `false` are no numbers). A distance is Euclidean: two points are at most `d` px apart when `dx*dx + dy*dy <= d*d`, in integers.",
    // The order and the play.
    "For `daemon.pointerAt` and `daemon.movePointer` only, the checks run in this order. In the table, `both` means these two pointer ops. The first check that fails gives the answer, and the daemon makes no later X call.",
    "`no display` for a failed or killed X call comes at that call: the read (of either op) or the play.",
    "the daemon plays nothing and answers `pointer moved` with `data` `{\"x\":<int>,\"y\":<int>,\"views\":<int>}`, the read position and the current `views`. The daemon keeps no state of the place.",
    "Else it checks `notAfter` against its clock after the read, so a slow read ends in `too late`, never in a late play.",
    "Then it runs one script on `xdotool -` (standard input, one command a line; an argv only if the live check finds that standard input fails): `sleep <dt/1000>` (seconds) and `mousemove <x> <y>` for each point, then `getmouselocation`.",
    "Its timeout is the path's total time plus `POINTER_KILL_MS = 1000`; at the timeout the daemon kills the call and answers `no display`.",
    "The `ok` answer comes after the last point: `{\"x\":<int>,\"y\":<int>,\"views\":<int>}`, the position that the script's `getmouselocation` read.",
    "The counts of `too many moves`: a play counts when it starts, and a read of `daemon.pointerAt` when its X call starts. The read before a play does not count, and the two counts are apart: a play counts only against the plays, and a read only against the reads. A refusal does not count.",
    // The kills (the daemon lead's answer 7) and the live view (answers 4 and 5).
    "The daemon kills a playing path at a relay end (the relay's epoch changes: no answer), at a unit stop (`no display`; the kill comes before the unit's stop steps), at a link change (`disconnected`), at its own stop (no answer: the relay's standard input ends), and at the operator's live-view input (`not now`). After a kill or any failed X call the pointer's place is unknown.",
    "The live view, when it exists (it is not built yet; its rows stay): `not now` for an old `views` and for `POINTER_VIEW_QUIET_MS = 10000` after the operator's last live-view input",
    // The waits and the key (the daemon lead's answer 6).
    "`daemon.movePointer` has, per request, `POINTER_START_MS` plus the path's total time plus `POINTER_KILL_MS` plus `POINTER_SLACK_MS = 200` (1565 ms for the example above).",
    "The relay sends that `wait`, and waits at most that long with its own timer: then it goes on with no answer, takes the place as unknown, and drops a late answer. No path can still play then",
    "`daemon.movePointer` and `daemon.pointerAt` have the key `pointer` of their own, so the shared key's queue never holds them back.",
    "A `daemon.` op is outside this limit and the daemon's queue: it never goes to the receiver.",
    "The relay sends each op's default wait. The pointer `daemon.` ops are the exception: the relay sends `POINTER_READ_WAIT_MS` for `daemon.pointerAt` and a wait per request for `daemon.movePointer`, and the daemon uses neither",
    // review-29 notes N2, N5 and the words of the daemon lead's (c).
    "`views`: the `views` that the relay last read, an integer of 0 or more (`not now`, below).",
    "`width`, `height`: the screen size that the relay used (the pages' `screen.width` and `screen.height`), 1 or more.",
    "A `daemon.` op gets the daemon's own answer (the daemon's own ops, below), or none when the relay ends or the daemon stops.",
    "For a `daemon.` op the relay's own timer ends the wait",
    // The data rule (the daemon lead's answer 9) and the logs.
    "An error `res` of a `daemon.` op may also carry `\"data\"` (an object): `{\"t\":\"res\",\"ch\":\"bridge\",\"id\":\"<id>\",\"ok\":false,\"error\":\"<text>\",\"data\":{...}}`. A reader ignores `data` on an error that it does not know. The daemon sends `data` only with `pointer moved`",
    "No side logs a point of a `daemon.` op",
    "The daemon logs the op, the text and a count: one line for each text a minute, never a point. The relay logs each text at most once in 5 minutes.",
    "The vectors: `daemonOps`, `pointerConstants`, `pointerWorld` and `pointerVectors` in `test/vectors/bridge.json`, and the bad requests b49 and b50",
  ]) assert.ok(says(C10, s), `C10 says: ${s}`);
  // The numbers that the text derives from the constants.
  assert.equal(Math.floor(PK.POINTER_PATH_MAX_MS / PK.POINTER_DT_MIN_MS), 93, "at most 93 points");
  assert.ok(PK.POINTER_PATH_MAX_POINTS >= 93, "the parse bound is above the most points");
  assert.equal(PK.POINTER_READ_WAIT_MS, PK.POINTER_READ_MS + PK.POINTER_SLACK_MS, "the read's wait is its timeout and the slack");
  // The example of the text is the sample of the first move vector, with its wait.
  const example = /`daemon\.movePointer`, args `\[move\]`\. `move` is an object with exactly these keys:\s*```json\s*(\{.*\})\s*```/s.exec(C10);
  assert.ok(example, "C10 shows an example of move");
  const sample = bridge.pointerVectors.find((v) => v.req.op === "daemon.movePointer" && errorOf(v) === "ok");
  assert.deepEqual(JSON.parse(example[1]), sample.req.args[0], "the example is the first move vector's arg");
  assert.equal(sample.req.wait, 1565, "the example's wait");
  // The intro names the build, the design and who builds each side.
  assert.ok(says(protocol, "The agent pointer (board task ab-v16.70; the design: agent-browser `docs/superpowers/specs/2026-11-06-agent-pointer-move-design.md`, board ab-v16.37, first merged at agent-browser `6bb6838`; its build decisions are in agent-browser PR #68, board ab-v16.71) is in C10 and C11."), "the intro");
  assert.ok(says(protocol, "agentwatch builds the daemon side in its task age-0kh.28 (the daemon lead), and the relay its side in board ab-v16.71"), "the intro: the sides");
  assert.ok(says(protocol, "Until the daemon side ships, a `daemon.` op goes to the receiver as any op, the receiver answers `unknown op`, and the relay turns its paths off"), "the intro: an older daemon");
});

test("the checks of the daemon's own ops: C10's table has them in the reference's order, and its op and pointer cells agree with the vectors", () => {
  const rows = table(C10, "| Text | Op | When | The pointer |");
  assert.deepEqual([...rows.keys()], POINTER_CHECKS, "the rows are the checks, in their order");
  // Each "When" cell, word for word (review-29 note N1): the reference above follows these cells.
  const WHEN = {
    "unknown op": "an unknown daemon. op (the pointer ops and daemon.blocked are known); also the answer of a daemon from before this build, whose receiver answers it",
    "bad args": "the args are not exactly the fields above (for `daemon.pointerAt`: not `[]`); a limit of the path is broken; `at` is outside `0..width-1` and `0..height-1` of the request's `width` and `height`; or `notAfter` is negative, not an integer, or more than `POINTER_AHEAD_MAX_MS = 2000` ahead of the daemon's clock",
    "no display": "no unit Xvfb (also on the Mac) or no `xdotool`; or an X call failed or was killed",
    "wrong display": "`width` and `height` are not the running Xvfb's size",
    "out of bounds": "`from` or a point is outside `0..width-1` and `0..height-1`",
    "busy": "another X call of the daemon runs (also a playing path)",
    "not now": "the live view exists, and `views` is not its current count or the operator's last live-view input is less than `POINTER_VIEW_QUIET_MS` old; or that input killed the playing path",
    "too many moves": "`POINTER_PATHS_PER_S = 5` plays (move) or `POINTER_READS_PER_S = 10` reads (read) started in the last second",
    "pointer moved": "the read before the play is more than `POINTER_NEAR_PX` px from `at` (with `data`)",
    "too late": "the daemon's clock is past `notAfter` when the play would start, after the read",
  };
  for (const [text, cells] of rows) assert.equal(cells[1], WHEN[text], `${text}: the When cell`);
  const vs = bridge.pointerVectors.map((v) => ({ v, err: errorOf(v) }));
  for (const [text, [op, , pointer]] of rows) {
    assert.ok(["both", "move"].includes(op), `${text}: both or move`);
    if (text === "unknown op") continue; // an unknown daemon. op (below)
    assert.ok(vs.some(({ v, err }) => err === text && v.req.op === "daemon.movePointer"), `${text}: a vector of daemon.movePointer`);
    assert.equal(vs.some(({ v, err }) => err === text && v.req.op === "daemon.pointerAt"), op === "both", `${text}: a vector of daemon.pointerAt only when the row says both`);
    const of = vs.filter(({ err }) => err === text);
    if (pointer === "not moved" || pointer === "not moved by the op") assert.ok(of.every(({ v }) => v.script === null), `${text}: nothing plays`);
    if (pointer === "not moved, or place unknown after a kill") {
      assert.ok(of.some(({ v }) => v.script === null) && of.some(({ v }) => v.script !== null), `${text}: both cases`);
      assert.ok(of.every(({ v }) => v.script === null || worldOfVector(v).play === "operatorInput"), `${text}: only the operator's input kills`);
    }
    if (pointer === "place unknown") assert.ok(of.some(({ v }) => v.script !== null) && of.some(({ v }) => v.read && v.script === null) && of.some(({ v }) => !v.read), `${text}: before an X call, at the read, and at the play`);
  }
  // The unknown daemon. op: also with args that no op takes.
  assert.ok(vs.some(({ v, err }) => err === "unknown op" && v.req.op.startsWith("daemon.") && !DAEMON_OPS.has(v.req.op) && Array.isArray(v.req.args) && v.req.args.length > 1), "unknown op before bad args");
  // A daemon. op at the receiver: the receiver answers unknown op (bridge.test.mjs runs b49 and b50 against it).
  const atReceiver = bridge.badRequests.filter((v) => v.req.op.startsWith("daemon."));
  assert.deepEqual(atReceiver.map((v) => v.req.op).sort(), [...DAEMON_OPS].sort(), "each daemon. op at the receiver");
  for (const v of atReceiver) assert.equal(v.error, "unknown op", v.req.id);
  // The error texts that are not checks: the kills of a play.
  for (const v of bridge.pointerVectors) {
    const err = errorOf(v);
    if (!["ok", "no answer", ...POINTER_CHECKS].includes(err)) assert.ok(err === "disconnected" && C10.includes("`disconnected`"), `${v.req.id}: a text of C10`);
  }
});

test("each pointer vector gets the answer of C10's checks, in their order (board ab-v16.70)", () => {
  const ids = new Set();
  assert.deepEqual(Object.keys(bridge.pointerWorld).sort(), ["liveView", "now", "play", "playAt", "pointer", "started", "xCall", "xdotool", "xvfb"], "the world's keys");
  for (const v of bridge.pointerVectors) {
    const { req } = v;
    assert.ok(!ids.has(req.id), `${req.id}: a unique id`);
    ids.add(req.id);
    assert.ok(typeof v.note === "string" && v.note.length > 0, `${req.id}: a note`);
    for (const k of Object.keys(v.world ?? {})) assert.ok(Object.hasOwn(bridge.pointerWorld, k), `${req.id}: the world key ${k}`);
    assert.equal(req.t, "req", req.id);
    assert.ok(req.op.startsWith("daemon."), `${req.id}: a daemon. op`);
    assert.ok(int(req.wait) && req.wait >= 1 && req.wait <= K.WAIT_MAX_MS, `${req.id}: the relay always sends a wait`);
    const w = worldOfVector(v);
    const want = daemonAnswer(req, w);
    assert.deepEqual(v.res, want.res, `${req.id}: ${v.note}`);
    assert.equal(v.read, want.read, `${req.id}: read`);
    assert.ok(sameScript(v.script, want.script), `${req.id}: script`);
    for (const l of v.script ?? []) assert.ok(/^(sleep \d+\.\d{3}|mousemove \d+ \d+|getmouselocation)$/.test(l), `${req.id}: a script line ${l}`);
    // The wait that the relay sends (C10, the waits and the key), also in a request that the daemon refuses: the sum of
    // the integer dt of its path (0 with no path).
    if (req.op === "daemon.pointerAt") assert.equal(req.wait, PK.POINTER_READ_WAIT_MS, `${req.id}: the read's wait`);
    else {
      const path = Array.isArray(req.args) && isObj(req.args[0]) && Array.isArray(req.args[0].path) ? req.args[0].path : [];
      const total = path.reduce((s, q) => s + (isObj(q) && isInt(q.dt) ? q.dt : 0), 0);
      assert.equal(req.wait, PK.POINTER_START_MS + total + PK.POINTER_KILL_MS + PK.POINTER_SLACK_MS, `${req.id}: the move's wait`);
    }
    // The answers' shapes: data only on ok and with pointer moved.
    if (v.res !== null) {
      const keys = Object.keys(v.res).sort();
      if (v.res.ok) {
        assert.deepEqual(keys, ["ch", "data", "id", "ok", "t"], req.id);
        const result = bridge.daemonOps.find((o) => o.op === req.op).result;
        assert.deepEqual(Object.keys(v.res.data), [...result.matchAll(/"(\w+)":/g)].map((m) => m[1]), `${req.id}: the result of C10's row`);
      } else if (v.res.error === "pointer moved") {
        assert.deepEqual(keys, ["ch", "data", "error", "id", "ok", "t"], req.id);
        assert.deepEqual(Object.keys(v.res.data), ["x", "y", "views"], `${req.id}: the data of pointer moved`);
      } else assert.deepEqual(keys, ["ch", "error", "id", "ok", "t"], `${req.id}: no data on another error`);
    }
  }
});

test("the pointer vectors cover each check, each bound and each order of C10 (board ab-v16.70)", () => {
  const vs = bridge.pointerVectors.map((v) => ({ v, w: worldOfVector(v), m: v.req.args?.[0], err: errorOf(v), move: v.req.op === "daemon.movePointer", read: v.req.op === "daemon.pointerAt" }));
  const has = (f) => vs.some(f);
  const paths = (x) => x.move && isObj(x.m) && Array.isArray(x.m.path);
  const okMove = (f) => has((x) => x.move && x.err === "ok" && f(x.m, x.w));
  // A bad args vector of a move that breaks the rule of f, and only that rule: the repair fix makes it fit.
  const badMove = (f, fix) => has((x) => paths(x) && x.err === "bad args" && f(x.m, x.w) && (!fix || moveFits(fix(structuredClone(x.m), x.w), x.w.now)));
  const total = (m) => m.path.reduce((s, q) => s + q.dt, 0);
  const steps = (m) => m.path.map((q, i) => ({ dx: q.x - (i === 0 ? m.from : m.path[i - 1]).x, dy: q.y - (i === 0 ? m.from : m.path[i - 1]).y }));
  const at = (m) => isPoint(m.at, ["x", "y"]);
  // The points and the times: each limit holds, and one past it is bad args.
  const D = PK.POINTER_DT_MIN_MS;
  assert.ok(okMove((m) => m.path.length === 93 && m.path.every((q) => q.dt === D)), "93 points of 16 ms");
  assert.ok(badMove((m) => m.path.length === 94 && m.path.every((q) => q.dt === D), (c) => ((c.path.length = 93), c)), "94 points of 16 ms");
  assert.ok(badMove((m) => m.path.length > PK.POINTER_PATH_MAX_POINTS, (c) => ((c.path.length = 93), c)), "above the parse bound");
  assert.ok(badMove((m) => m.path.length === 0), "no point");
  assert.ok(okMove((m) => total(m) === PK.POINTER_PATH_MAX_MS), "the total time at its limit");
  assert.ok(badMove((m) => total(m) === PK.POINTER_PATH_MAX_MS + 1, (c) => ((c.path.at(-1).dt -= 1), c)), "the total time 1 ms past it");
  assert.ok(okMove((m) => m.path.some((q) => q.dt === D)) && badMove((m) => m.path.some((q) => q.dt === D - 1), (c) => (c.path.forEach((q) => { if (q.dt === D - 1) q.dt = D; }), c)), "dt at its least, and 1 ms less");
  const DX = PK.POINTER_DT_MAX_MS;
  assert.ok(okMove((m) => m.path.some((q) => q.dt === DX)) && badMove((m) => m.path.some((q) => q.dt === DX + 1), (c) => (c.path.forEach((q) => { if (q.dt === DX + 1) q.dt = DX; }), c)), "dt at its most, and 1 ms more");
  // The steps: Euclidean, from from too.
  const S = PK.POINTER_STEP_MAX_PX;
  assert.ok(okMove((m) => steps(m).some(({ dx, dy }) => dx * dx + dy * dy === S * S && dx !== 0 && dy !== 0)), "a step of exactly 50 px on both axes");
  assert.ok(badMove((m) => { const d = steps(m)[0]; return d !== undefined && d.dx * d.dx + d.dy * d.dy > S * S; }, (c) => ((c.path[0].x -= Math.sign(c.path[0].x - c.from.x)), c)), "a first step (from from) of 51 px");
  assert.ok(badMove((m) => steps(m).some(({ dx, dy }, i) => i > 0 && dx * dx + dy * dy > S * S && Math.abs(dx) <= S && Math.abs(dy) <= S),
    (c) => (c.path.forEach((q, i) => { if (i > 0) { const a = c.path[i - 1]; if (dist2(a, q) > S * S) Object.assign(q, { x: a.x + 30, y: a.y + 40 }); } }), c)), "a later step over 50 px whose axes are each 50 or less");
  // at: inside the request's width and height.
  assert.ok(okMove((m) => m.at.x === m.width - 1 && m.at.y === m.height - 1) && okMove((m) => m.at.x === 0 && m.at.y === 0), "at on the last and the first column and row");
  assert.ok(badMove((m) => at(m) && m.at.x === m.width, (c) => ((c.at.x -= 1), c)) && badMove((m) => at(m) && m.at.y === -1, (c) => ((c.at.y = 0), c)), "at just outside the request's size");
  assert.ok(badMove((m, w) => at(m) && m.at.x >= m.width && m.at.x < w.xvfb.width, (c) => ((c.at.x = c.width - 1), c)), "at inside the display but outside the request's width");
  assert.ok(has((x) => x.err === "wrong display" && x.m.at.x >= x.w.xvfb.width && x.m.at.x < x.m.width), "at inside the request's width but outside the display: wrong display");
  // from and the points: inside the display.
  assert.ok(okMove((m) => m.path.some((q) => q.x === m.width - 1) && m.path.some((q) => q.y === m.height - 1)) && okMove((m) => m.path.some((q) => q.x === 0) && m.path.some((q) => q.y === 0) && m.from.x === 0), "points on the edges");
  const oob = (f) => has((x) => x.err === "out of bounds" && f(x.m));
  assert.ok(oob((m) => m.path.some((q) => q.x === m.width)) && oob((m) => m.path.some((q) => q.y === m.height)) && oob((m) => m.from.x === -1), "a point past each edge, and from");
  // notAfter.
  const A = PK.POINTER_AHEAD_MAX_MS;
  assert.ok(okMove((m, w) => m.notAfter - w.now === A) && badMove((m, w) => m.notAfter - w.now === A + 1, (c) => ((c.notAfter -= 1), c)), "notAfter at its most ahead, and 1 ms more");
  const now = (c, w) => ((c.notAfter = w.now), c);
  assert.ok(badMove((m) => isInt(m.notAfter) && m.notAfter < 0, now) && badMove((m) => typeof m.notAfter === "number" && !Number.isInteger(m.notAfter), now) && badMove((m) => typeof m.notAfter === "string", now), "notAfter negative, a fraction, a string");
  assert.ok(has((x) => x.err === "too late" && x.m.notAfter < x.w.now), "a notAfter in the past is no bad args: too late after the read");
  assert.ok(okMove((m, w) => w.playAt === m.notAfter) && has((x) => x.err === "too late" && x.w.playAt === x.m.notAfter + 1), "the play at notAfter, and 1 ms after it");
  // The read before the play: against at, never from.
  const N = PK.POINTER_NEAR_PX;
  assert.ok(okMove((m, w) => dist2(w.pointer, m.at) === N * N), "the read exactly 2 px from at");
  assert.ok(okMove((m, w) => dist2(w.pointer, m.at) === 1 && dist2(w.pointer, m.from) > 100 * 100), "the read 1 px from at and far from from");
  assert.ok(has((x) => x.err === "pointer moved" && Math.abs(x.w.pointer.x - x.m.at.x) <= N && Math.abs(x.w.pointer.y - x.m.at.y) <= N), "pointer moved: each axis within 2 px, the distance not");
  assert.ok(has((x) => x.err === "pointer moved" && x.v.res.data.views > 0), "pointer moved with the live view's views");
  // The live view, the counts and the other states.
  const Q = PK.POINTER_VIEW_QUIET_MS;
  assert.ok(okMove((m, w) => w.liveView?.lastInputMs === Q) && has((x) => x.err === "not now" && x.m.views === x.w.liveView.views && x.w.liveView.lastInputMs === Q - 1), "the operator's last input 10 s old, and 1 ms less");
  assert.ok(has((x) => x.err === "not now" && x.m.views !== x.w.liveView.views && x.w.liveView.lastInputMs >= Q), "an old views, and nothing else");
  assert.ok(okMove((m, w) => w.liveView === null && m.views !== 0), "no live view: views not compared");
  assert.ok(okMove((m, w) => w.liveView !== null && w.liveView.lastInputMs === null), "a live view with no input yet");
  assert.ok(has((x) => x.read && x.err === "ok" && x.w.liveView !== null && x.w.liveView.lastInputMs < Q), "a read gets no not now");
  assert.ok(okMove((m, w) => w.started.paths === PK.POINTER_PATHS_PER_S - 1) && has((x) => x.move && x.err === "too many moves" && x.w.started.paths === PK.POINTER_PATHS_PER_S), "the 5th play, and the 6th");
  assert.ok(has((x) => x.read && x.err === "ok" && x.w.started.reads === PK.POINTER_READS_PER_S - 1) && has((x) => x.read && x.err === "too many moves" && x.w.started.reads === PK.POINTER_READS_PER_S), "the 10th read, and the 11th");
  for (const [f, name] of [[(w) => w.xvfb === null, "no unit Xvfb"], [(w) => !w.xdotool, "no xdotool"], [(w) => w.pointer === null, "a failed read"]]) {
    for (const op of ["move", "read"]) assert.ok(has((x) => x[op] && x.err === "no display" && f(x.w)), `no display: ${name} (${op})`);
  }
  assert.ok(has((x) => x.err === "wrong display" && x.m.width === x.w.xvfb.width && x.m.height !== x.w.xvfb.height), "wrong display: the height only");
  for (const end of Object.keys(PLAY_ENDS)) assert.ok(has((x) => x.w.play === end && x.v.script !== null), `a play that ends: ${end}`);
  // The shapes of bad args. Each bad args vector of a move with an object arg differs in one key only from the arg of
  // an ok move vector, except the ones above the most points (their only flaw is the count: the repair above).
  const args = (x) => x.v.req.args ?? []; // a request without args has []
  const oks = vs.filter((y) => y.move && y.err === "ok").map((y) => y.m);
  const differ = (m, o) => [...new Set([...MOVE_KEYS, ...Object.keys(m)])].filter((k) => JSON.stringify(m[k]) !== JSON.stringify(o[k]));
  for (const x of vs.filter((y) => y.move && y.err === "bad args" && args(y).length === 1 && isObj(y.m) && !(Array.isArray(y.m.path) && y.m.path.length > 93))) {
    const keys = oks.map((o) => differ(x.m, o)).sort((a, b) => a.length - b.length)[0];
    // The one with two: at outside a request's width that is smaller than the display (its only flaw is at).
    const atOnly = keys.join() === "at,width" && moveFits({ ...x.m, at: { x: x.m.width - 1, y: x.m.at.y } }, x.w.now);
    assert.ok(keys.length === 1 || atOnly, `${x.v.req.id}: one key differs from an ok move (${keys})`);
  }
  const bad = (f) => has((x) => x.err === "bad args" && f(x));
  assert.ok(bad((x) => x.move && args(x).length === 0 && Object.hasOwn(x.v.req, "args")) && bad((x) => x.move && args(x).length === 2) && bad((x) => x.move && args(x).length === 1 && !isObj(x.m)), "no arg, two args, an arg that is not an object");
  assert.ok(bad((x) => x.move && !Object.hasOwn(x.v.req, "args")), "a move with no args key: its args are [] (review-29 B1 item 4)");
  // The integer rule in each field (review-29 B1 item 3): a fraction, and a boolean where the range would pass it.
  const frac = (n) => typeof n === "number" && !Number.isInteger(n);
  for (const [name, f] of [["at", (m) => isObj(m.at) && (frac(m.at.x) || frac(m.at.y))], ["from", (m) => isObj(m.from) && (frac(m.from.x) || frac(m.from.y))],
    ["a point", (m) => m.path.some((q) => isObj(q) && (frac(q.x) || frac(q.y)))], ["dt", (m) => m.path.some((q) => isObj(q) && frac(q.dt))],
    ["width", (m) => frac(m.width)], ["height", (m) => frac(m.height)], ["views", (m) => frac(m.views)], ["notAfter", (m) => frac(m.notAfter)]]) {
    assert.ok(bad((x) => paths(x) && f(x.m)), `a fraction in ${name}`);
  }
  const bool = (n) => typeof n === "boolean";
  // review-29b note R1 (board ab-v16.75): from, width and height too.
  for (const [name, f] of [["at", (m) => isObj(m.at) && (bool(m.at.x) || bool(m.at.y))], ["from", (m) => isObj(m.from) && (bool(m.from.x) || bool(m.from.y))],
    ["a point", (m) => m.path.some((q) => isObj(q) && (bool(q.x) || bool(q.y)))], ["width", (m) => bool(m.width)], ["height", (m) => bool(m.height)],
    ["views", (m) => bool(m.views)], ["notAfter", (m) => bool(m.notAfter)]]) {
    assert.ok(bad((x) => paths(x) && f(x.m)), `a boolean in ${name}`);
  }
  // The rest of review-29 B1: the counts apart (1), the width alone (2), the end read (5), the read's size (6), notAfter 0 (7).
  assert.ok(okMove((m, w) => w.started.reads >= PK.POINTER_READS_PER_S) && has((x) => x.read && x.err === "ok" && x.w.started.paths >= PK.POINTER_PATHS_PER_S), "the plays and the reads count apart");
  assert.ok(has((x) => x.err === "wrong display" && x.m.width !== x.w.xvfb.width && x.m.height === x.w.xvfb.height), "wrong display: the width only");
  assert.ok(okMove((m, w) => isObj(w.play) && (w.play.end.x !== m.path.at(-1).x || w.play.end.y !== m.path.at(-1).y)), "the answer is the end read, not the last point");
  assert.ok(has((x) => x.read && x.err === "ok" && (x.w.xvfb.width !== bridge.pointerWorld.xvfb.width || x.w.xvfb.height !== bridge.pointerWorld.xvfb.height)), "a read of another display size");
  assert.ok(has((x) => x.err === "too late" && x.m.notAfter === 0 && x.v.read), "notAfter 0: no bad args, too late after the read");
  for (const k of ["at", "views"]) assert.ok(bad((x) => paths(x) && !Object.hasOwn(x.m, k)), `a missing ${k}`);
  assert.ok(bad((x) => paths(x) && Object.keys(x.m).some((k) => !MOVE_KEYS.includes(k))), "an extra key");
  assert.ok(bad((x) => paths(x) && x.m.path.some((q) => isObj(q) && Object.keys(q).length > 3)), "a point with an extra key");
  assert.ok(bad((x) => paths(x) && x.m.path.some((q) => typeof q.x === "number" && !Number.isInteger(q.x))), "a fraction in a point");
  assert.ok(bad((x) => paths(x) && typeof x.m.from.y === "number" && !Number.isInteger(x.m.from.y)), "a fraction in from");
  assert.ok(bad((x) => paths(x) && typeof x.m.views === "boolean"), "a boolean where the range would pass it");
  assert.ok(bad((x) => paths(x) && typeof x.m.width === "string") && bad((x) => paths(x) && x.m.width === 0) && bad((x) => paths(x) && x.m.views === -1), "a string width, a width of 0, views below 0");
  assert.ok(bad((x) => x.move && isObj(x.m) && Object.hasOwn(x.m, "path") && !Array.isArray(x.m.path)), "a path that is not a list");
  assert.ok(bad((x) => x.read && Array.isArray(x.v.req.args) && x.v.req.args.length > 0), "daemon.pointerAt with an arg");
  assert.ok(has((x) => x.read && x.err === "ok" && !Object.hasOwn(x.v.req, "args")), "a request without args has []");
  // The order: for each two checks in turn, a vector that breaks both gets the first; without the first, the second.
  for (const [op, checks] of [["daemon.movePointer", POINTER_CHECKS.slice(1)], ["daemon.pointerAt", ["bad args", "no display", "busy", "too many moves"]]]) {
    for (let i = 0; i + 1 < checks.length; i++) {
      const [first, second] = [checks[i], checks[i + 1]];
      const without = (v) => { try { return errorOf({ res: daemonAnswer(v.req, worldOfVector(v), new Set([first])).res }); } catch { return null; } }; // a broken arg can stop the reference
      assert.ok(bridge.pointerVectors.some((v) => v.req.op === op && errorOf(v) === first && without(v) === second), `${op}: ${first} before ${second}`);
    }
  }
});

// Board ab-v16.71's measure of `xdotool sleep` (the design's section 7.1 at agent-browser 4400370) in C10, by board ab-v16.77.
test("C10 states board ab-v16.71's measure of xdotool sleep (board ab-v16.77)", () => {
  assert.ok(says(C10, "Board ab-v16.71's live check measured how well `xdotool sleep` keeps `dt` (the Linux server, Chromium 156 in the live test's own Xvfb, six runs; the agent pointer design, section 7.1): the times of the moves that the leaving page saw kept the planned `dt` to within 1 ms (median 0 ms, p90 1 ms over 5132 pairs of moves; at most 5 ms, except once 116 ms under the load of the whole live suite), and one script's start on `xdotool -` costs 20 to 26 ms (median). Standard input works: no argv is needed."), "C10: the measure");
  assert.ok(!says(protocol, "its numbers come here"), "docs/protocol.md: the numbers are in");
});

// ---- review-20 (board ab-v16.31): the decisions of the lead, in the text of C4, C5, C6 and C10 ----

test("review-20's decisions are the contract: the closing rule at a set_scopes that is not applied, the sweep's tabs at a failed query, the owed worker removal, the import's cookies, a failed copy write, the fallback's detach and the limits of the start", () => {
  const C6 = section("C6");
  const checks = [
    // Q2: one bad message closes no live session's page; its scope rules still fail closed.
    [C4, "Such a `set_scopes` is not applied (C5, the sweep): its scope rules go as this rule says, so each new navigation of an agent tab fails closed, but the receiver sweeps nothing, and its closing rule judges each tab by the last applied `set_scopes`"],
    [C5, "The lists are those of the last applied `set_scopes` (the sweep, below): at a `set_scopes` that is not applied, the closing rule judges each tab by the last applied one, and with no applied one since the worker's start it closes no tab"],
    [C5, "its closing rule judges each tab by the last applied one (the closing rule, above)"],
    // B1: a failed or late query of the sweep's item.
    [C5, "When its `tabs.query` failed or came late, the item picked no tab: the tabs of the sweep are then the tabs of the map whose scope the new object gives no list"],
    // B2 and note 3: the worker removal.
    [C5, "A failed removal, or one that has not ended within `REMOVAL_WAIT_MS` (C10), fails the call (`ok: false`) after the tabs closed, and the receiver logs it; the next call removes again."],
    [C5, "A call that answers `ok: false` for another reason (a failed rule update, rule 5 or key removal) moves no \"last\" either, but its new rules can be in force: so the next call removes the workers too"],
    // Q1 and note 5: the import.
    [C6, "A step that fails after step 1's cookie swap (for example \"write storage\") leaves the swap as it is: the old cookies of `domain` are removed and the sent ones are set, and no cookie goes back."],
    [C6, "so the daemon's Browser page says that the sign-in was sent but that the named step failed"],
    [C6, "A close that has not ended within its item's wait (a page that a dialog holds), or a window rule that fails, fails the step (\"close tabs\")"],
    // Q3, note 2, notes 3 and 4: C10.
    [C10, "A write of its key in the copy that fails is handled as a failed rule update of that tab: the new tab leaves the map, joins the orphan set and closes, and the op answers with the error"],
    [C10, "The late part of such a removal removes nothing more, so it never takes the rules of that full replace"],
    [C6, "after the item the step reads the tabs again (`tabs.query`) and fails too while a tab of the default context of the origin is open (a close that ended with an error can leave it open): no cookie is swapped while a page of the origin can be open"],
    [C10, "the fallback then calls `chrome.tabs.remove` at once and ends its own attach only after the command answered, because a detach makes a running command fail"],
    [C10, "The removal of every session rule before the read has `RESTORE_MAX_MS` too: one that fails or has not ended by then fails closed, and the receiver logs it; its next full replace removes every rule of the scheme (the scope rules and rule 8, rules 6 and 7 when no import runs, and the act's rules 10 to 77 when no act holds them: C5, the act's rules)"],
  ];
  for (const [text, s] of checks) assert.ok(says(text, s), s);
  // The old wordings are gone.
  assert.ok(!says(C5, "A failed removal fails the call (`ok: false`) after the tabs closed; the next call removes again."));
});

test("part 1b's decisions are the contract (ab-v16.32, PR #21 questions 1 to 4): the retry reloads a GET only, the waits of a held or waiting tabs.onCreated, the retry of the first navigation, the four names", () => {
  const checks = [
    // Q1: no reload for a request that is not a GET, so a form's POST fails closed with no dialog.
    "The retry reloads a GET only (the lead, PR #21 question 1). The receiver reads the method of the blocked request from `webRequest.onErrorOccurred` (permission `webRequest`; the receiver only reads it).",
    // review-21 notes 3 and 5: the method when the block comes, and a withheld permission.
    "The method of the tab's last blocked main-frame request of the same URL must be `GET` both when `webNavigation.onErrorOccurred` comes and at the reload's time (review-21 note 3); a request that is not a GET, or whose method the receiver has not seen then, gets no reload.",
    "When Chrome withholds the permission (no `chrome.webRequest`), the bridge still starts and logs one line, every method is unknown, and no popup gets a retry (fail closed; review-21 note 5).",
    "So a form that posts into a new tab fails closed, with no dialog, and its `blocked` notice goes at the decision.",
    "Chrome's `tabs.reload` of a blocked POST opens its \"Confirm Form Resubmission\" dialog in the popup, which waits for a person",
    "Chrome shows no install warning for `webRequest`",
    "one when the request is not a GET or its method is not known",
    "(a host off the list, a popup of no scope, a request that is not a GET, a retry that is blocked again, a retry that starts no request)",
    // Q2: a popup of no scope or of the orphan set waits HOLD_MAX_MS at about:blank.
    "A popup of no scope or of the orphan set has no rule, so `RULE_QUIET_MS` never ends its hold: when it stays at `about:blank`, its `tabs.onCreated` comes `HOLD_MAX_MS` after Chrome's (or never, when it closes first). No session sees such a tab (C11), so that wait holds no client back",
    // Q3: a tab that closes while its tabs.onCreated waits.
    "A tab that closes while its `tabs.onCreated` waits gets none; its `tabs.onRemoved` goes as usual",
    // Q4: the first navigation only.
    "The retry is only for the popup's first navigation (the lead, PR #21 question 4): from its first main-frame commit that is not `about:blank` on, a block sends its notice at once and gets no retry, and a page that commits while the retry waits cancels it",
    // The measured delay of bridge.tabScope.
    "and before the popup's `tabs.onCreated` in 500 of 500",
  ];
  for (const s of checks) assert.ok(says(C10, s), s);
  // The four waits have names in C10, with the receiver's values.
  for (const [name, value] of Object.entries({ NEW_TAB_WAIT_MS, RULE_QUIET_MS, RETRY_AFTER_MS, RETRY_START_MS })) {
    assert.ok(C10.includes(`\`${name} = ${value}\``), `C10 has \`${name} = ${value}\``);
  }
  assert.deepEqual([NEW_TAB_WAIT_MS, RULE_QUIET_MS, RETRY_AFTER_MS, RETRY_START_MS], [50, 50, 50, 1000]);
  // The agent package has the permission that C10 names, and the old wordings are gone.
  assert.ok(JSON.parse(read("agent/manifest.json")).permissions.includes("webRequest"));
  for (const old of ["A POST is not sent again", "The packed agent has no `webRequest`", "a POST that Chrome does not send again", "Part 1b's live test measures the delay", "or 50 ms late when none comes"]) {
    assert.ok(!says(C10, old), `gone: ${old}`);
  }
});

test("C10 states the opener look-up of a popup with no navigation target: CanSendEvents, only with the eager attach on, the clones, the first source, OPENER_WAIT_MS", () => {
  for (const s of [
    "Chrome sends `webNavigation.onCreatedNavigationTarget` only when the opening frame's document passes `FrameNavigationState::CanSendEvents()` (Chromium 156.0.8078.114: `chrome/browser/extensions/api/web_navigation/frame_navigation_state.cc`)",
    "Only while the eager attach is on (the relay turns it on while at least one client connection is open",
    "While the eager attach is off, no look-up runs: such a tab has no scope, as before 0.3.18.",
    "and, while the eager attach is on, a tab that it did not attach",
    "So a tab whose `tabs.onCreated` names a `url` that is not `\"\"`, or whose history has only `reload` entries, is a clone: it gets no scope, as before.",
    "A restore (Ctrl+Shift+T) is not a clone: its target info names no opener",
    "the new tab takes it exactly as a popup takes its `sourceTabId`'s",
    "The navigation target stays the first source.",
    "The receiver makes up no event",
    "the receiver holds the `tabs.onCreated` of a popup whose hold is on, and the `tabs.onCreated` of a tab with no navigation target waits for its opener look-up (at most `OPENER_WAIT_MS`)",
  ]) assert.ok(says(C10, s), s);
  assert.ok(C10.includes(`\`OPENER_WAIT_MS = ${OPENER_WAIT_MS}\``), "C10 has `OPENER_WAIT_MS = 200`");
  assert.equal(OPENER_WAIT_MS, 200);
  for (const old of ["or `NEW_TAB_WAIT_MS` late and after the opener look-up", "The limit. While the eager attach is off", "extensions/browser/api/web_navigation", "is a copy: it gets no scope"]) {
    assert.ok(!says(C10, old), `gone: ${old}`);
  }
});

// Part 1d (board ab-v16.34): C10 states the operator mark as the receiver builds it, with its measures and its limits,
// and the receiver's New Tab URL is the one that C10 names.
test("C10 states part 1d's operator mark as built: where the mark comes from, what removes it, the eager attach, the measures and the limits", async () => {
  const { NEW_TAB_URL } = await import("../agent/receiver.js");
  assert.ok(says(C10, "a tab that starts at `" + NEW_TAB_URL + "`, that no page opened and that no bridge op created gets the **operator mark**"));
  for (const s of [
    "The receiver builds it from version 0.3.2 (part 1d, board ab-v16.34)",
    "the tab's `pendingUrl`, else its `url`, is exactly `chrome://newtab/`, no `webNavigation.onCreatedNavigationTarget` of the tab came before, and the tab is not in the map",
    "Ctrl+T and Ctrl+N (a new window) give `url` `\"\"` and `pendingUrl` `chrome://newtab/`",
    "a navigation target of the tab that comes after the mark removes it",
    "A tab of `tabs.create` or `windows.create` loses a mark at its entry write",
    "the receiver ends the hold (the held requests continue), detaches the tab, and its `tabs.onCreated` says `\"attached\":false,\"held\":false`. So a marked tab is never a bridge tab",
    "The marks live in memory only, as the orphan set does: the copy holds no mark",
    "a page's `window.open(\"chrome://newtab/\")` opened no tab",
    "CDP key events of Ctrl+T and Ctrl+N (`Input.dispatchKeyEvent` with `nativeVirtualKeyCode` through the bridge, and Playwright's `keyboard.press` through the relay) opened no tab",
    "The first tab of a browser that starts at its New Tab page gets no mark",
    "A program of the operator's OS user that sends X input to the live view's display (Ctrl+T, then a URL) gets a marked tab",
    // review-22: B1, note 3 and note 4.
    "and `debugger.sendCommand` sends no `Target.createTarget` (the kind `method`). So a bridge op never opens a site, a `chrome:`, `file:` or `javascript:` URL, or Chrome's New Tab page",
    "Of the `Target` domain only the methods that the relay sends to Chrome (C11, where each call goes; the vector's `targetMethods`)",
    "a mark that its own `tabs.onCreated` gave it goes first",
    "Measured on Google Chrome 157 too (review-22): Ctrl+T and Ctrl+N give `url` `\"\"` and `pendingUrl` `chrome://newtab/`, with no navigation target",
  ]) assert.ok(says(C10, s), `C10 says: ${s}`);
  for (const m of bridge.targetMethods) assert.ok(says(C10, "`" + m + "`"), `C10 names ${m}`);
  assert.ok(!says(C10, "Google Chrome stable's URL in `tabs.onCreated` of a new tab is not measured"), "measured now");
  assert.ok(!says(C10, "that a page cannot open a `chrome://` page is Chrome's rule, not measured"), "measured now");
  // Part 1d built the mark in 0.3.2; a later part raises the version (part 1c: 0.3.3).
  const [maj, min, pat] = JSON.parse(read("agent/manifest.json")).version.split(".").map(Number);
  assert.ok(maj > 0 || min > 3 || (min === 3 && pat >= 2), "the manifest's version is 0.3.2 or later");
});

// The contract states the operator's answers and the collected notes (board task ab-v16.55).
test("the contract states choices 3 and 6 as decided", () => {
  assert.ok(says(protocol, "and this file states both as decided"), "the intro");
  assert.ok(says(C4, "The operator's own tabs (the design's choice 3, decided in ab-dm6): the tabs that the operator opens in the live view open any site. So the daemon sends `\"operator\":\"*\"` in each `set_scopes`."), "choice 3 in C4");
  assert.ok(says(C4, "A send (C2) adds its site to no list (the design's choice 6, decided in ab-dm6). A sent sign-in joins no repo's list"), "choice 6 in C4");
  assert.ok(says(C4, "So the import (C6) adds the site to no list"), "the import adds the site to no list");
  assert.ok(says(C4, "until the operator adds it to a list in the web viewer"), "only the operator adds the site");
  for (const gone of ["agentwatch decides which list a sent site joins", "its recommendation: no list", "depend on choice 3 of the", "with the design's choice 3"]) assert.ok(!says(protocol, gone), `no open choice: ${gone}`);
});

// The refusal after end_scope (C11, now agent-browser docs/contracts/C11.md): the C4 and C10 sentences that name it.
test("C4 and C10 state the refusal after end_scope and its limit (C11 holds the rule)", () => {
  assert.ok(says(C4, "From the `end_scope` on, the relay refuses new connections of the scope with the no-list 503 until a later `allowlist` line names it again, also with a `null` entry"), "C4");
  assert.ok(says(C4, "the relay keeps that in memory only, so the line that the daemon replays to a restarted relay must not name an ended scope with a list"), "C4: the limit");
  assert.ok(says(C10, "until a later line names it again (C11)"), "C10");
});

// C10: a local navigation refusal needs the same operator prompt as a receiver block.
function blockedArgsFit(args) {
  if (!Array.isArray(args) || args.length !== 1 || !isObj(args[0])) return false;
  const b = args[0];
  return Object.keys(b).length === 2 && Object.hasOwn(b, "host") && Object.hasOwn(b, "scope")
    && normalized(b.host) && (b.scope === null || anyScope(b.scope));
}

test("C10 defines daemon.blocked with checked host and scope, a bounded wait and the carrier's prompt", () => {
  assert.ok(bridge.daemonOps.some((o) => o.op === "daemon.blocked"));
  for (const text of [
    "`daemon.blocked`, args `[block]`, where `block` has exactly the keys `host` and `scope`.",
    "`host` is a normalized host, in the same normal form as an allowlist entry (C5). `scope` is the kind `scope` (above) or `null`. Other args get `bad args`.",
    "The carrier answers it itself and never forwards it to the receiver.",
    "It calls the same `on_blocked(host, scope, from_host)` handler as the receiver's `blocked`, with `from_host = null`, under the same per-host limit.",
    "It answers `ok: true` with empty data `{}`, also when the limit drops the event.",
    "The relay sends `BLOCKED_WAIT_MS = 250` and waits at most that long with its own timer. A failed answer or a timeout keeps the refusal's old text; a late answer changes nothing.",
    "An older carrier answers `unknown op`.",
    "The relay reports each off-list main-frame `Page.navigate` and `Target.createTarget` refusal, including the delayed `Target.createTarget` after a list change.",
    "Only an `ok` answer lets the relay name the Browser permission prompt in its refusal.",
    "Its only answers are `ok`, `bad args`, and `unknown op` from an older carrier.",
    "The limit uses one shared state for the receiver's `blocked` notice and `daemon.blocked`, keyed by the host only.",
    "It emits at most one prompt event per host per `BLOCKED_EVENT_MIN_S = 10` seconds.",
    "It keeps at most 256 hosts. If all 256 hosts are inside their 10 seconds, it drops a new host's event.",
    "If the relay's own args check fails, it sends nothing and keeps the old text.",
    "The carrier logs the host once per emitted prompt event, from either source. The per-host limit bounds that log. The one-line-a-minute rule does not apply to it. Dropped events are not logged. The scope is never logged.",
    "The 10 seconds of a host start at its last emitted prompt event; an event that the limit drops does not start them again. An event that comes 10 seconds or more after the host's last emitted prompt event is emitted.",
    "A block of the same host from another scope within the 10 seconds gives no prompt event.",
    "The limit state is in the carrier's memory only and starts empty when the carrier starts.",
    "The relay's timer starts when it creates the request, before sending or queuing it, so the 250 ms includes time in the queue.",
    "The op has its own in-flight key `blocked`, so the shared key and the key `pointer` never hold it back.",
    "On every platform it also accepts a relay report of a refused navigation, to make the operator's allow prompt.",
  ]) assert.ok(says(C10, text), text);
  for (const [part, text] of [
    [C4, "The carrier shares the per-host prompt limit of C10 `daemon.blocked` with this notice."],
    [C10, "`daemon.blocked` has its own key `blocked`, so the shared key and the key `pointer` never hold it back."],
    [C10, "The carrier may log the host of `daemon.blocked` as specified below."],
    [C10, "For `daemon.blocked`, `previous` holds emitted prompt events only; `at` and `now` are milliseconds on the carrier's monotonic clock."],
  ]) assert.ok(says(part, text), text);
});

test("daemon.blocked vectors check args before a prompt and keep older carriers compatible", () => {
  assert.equal(bridge.blockedVectors?.length, 44, "the shared blocked vectors");
  for (const v of bridge.blockedVectors) {
    assert.equal(v.req.op, "daemon.blocked", v.req.id);
    assert.equal(v.req.wait, 250, v.req.id);
    const fits = blockedArgsFit(v.req.args);
    const error = v.olderCarrier ? "unknown op" : fits ? null : "bad args";
    assert.deepEqual(v.res, { t: "res", ch: "bridge", id: v.req.id,
      ...(error ? { ok: false, error } : { ok: true, data: {} }) }, v.req.id);
    const history = [...(v.previous ?? [])];
    for (const attempt of v.attempts ?? []) {
      const recent = history.filter((x) => attempt.at - x.at < 10000);
      const emitted = !recent.some((x) => x.host === attempt.host) && new Set(recent.map((x) => x.host)).size < 256;
      assert.equal(emitted, attempt.emitted, v.req.id + ": the earlier attempt");
      if (emitted) history.push(attempt);
    }
    const recent = history.filter((x) => v.now - x.at < 10000);
    const limited = recent.some((x) => x.host === v.req.args?.[0]?.host) || new Set(recent.map((x) => x.host)).size >= 256;
    assert.deepEqual(v.notice, error || limited ? null : {
      host: v.req.args[0].host, scope: v.req.args[0].scope, from: null,
    }, v.req.id);
  }
  assert.ok(bridge.blockedVectors.some((v) => v.olderCarrier));
  assert.ok(bridge.blockedVectors.some((v) => v.res.ok && REMOTE.test(v.req.args[0].scope) && v.notice?.scope === v.req.args[0].scope), "a remote scope makes a prompt (stage 5)");
  assert.ok(bridge.blockedVectors.some((v) => v.previous?.length && v.notice === null && v.res.ok));
  for (const v of bridge.blockedVectors.filter((v) => !v.olderCarrier)) {
    assert.deepEqual(daemonAnswer(v.req, { ...bridge.pointerWorld, xvfb: null }).res, v.res, v.req.id + ": no pointer checks");
  }
});

// ---- The self-contained agent browser (board ab-v16.94.1, stage 0): C1, C4 and C10 from stage 3, and C11's master in agent-browser ----

const C1 = section("C1");
const intro = protocol.slice(0, protocol.indexOf("\n### C1. "));

test("the intro names the masters: C1, C4, C5 and C10 here, C11 in agent-browser, also for the C11 part of the per-scope design", () => {
  for (const s of [
    "The C11 part of that design has its master in agent-browser `docs/contracts/C11.md` since stage 0 of the self-contained agent browser (board task ab-v16.94.1).",
    "C1, C4, C5 and C10 are the exceptions: this file is the master for them. For C4 and C10, this holds since the two-modes design (agent-browser `docs/superpowers/specs/2026-11-03-two-modes-playwright-design.md`, sections 4, 8, 11 and 13).",
    "C10 is only here. It binds three repositories: this one (the receiver), agent-browser (its relay) and agentwatch (the daemon).",
    "The master of C11 is agent-browser `docs/contracts/C11.md` since board task ab-v16.94.1 (C11, below).",
  ]) assert.ok(says(intro, s), `the intro says: ${s}`);
});

test("the intro states the self-contained agent browser: stage 0 changes no rule, a text that names the service applies from stage 3 on a box whose switch is on, and the receiver does not change", () => {
  for (const s of [
    "The self-contained agent browser (board ab-v16.94; the design: agent-browser `docs/superpowers/specs/2026-11-09-self-contained-agent-browser-design.md`, decided by the operator's answers of 2026-11-10, its section 19) moves the daemon's browser parts into one agent-browser process, the service, in stages.",
    "Stage 0 (board task ab-v16.94.1) wrote its texts here, in C1, C4 and C10, and moved C11's master to agent-browser. They change no rule of today.",
    "A text that names the service as the far side of the native link, or the service in place of the daemon, applies from stage 3, on a box whose switch is on (the switch is agentwatch's config key for each box that gives the Chrome unit to the service).",
    "Until then, and on a box whose switch is off, the daemon stays the party, and every rule of this file holds as it is.",
    "The receiver does not change for the move: the host name, the frames, the channels, the parts and the messages stay, so the receiver cannot tell the service from the daemon, and the move needs no extension release.",
  ]) assert.ok(says(intro, s), `the intro says: ${s}`);
});

test("C1 states the pins of the self-contained agent browser: agent-browser's too from stage 1 (no box before stage 3), the service's sender from stage 3, agentwatch's until stage 6", () => {
  for (const s of [
    "- The pins of the self-contained agent browser (board ab-v16.94; that design's section 6; the stages here are that design's stages). The native host name stays `sh.agentwatch.browser`.",
    "From stage 1, agent-browser also pins the commit of this repository, the receiver ID and the CRX's SHA-256 for its service, which is off by default. No box gets that pin before stage 3.",
    "The service checks the committed CRX against the pinned hash and never holds the key.",
    "From stage 3, on a box whose switch is on, the service gives the sender's ID, its version and the sender package (the zip of the pinned commit's `operator/` folder) on its control door (agent-browser `docs/contracts/C12.md`, `sender`): the gateway's `Origin` check (C9) uses that ID, and the Browser pane offers that zip.",
    "There a change of `agent/` reaches the box only after agent-browser moves its pins and agentwatch moves its pin of agent-browser.",
    "Until stage 3, and on a box whose switch is off, agentwatch's pins and the rules above stay as they are. agentwatch drops its pins of this repository only at stage 6, when its daemon path goes.",
  ]) assert.ok(says(C1, s), `C1 says: ${s}`);
  // Today's rules of C1 stay (a mutation of the new bullet must not touch them).
  assert.ok(says(C1, "Native messaging host name: `sh.agentwatch.browser`."), "C1: the host name");
  assert.ok(says(protocol, "move only in an agentwatch tip, so a chrome-extension merge alone never reaches a box"), "the intro: agentwatch's pins, today");
});

test("C4 names the service as the native link's far side only from stage 3, on a box whose switch is on; the daemon stays the party until then", () => {
  const p3 = part(C4, "From stage 3 (the self-contained agent browser, board ab-v16.94).");
  for (const s of [
    "On a box whose switch is on, the party on the native host's far side is agent-browser's service, not the daemon: the host is the service's host shim (`agent-browser host`), and the socket is the service's link socket.",
    "From stage 3, there, each rule of C4 that names the daemon names the service: `set_scopes` after each link up and its 10 s wait, the ended scopes, the restart gate, and the rollout.",
    "From stage 3, there, the service builds `set_scopes` from the sessions that the daemon gives it (agent-browser `docs/contracts/C12.md`, `set_sessions`).",
    "The receiver does not change: the host name, the frames, the channels, the parts and the messages stay, and the shim sends the same `link` message.",
    "Until stage 3, and on a box whose switch is off, the daemon is the party, as below.",
  ]) assert.ok(says(p3, s), `C4 says: ${s}`);
  assert.ok(C4.indexOf("**From stage 3") < C4.indexOf("- receiver -> daemon:"), "C4: the stage 3 paragraph comes before the messages");
});

test("C10 states the service's one process only from stage 3: the bridge stays, the path of a message and the daemon's own ops change, and C10 then binds two repositories", () => {
  const p3 = part(C10, "From stage 3 (the self-contained agent browser, board ab-v16.94).");
  for (const s of [
    "On a box whose switch is on, the relay's model and the daemon's carrier are one process, agent-browser's service. The bridge ops, their checks, the events, the waits and the result parts stay.",
    "From stage 3, there, \"The path of a message\" changes: the relay's lines on its standard input and output and the daemon's carrier go, and the service sends the requests on the native link itself, with the carrier's rules (one main-channel request at a time, a bridge channel that never waits behind an import, parts of at most `PART_BYTES`, the joins of result parts, `MAX_BYTES_IN_FLIGHT`, the waits and the deadline answers).",
    "From stage 3, there, \"The daemon's own ops\" (`daemon.pointerAt`, `daemon.movePointer`, `daemon.blocked`) leave the wire: they become calls inside the service, with the same checks.",
    "C10 then binds two repositories, this one and agent-browser.",
    "The design notes that C10 can then join C4 as C4's bridge channel, one contract for the native link; this file does not make that change.",
    "Until stage 3, and on a box whose switch is off, the relay and the daemon are the parties, as below.",
  ]) assert.ok(says(p3, s), `C10 says: ${s}`);
  // Today's path stays in force: the relay's lines and the daemon's carrier.
  assert.ok(says(C10, "The relay writes each request as one line of JSON on its standard output."), "C10: today's path of a message");
  assert.ok(says(C10, "The prefix `daemon.` is reserved: an op that starts with it is an op that the daemon answers itself."), "C10: today's daemon's own ops");
});

test("C11 here is short: it names agent-browser's master file, the parties, the shared scope pattern and the copy of the vectors", () => {
  assert.ok(protocol.includes("\n### C11. The endpoint (agent-browser's relay; from stage 3 also the service)\n"), "the heading: the service serves only from stage 3");
  for (const s of [
    "The master of C11 is agent-browser `docs/contracts/C11.md` since board task ab-v16.94.1, stage 0 of the self-contained agent browser.",
    "Its text moved there from this file (main `66078cd`) with no change of a rule, and its tests moved with it.",
    "C11 binds agent-browser (the relay, and the service, which stage 1 builds and which serves from stage 3) and agentwatch (the daemon).",
    "This repository builds no part of C11: the receiver's own rules stay in C4, C5 and C10, which name C11 where the relay or the endpoint is the other side.",
    "C4 and C11 share the scope pattern `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, so a change of it changes both files; a scope has an optional `<box>/` part for a session of another box (a remote scope, stage 5; the self-contained design, section 9), which `agent/scopes.js` takes, and a list name has none.",
    "C11's vectors moved too: agent-browser's `test/vectors/endpoint.json` is their master, and this repository holds no copy of them.",
  ]) assert.ok(says(C11, s), `C11 says: ${s}`);
  assert.ok(!existsSync(new URL("../test/vectors/endpoint.json", import.meta.url)), "no copy of C11's vectors here");
  assert.ok(C11.length < 2000, "C11 here is a short pointer, not the master text");
  assert.ok(C11.includes("`" + scopesV.pattern + "`"), "the shared pattern is the vectors' pattern");
  assert.ok(!says(C11, "from stage 5 it gains an optional"), "the remote scope is in force: present tense");
});

test("C10's kind scope is a scope of C11, local or remote (stage 5 C1, board ab-v16.94.7.2)", () => {
  assert.ok(says(C10, "- `scope`: a scope of C11, local or remote (C11's two patterns)."));
  assert.ok(!says(C10, "- `scope`: a scope of C11, a string that matches"), "the old text, the local pattern only, is gone");
});

test("C4's scopes take C11's two patterns, and default applies only to a local scope (the fix round of PR #48)", () => {
  assert.ok(says(C4, "A scope that matches neither of C11's two patterns applies as absent and counts 1 in `refused` (no connection can name it: C11's 404)."), "A: the scope that applies as absent");
  assert.ok(says(C4, "A scope that matches one of them but whose value is neither a valid name nor `null` applies as `null` and counts 1 in `refused`"), "A: the next sentence");
  assert.ok(!says(C4, "A scope that does not match the scope pattern applies as absent"), "A: the old text is gone");
  assert.ok(!says(C4, "A scope that matches the pattern but whose value"), "A: the old next sentence is gone");
  assert.ok(says(C4, "A remote scope that `scopes` does not name has no list: `default` applies only to a local scope."), "B: the daemon lead's text");
  const at = flat(C4).indexOf(flat("- `default` is a list name or `null`: the list of a scope that `scopes` does not name."));
  const b = flat(C4).indexOf(flat("A remote scope that `scopes` does not name has no list"));
  assert.ok(at >= 0 && b > at && b < flat(C4).indexOf(flat("- A `lists` or `scopes` that is not an object")), "B: in the rule of default");
});

test("docs/protocol.md no longer holds C11's text or the old master statements (the negative list)", () => {
  for (const s of [
    "C1, C4, C5, C10 and C11 are the exceptions: this file is the master for them.",
    "For C4, C10 and C11, this holds since the two-modes design",
    "C10 and C11 are only here.",
    "They bind three repositories: this one (the receiver), agent-browser (its relay) and agentwatch (the daemon).",
    "This file is the master for C11.",
    "### C11. The endpoint (agent-browser's relay)\n",
    "**The socket and the URL.**",
    "**Before the upgrade.**",
    "**When a connection ends.**",
    "**Where each call goes.**",
    "**The scope's session (the peer check; board ab-v16.50).**",
    "403 `A web page cannot connect to the agent browser.`",
    "| Method | On the root or a browser session | On a page session |",
    "The shared vector: `upgradeChecks` in `test/vectors/endpoint.json`.",
    "The pointer at an activation (board ab-v16.70; the relay builds it in board ab-v16.71).",
    "is the copy at the move",
    "no test here reads it",
    "### C11. The endpoint (agent-browser's relay, and from stage 1 its service)",
    "agent-browser, not agentwatch, pins",
  ]) assert.ok(!protocol.includes(s) && !says(protocol, s), `docs/protocol.md: no ${s}`);
  // No text names the service as a party before stage 3 (review-95 B1): each sentence that names agent-browser's service
  // names stage 3 or later, or is one of these exceptions, which name no party of today.
  const service = /\b([Tt]he|[Ii]ts|[Tt]he new|[Tt]he agent-browser) service\b(?! workers?\b)|agent-browser's service/;
  const EXCEPTIONS = [
    "The self-contained agent browser (board ab-v16.94; the design: agent-browser `docs/superpowers/specs/2026-11-09-self-contained-agent-browser-design.md`, decided by the operator's answers of 2026-11-10, its section 19) moves the daemon's browser parts into one agent-browser process, the service, in stages.",
    "The receiver does not change for the move: the host name, the frames, the channels, the parts and the messages stay, so the receiver cannot tell the service from the daemon, and the move needs no extension release.",
    // The stage-1 exceptions: agent-browser builds the service from stage 1, off by default, and no box gets it before stage 3.
    "From stage 1, agent-browser also pins the commit of this repository, the receiver ID and the CRX's SHA-256 for its service, which is off by default.",
    "The service checks the committed CRX against the pinned hash and never holds the key.",
  ];
  const named = sentences(protocol).filter((x) => service.test(x));
  assert.ok(named.length >= 10, "the intro, C1, C4, C10 and C11 name the service");
  for (const x of named) {
    assert.ok(/\bstage [3-6]\b/.test(x) || EXCEPTIONS.includes(x), `a sentence that names the service names stage 3 or later: ${x.slice(0, 200)}`);
    assert.ok(!(/\bstage [12]\b/.test(x) && /in place of the daemon|not agentwatch|not the daemon|instead of the daemon/.test(x)), `no sentence puts the service in place of the daemon before stage 3: ${x.slice(0, 200)}`);
  }
  for (const x of EXCEPTIONS) assert.ok(named.includes(x), `the exception is a sentence of the text: ${x.slice(0, 80)}`);
});

// ---- the act of the stored sign-ins (board ab-v16.97.3): C4, C5, C6 and C10 ----

const C6 = section("C6");
// C4's checks of act_rules: an http: or https: origin exactly as the URL parser gives it; send_to holds 1 to
// MAX_SEND_TO origins, each once, with origin among them.
const isOrigin = (o) => {
  try {
    const u = new URL(o);
    return (u.protocol === "http:" || u.protocol === "https:") && u.origin === o;
  } catch {
    return false;
  }
};
const MAX_SEND_TO = 32;
const rulesFit = (r) => int(r.tab) && r.tab >= 0 && isOrigin(r.origin) && Array.isArray(r.send_to) && r.send_to.length >= 1 &&
  r.send_to.length <= MAX_SEND_TO && r.send_to.every(isOrigin) && new Set(r.send_to).size === r.send_to.length && r.send_to.includes(r.origin);
const isHost = (h) => {
  try {
    return typeof h === "string" && h !== "" && new URL("http://" + h + "/").hostname === h;
  } catch {
    return false;
  }
};
// C5's rules A to E, as its text states them, for an act_rules request: T is the act tab of the request first,
// then each other act tab (others); S is the hosts of send_to.
function actRulesOf(req, others = []) {
  const T = [req.tab, ...others];
  const S = [...new Set(req.send_to.map((o) => new URL(o).hostname))];
  const notMain = ["main_frame"];
  const rules = [
    { id: 10, priority: 4, action: { type: "block" }, condition: { tabIds: T, excludedResourceTypes: notMain, excludedRequestDomains: S } },
    { id: 11, priority: 4, action: { type: "block" }, condition: { tabIds: T, resourceTypes: ["main_frame"], excludedRequestMethods: ["get"], excludedRequestDomains: S } },
    { id: 12, priority: 4, action: { type: "block" }, condition: { initiatorDomains: S, excludedResourceTypes: notMain, excludedRequestDomains: S } },
    { id: 13, priority: 4, action: { type: "block" }, condition: { tabIds: T, excludedResourceTypes: notMain, requestDomains: S } },
  ];
  let id = 14;
  for (const o of req.send_to) {
    const u = new URL(o);
    for (const prefix of [u.origin, (u.protocol === "https:" ? "wss:" : "ws:") + "//" + u.host]) {
      rules.push({ id, priority: 5, action: { type: "allow" }, condition: { tabIds: T, excludedResourceTypes: notMain, urlFilter: "|" + prefix + "/" } });
      id += 1;
    }
  }
  return rules;
}

test("the intro states the act of the stored sign-ins: its design, its parts in C4, C5, C6 and C10, its caller from stage 3, and an old receiver's answers", () => {
  for (const s of [
    "The act of the stored sign-ins (board ab-v16.97.3; the design: agent-browser `docs/superpowers/specs/2026-11-10-stored-sign-in-credentials-design.md`",
    "It is in C4 (`act_rules`, `act_cookies`, `act_end` and the hello's feature `act`), C5 (the act's rules A to E), C6 (the import leaves the act's context out) and C10 (the act window).",
    "The act's caller is the far side of the native link: from stage 3, on a box whose switch is on, agent-browser's service, and before that only agent-browser's own tests of the act; no session uses it before stage 3, and the daemon never sends its requests.",
    "A receiver without it answers them `unknown op` (channel `main`) and `bad args` (the mark of `windows.create`).",
  ]) assert.ok(says(protocol, s), s);
});

test("C4 states the act's three requests with their shapes, their checks in order, their errors, act_end's order and the waits", () => {
  const act = C4.slice(C4.indexOf("**The act of the stored sign-ins (board ab-v16.97.3).**"));
  for (const s of [
    '`{"t":"req","id":"<id>","op":"act_rules","tab":<act tab>,"origin":"<origin>","send_to":["<origin>"]}` -> `{"rules":[<rule id>]}`',
    '`{"t":"req","id":"<id>","op":"act_cookies","tab":<act tab>,"domain":"<host>"}` -> `{"cookies":[<C2 cookie>]}`',
    '`{"t":"req","id":"<id>","op":"act_end"}` -> `{"closed":<tabs closed>}`',
    "`send_to` holds the origins that may receive the password: 1 to `MAX_SEND_TO = 32` origins, each once, with `origin` among them.",
    "Each origin is an `http:` or `https:` origin exactly as the URL parser gives it (lowercase, punycode, no default port, no path).",
    "The receiver checks the fields (else `bad request`), then the tab (else `not an act tab`).",
    "Then it replaces the act's rules (C5) for the act tab of the request and each other act tab (its popups and replaced tabs: C10, the act window) in one `updateSessionRules` call and reads the session rules back (`getSessionRules`).",
    "It answers the ids of the rules of the call only when the read holds each of them: that answer is the confirmation, and the act types no key before it.",
    "A call that fails, or a rule that the read does not hold, answers `rules not held`.",
    "It finds the cookie store whose `tabIds` hold the tab (`cookies.getAllCookieStores`; else `no cookie store`).",
    "A store with the id `\"0\"`, the default context's store, also gets `no cookie store` (review-ce44 N10).",
    "Then it reads `cookies.getAll({domain, storeId})` and `cookies.getAll({domain, storeId, partitionKey: {}})`",
    "The receiver reads no store of the default context for the act (the one exception is `pay_cookies_copy`, below, which answers no value): a tab that is no act tab gets `not an act tab`.",
    "A cookie of a parent domain of the host is not in the answer (the design's limit).",
    "The values go only in this answer, as an import's values go only in its request, and no log line holds one.",
    "each tab of an act window, each act tab in another window (a popup), each tab of a key `acttab:<id>` of the copy (C10, the act window), and each incognito tab whose opener (`openerTabId`) is a tab of the act (a popup whose navigation target has not come yet; review-ce44 N2)",
    "While a tab of the act is open, the act's rules stay, and the answer is `act not closed`.",
    "Else the act's rules go (C5; a call that fails answers `rules not removed`, and they stay), and the keys of the act windows and act tabs leave the copy (C10).",
    "The order of `act_end` is decided here (board ab-v16.97.3): first the tabs, then the rules.",
    "Channel `main` runs one request at a time (above), so an act's request waits behind an import that runs (at most 115 s).",
    "The act's caller waits 10 s for each request from its send.",
    "A link change and the worker's start end the act too (C10, the act window): the bridge's detaches end the act's own session on the act tab, so no act goes on over a link change.",
    "No log line of the receiver holds a field of these requests or of their answers.",
    "The shared vector: `test/vectors/act.json`",
  ]) assert.ok(says(act, s), `C4 says: ${s}`);
  assert.ok(says(C4, "The act's caller waits 10 s for `act_rules`, `act_cookies` and `act_end`, and 10 s for `pay_cookies_copy` and `pay_merchant_block`."));
  assert.ok(says(C4, "(`features`: the allowlists, below, the act of the stored sign-ins, below, PageFetch's fetch window, below, the card payment's pay act requests, below, a local scope's `\"*\"` of the blanket profile, below, the repo shape of the repo profiles, below, the storage export, below, a remote scope's `\"*\"` in the repo shape, below, the triggered jobs' job window, below, the receiver's self-reload, below, the session cookies, below, and the kept cookies of a program's profile, below: the field `expires` of `session_cookies_set`, the field `ends` of `session_cookies_read` and the request `cookies_remove`, and the IP addresses of a list, below: the key `addresses` of `set_scopes`, and the close before a stop, below: the request `close_all`)"));
  for (const e of actV.errors.main) assert.ok(act.includes("`" + e + "`"), `C4 names the error ${e}`);
  assert.deepEqual(actV.features, helloV.hello.features);
});

test("each act_rules vector follows C4's checks, and its rules are C5's rules A to E (rule C by every host of send_to; an act popup joins T)", () => {
  assert.ok(rulesFit(actV.rulesReq));
  assert.deepEqual(actRulesOf(actV.rulesReq), actV.rules);
  assert.deepEqual(actV.rulesRes.data.rules, actV.rules.map((r) => r.id));
  assert.equal(actV.rulesRes.id, actV.rulesReq.id);
  for (const v of actV.badRules) {
    assert.ok(says(section("C4"), "`" + v.error + "`"), v.req.id);
    if (v.error === "bad request") assert.ok(!rulesFit(v.req), `${v.req.id}: a field breaks C4's check`);
    else assert.ok(rulesFit(v.req) && v.req.tab !== actV.rulesReq.tab, `${v.req.id}: only the tab fails`);
  }
  // A joined popup is in T of A, B, D and E, never in C (which has no tabIds).
  const joined = actRulesOf(actV.rulesReq, [35]);
  for (const r of joined) {
    if (r.id === 12) assert.equal(Object.hasOwn(r.condition, "tabIds"), false);
    else assert.deepEqual(r.condition.tabIds, [actV.rulesReq.tab, 35], `rule ${r.id}`);
  }
  const most = actRulesOf({ tab: 1, origin: "https://a.example", send_to: Array.from({ length: MAX_SEND_TO }, (_, i) => (i === 0 ? "https://a.example" : `https://s${i}.example`)) });
  assert.deepEqual([most.length, Math.min(...most.map((r) => r.id)), Math.max(...most.map((r) => r.id))], [68, 10, 77], "C5: ids 10 to 77, at most 68 rules");
});

test("C5 states the act's rules A to E with their conditions, ids, priorities, the popups' join, the decisions, their life, each limit and the incognito tabs", () => {
  for (const s of [
    "session rules that `act_rules` (C4) writes for the act tabs T (the act tab of the request, and each act popup and replaced act tab: C10, the act window) and the hosts S of `send_to` (each host once).",
    "They block each request of an act tab, and each request of a worker of a host of S, to a host outside S, every resource type, the WebSocket included, except a top-level GET; and each request of an act tab, except a main frame, to a subdomain, another scheme or another port of a host of S:",
    "- A: id 10, priority 4, `{\"type\":\"block\"}`, `tabIds` T, `excludedResourceTypes` `[\"main_frame\"]`, `excludedRequestDomains` S",
    "- B: id 11, priority 4, `{\"type\":\"block\"}`, `tabIds` T, `resourceTypes` `[\"main_frame\"]`, `excludedRequestMethods` `[\"get\"]`, `excludedRequestDomains` S",
    "- C: id 12, priority 4, `{\"type\":\"block\"}`, no `tabIds` (every tab, also each tab of the default context), `initiatorDomains` S, `excludedResourceTypes` `[\"main_frame\"]`, `excludedRequestDomains` S",
    "- D: id 13, priority 4, `{\"type\":\"block\"}`, `tabIds` T, `excludedResourceTypes` `[\"main_frame\"]`, `requestDomains` S",
    "- E: ids 14 and up, two for each origin O of `send_to` in its order, priority 5, `{\"type\":\"allow\"}`, `tabIds` T, `excludedResourceTypes` `[\"main_frame\"]`, `urlFilter` `|O/` and `|<ws>//<the host and port of O>/`, where `<ws>` is `wss:` for an `https:` origin and `ws:` for an `http:` origin",
    "An act popup or a replaced act tab joins T when it appears (C10, the act window): one `updateSessionRules` call replaces A to E, in the receiver's one chain of rule changes, before the call that gives that tab its list's scope rule (no scope rule names it before its join).",
    "A join that fails closes the tab (the receiver's close).",
    "`act_rules` writes T with the act tab of the request first, then each other act tab.",
    "The ids are 10 to 77 (`MAX_SEND_TO` is 32 origins, C4), below the scope rules' 100.",
    "No rule but B matches a main frame, so rule 5 still sets the act's own navigations as typed ones, and a top-level GET to another host stays open in every tab",
    "Decided here (board ab-v16.97.3), where the design's table names no value: C matches no main frame, as A does; C's initiators are every host of S, not only the credential's host (review-ce44); each act popup and replaced act tab joins T (review-ce44; the design's table names the act tab only, and its sentence the popups too); E's WebSocket for an `http:` origin (a test site on a loopback host) is `ws:`; E is one `urlFilter` rule for each URL prefix, not one `regexFilter`",
    "They go at `act_end` after each tab of the act closed, and at each link change (C10, the act window).",
    "At the worker's start they stay (the start's removal of every session rule leaves the ids 10 to 77) until the start's end of the act has closed every incognito tab that is open (C10, the act window: the start's sweep); then that end removes them (review-ce44 N1; the daemon lead's P1).",
    "A full replace of the scope rules keeps them while they are or may be in force (as it keeps the import's rules 6 and 7): from a confirmed add, or from a start that found them or whose removal failed, to their removal.",
    "The remove-only call of a failed scope update never removes them.",
    "They count in the 5000 session rules: at most 4 + 2 x 32 = 68 rules.",
    "What they do not stop, stated plainly (the design's section 7.6; review-ce44 N11):",
    "- a send to an origin of `send_to` (any path, a hash, an encryption, a compression, a part of the value, a WebSocket);",
    "- a request of a worker of a host of S (a service worker or a shared worker: no tab rule names it, and C is by host) to a subdomain or another port of a host of S;",
    "- a top-level GET of an act tab to a host that the scope's list covers, with a changed or partial value; and then the code of that host: a service worker or a shared worker that its page starts (its requests, and the request of its script, have that host as their initiator and no tab, so no rule names them) can send to any host, and so can a popup that its page opens, before that popup joins T (a request that the page writes into the popup in the same task always goes before the join);",
    "- DNS prefetch and preconnect, and WebRTC.",
    "Before `act_rules`, each of 14 requests reached the server",
    "With the rules, only the site's own fetch and WebSocket (rule E), the act tab's top-level GET and the popup's top-level GET reached it: rules A, B, C (in the `about:blank` popup and in the tab of the default context) and D stopped 7 requests of the act tab and the tab of the default context, and with the popups in T (review-ce44) rule B stopped the POST into a popup and rule A the popup's fetch after its GET.",
    "Not measured: Google Chrome with the receiver's CRX, a site's service worker or shared worker (rule C), WebTransport, more than one origin in `send_to`, a replaced act tab, and the real act: the act task's live check (board ab-v16.97.4) proves them.",
    "An act tab of the stored sign-ins (C10, the act window) is a tab of its caller's scope: its list is its scope's list.",
    "Any other incognito tab (the operator's own) has no scope and no mark (C10, the act window): no rule allows it, so static rule 1 blocks its main frames, and the guard, the closing rule and the sweep never act on it (below; review-ce44 B1).",
    "It never closes the restore tab of a running import, and never an incognito tab that is no act tab (C10, the act window); an act tab is a tab of its scope here.",
    "An act tab is a tab of its scope: the sweep closes it when its scope has no list.",
    "An act tab of the stored sign-ins sends no `blocked`, and neither does one that closed or was replaced in the last `TOMBSTONE_MS` (C10, the act window; board ab-v16.97.3)",
    "(agent-browser C11 counts such blocks with the requests that the act's block stopped).",
    "The guard still sends such a tab to `about:blank`.",
    "An incognito tab that is no act tab, no fetch tab and no job tab (the operator's own) sends no `blocked`, and the guard never sends it to `about:blank`: no notice of the receiver names a host of the operator's incognito pages (review-ce44 B1).",
  ]) assert.ok(says(C5, s), `C5 says: ${s}`);
  // The old wordings are gone.
  for (const s of ["`initiatorDomains` [H]", "a service worker's WebSocket to a subdomain or another port of a host of S (C is by host); a top-level or popup request", "so it has no list, and no rule allows it.", "no host of the operator's incognito pages leaves the receiver", "counts as a tab of the default context until it closes", "in the moment before that popup joins T", "So its first navigation, which static rule 1"]) {
    assert.ok(!says(C5, s), `C5 no longer says: ${s}`);
  }
});

test("C6 states that the import leaves the act's context out: step 1 closes tabs of the default context only, and step 2's restore tab never goes into an incognito window", () => {
  for (const s of [
    "an incognito tab, for example the act tab of the stored sign-ins, holds none of that state and stays: board ab-v16.97.3",
    "`tabs.create({url: \"about:blank\", active: true})`, and while an incognito tab is open (in step 1's second read) also `windowId`: the window of the last tab of the default context in that read",
    "A restore tab that Chrome opens in an incognito window would write the page storage into that context: it fails the step (\"open tab\"), and it closes.",
  ]) assert.ok(says(C6, s), `C6 says: ${s}`);
});

test("C4 and C6 state that the receiver removes, answers and copies only the cookies of the domain and its subdomains, also when Chrome's read gives more, and the import's count cookies_out_of_scope (board ab-dkr)", () => {
  assert.ok(says(C4, '`{"cookies_removed":0,"cookies_out_of_scope":0,"cookies_set":0,"tabs_closed":0,"local":0,"session":0,"idb_databases":0,"idb_records":0,"cache_entries":0,"errors":["<store or cookie name>: <reason>"]}` (`cookies_out_of_scope`: the cookies outside `domain` that the reads of C6 step 1 gave and that stayed, a count with no name; 0 while Chrome\'s reads filter by domain; board ab-dkr);'));
  for (const s of [
    "The receiver answers only a cookie whose domain without a leading dot is covered by `domain` (a leading dot of `domain` counts as none, as in Chrome's filter), also when a read of Chrome gives more (board ab-dkr).",
    "It writes only the cookies of the domain and its subdomains, as `act_cookies` answers them, also when a read of Chrome gives more (board ab-dkr).",
  ]) assert.ok(says(C4, s), `C4 says: ${s}`);
  assert.ok(says(C6, "The removal takes only a cookie whose domain without a leading dot is covered by `domain` (C2's rule for a sent cookie), also when a read of Chrome gives more: such a cookie stays, and the answer's `cookies_out_of_scope` counts it (measured on Chromium 156.0.8078.108: both reads give only the cookies of `domain` and its subdomains, so the count is 0; board ab-dkr)."));
});

test("C6 step 1 states the set-back of a same-name cookie that a removal of the import took outside the removal set, as cookies_remove does", () => {
  for (const s of [
    "The removal's trap and the set-back, as in `cookies_remove` (C4). `cookies.remove` takes a URL and a name, and Chrome removes each cookie of that name that a request to that URL would carry (Chromium's `CookieDeletionFilter` with `url` and `cookie_name`): also a cookie of the same name of a parent domain or of a shorter path, and the host-only or domain twin.",
    "one outside the set is, for example, a cookie of the same name of `.example.com` for an import of `app.example.com`.",
    'So when the removal set is not empty, the receiver reads the store `"0"` as `session_cookies_read` reads it (C4: `cookies.getAll({storeId: "0"})` and `cookies.getAll({storeId: "0", partitionKey: {}})`, each cookie once), after the two reads above and before the removals, and again after the removals.',
    'The store `"0"` is the store that the import writes: its `cookies.getAll`, `cookies.remove` and `cookies.set` calls name no store, and the receiver\'s worker runs in the default context.',
    'Then, before it sets the sent cookies, the receiver sets back in the store `"0"` each cookie of the first of these reads that is outside the removal set, has the name of a cookie of the set and is not in the second read: with its own values and the set details of an import (above), with its own `expirationDate` when it has one.',
    "A set-back cookie counts nowhere in the answer: `cookies_removed` counts only cookies of the removal set, and `cookies_set` only sent cookies.",
    "A set-back that fails is silent, as in `cookies_remove`: the cookie stays gone, and no count and no `errors` entry holds it.",
    'A first read that fails fails the step ("cookies"), and the receiver removes no cookie. A second read that fails does not fail the step: the removals took place, the receiver sets back no cookie, and it still sets the sent cookies.',
    "It does not set back the cookies of the first read without the second read, because a page can have set a newer value of such a cookie in the meantime. A cookie that the removals took outside the set then stays gone, and, as for a set-back that fails, no count and no `errors` entry holds it.",
    "The step's deadline (step 5) holds for these reads and the set-backs too: after it, the step starts no more Chrome calls.",
  ]) assert.ok(says(C6, s), `C6 says: ${s.slice(0, 120)}`);
});

test("C10 states the act window: the mark and the pair rule, the steps of windows.create, the act tab's scope, the exclusions, windows.get, what still reaches the relay, the end and the limits", () => {
  const part = C10.slice(C10.indexOf("**The act window (board ab-v16.97.3).**"), C10.indexOf("**Removals and the last window (board ab-v16.41).**"));
  assert.ok(part.length > 1000, "C10 has the part");
  for (const s of [
    "The receiver's manifest has `\"incognito\": \"spanning\"`, Chrome's default for an extension, written out",
    "asks Chrome whether it allows the receiver in incognito (`chrome.extension.isAllowedIncognitoAccess`, its first chrome call): else `not allowed in incognito`, and no window opens",
    "ends a left job window, as `job_end` does (C4; the job window, below): when a tab of it stays open, or its download guard's read or cancel fails, `another private window is open`. Then it ends a left act, as `act_end` does (C4)",
    "When a tab of it stays open: `another private window is open`; when its rules do not go: `rules not removed` (review-ce44 N6);",
    "while any incognito tab is open (for example one that the operator opened in the live view; all incognito windows of a profile share one context), `another private window is open`, and no window opens",
    "keeps the window as an act window, with the key `act:<windowId>` in the copy",
    "When the rule update or the key's write fails, the act ends and the op answers the error. When a link change comes during the op, the act ends too.",
    "No connection sees it: `bridge.tabScopes` leaves it out, no `bridge.tabScope` names it, and the copy holds no key `tab:<id>` for it, so a worker that starts again gives it no scope.",
    "The act's caller hides it and its window from every client (agent-browser C11).",
    "A popup of an act tab, and the added tab of its `tabs.onReplaced`, is an act tab too, with its scope and no `bridge.tabScope`",
    "Such a tab joins the act's rules A, B, D and E (C5) before its scope rule, and the copy gets its key `acttab:<id>` (no key `tab:<id>`), so a worker that starts again closes it.",
    "The eager attach skips every incognito tab but a job tab (the hold, above), so only the act's caller attaches the act tab.",
    "`windows.get` of an act window answers as for any window.",
    "No op moves, resizes, selects, closes or fills an act tab or an act window: `tabs.update` and `tabs.remove` of an act tab, and a client's `Page.close` on its own session, get `not an agent tab`; `windows.update` of an act window or of an act popup's window, and a `tabs.create` with its `windowId`, get `not an agent window` (the tab checks, above). Only `act_end` closes an act tab.",
    "Every other incognito tab (no act tab, no fetch tab and no job tab: the fetch window and the job window, below) is no agent tab (review-ce44 B1).",
    "It gets no scope and no operator mark, so it fails closed: no rule allows it, and static rule 1 blocks its main frames (C5).",
    "The eager attach skips it; `debugger.attach`, `tabs.update` and `tabs.remove` of it, and a `Page.close` on its own session, get `not an agent tab`, with no attach for a close; `windows.update` of its window and a `tabs.create` into its window get `not an agent window`; `downloads.search` leaves its downloads out, and `downloads.cancel` of one gets `not an agent download`; C5's guard sends it no `about:blank` and no `blocked`, also before the map knows it (the guard reads the tab: C5, `blocked`); and C5's closing rule and sweep never close it.",
    "A client's tab never goes into an incognito window (review-ce44 N9).",
    "A `tabs.create` with no `windowId` while an incognito tab is open opens in a window of the default context: the receiver reads the windows (`windows.getAll` with `{\"windowTypes\":[\"normal\"]}`) and gives the focused one that is not incognito, else the last one, as `windowId`.",
    "With no incognito tab open, Chrome gets the call as it came.",
    "it closes (in the removal queue, by the receiver's close), and the op answers `not an agent window`.",
    "The act's caller opens the act window with `focused` `false`.",
    "What the receiver still gives the relay of an incognito tab (the act tab and every other one; review-ce44 N4), so that the act's caller keeps each of them from every client: the events `tabs.onCreated`, `tabs.onUpdated` (its URL and its title), `tabs.onRemoved`, `tabs.onReplaced`, `webNavigation.onCreatedNavigationTarget`, `webNavigation.onErrorOccurred`, and `downloads.onCreated` and `downloads.onChanged` of its downloads; the answers of `tabs.get`, `tabs.query`, `windows.get` (with `populate`, its tabs) and `debugger.getTargets`; and for an act tab that the act's own session attached, its `debugger.onEvent` and `debugger.onDetach` events, which carry the page and the typed values.",
    "The receiver cannot tell the act's own requests from a client's: the act's caller is the layer that hides them.",
    "The receiver also ends the act itself at each disconnect and each new daemon connection",
    "At the worker's start the act's rules of the worker before it stay (C5; review-ce44 N1) until the receiver has closed every incognito tab that is open (the start's sweep, below); then they go.",
    "While no act window, act tab or act rule is there, a link change makes no chrome call for the act.",
    "The limits, stated plainly. The start's sweep runs only when an act's rules are or may be in force or the copy names an act.",
    "A worker that stopped during an act before its `act_rules` (no rule yet, so no typed key yet), when the start's read of the copy then fails, leaves the act's tabs open in no scope, with no rule of the act; the next act window then gets `another private window is open` until someone closes them, and a later read of the copy closes them at the next link change.",
    "A program of the user with the display's X authority can still reach the act window (the design's same-uid limit).",
  ]) assert.ok(says(part, s), `C10 says: ${s}`);
  for (const s of [
    "`mark` (`windows.create`): the string `act`, the mark of an act window",
    "The pair rule of `windows.create`: `incognito` comes only with a mark, and a mark only with `incognito` `true`; else `bad args`.",
    "2. The args: their count, then the kind of each arg, then the pair rule of `windows.create` (below); else `bad args`.",
    "`debugger.attach` of an incognito tab that is no act tab, no fetch tab (the fetch window, below) and no job tab (the job window, below) gets `not an agent tab`",
    "`tabs.update` and `tabs.remove` of any incognito tab (an act tab, a fetch tab, a job tab, and the operator's own; `tabs.remove` of a job popup excepted: the job window, below) get `not an agent tab`, with no attach for a close and no change of the tab",
    "A client's `Page.close` on the own session of an incognito tab gets `not an agent tab` too: only `act_end` (C4) closes an act tab, only `fetch_end` a fetch tab, and only `job_end` the first tab of a job window (a job popup closes as an agent tab: the job window, below).",
    "for any other window the receiver reads the window first (`windows.get`), and an incognito window (an act popup's, the operator's) gets `not an agent window` too, with no `windows.update` and no `tabs.create`.",
    "a tab of no scope, a marked tab and an act tab (the act window, below) are not in it.",
    "It skips every incognito tab but a job tab (the act window, below): only the act's own `debugger.attach` attaches the act tab.",
    "An incognito tab gets no mark (the act window, below).",
    "5. ends the act of the stored sign-ins (the act window, below; board ab-v16.97.3)",
    "At the worker's start it closes every incognito tab while the act's rules still hold, and then removes the rules (the act window, below: the start's sweep).",
    "An incognito tab never counts as a tab that stays (the act window closes at the act's end), and the `about:blank` tab never goes into an incognito window",
    "and so does the act's read of its own store (C4, `act_cookies`).",
  ]) assert.ok(says(C10, s), `C10 says: ${s}`);
  // The op-table rows and the bridge.tabScope row.
  const ops = table(C10, "| Op | Args | Result | Default wait | What the receiver does |");
  assert.ok(says(ops.get("windows.get")[3], "`chrome.windows.get`. Also of an act window (the act window, below)."), "windows.get row");
  assert.ok(says(ops.get("windows.update")[3], "`chrome.windows.update`, after `chrome.windows.get` of the window. An incognito window gets `not an agent window` (the act window, below)."), "windows.update row");
  assert.ok(says(ops.get("windows.create")[3], "With the mark `act` and `incognito` `true` (the pair rule): the act window (below)."), "windows.create row");
  assert.ok(says(ops.get("tabs.create")[3], "The `windowId` of an incognito window gets `not an agent window`, and opens no tab; with no `windowId` while an incognito tab is open, the tab opens in a window of the default context; a tab that Chrome still opens in an incognito window closes, and the op answers `not an agent window` (the act window, below)."), "tabs.create row");
  assert.ok(says(ops.get("tabs.update")[3], "`chrome.tabs.update`, after `chrome.tabs.get` of the tab. An incognito tab gets `not an agent tab` (the act window, below)."), "tabs.update row");
  assert.ok(says(ops.get("downloads.search")[3], "`chrome.downloads.search`, with each download of an incognito tab left out (the act window, below), except while a job tab is open and no act tab and no fetch tab is (the job window, below)."), "downloads.search row");
  assert.ok(says(ops.get("downloads.cancel")[3], "`chrome.downloads.cancel`, after `chrome.downloads.search` of it. A download of an incognito tab gets `not an agent download` (the act window, below), except while a job tab is open and no act tab and no fetch tab is (the job window, below)."), "downloads.cancel row");
  assert.ok(says(ops.get("tabs.remove")[3], "An incognito tab gets `not an agent tab` (the act window, below)."), "tabs.remove row");
  assert.ok(says(ops.get("debugger.sendCommand")[3], "on an incognito tab it gets `not an agent tab` (the act window, below)."), "debugger.sendCommand row");
  const evs = table(C10, "| Event | Fields | When |");
  assert.ok(says(evs.get("bridge.tabScope")[1], "Never for an act tab (the act window, below)."), "bridge.tabScope row");
  for (const e of actV.errors.bridge) assert.ok(says(C10, "`" + e + "`") && says(C10, "The receiver's error texts:") && C10.includes(e), `C10 names ${e}`);
  assert.ok(says(C10, "`not an agent window`, `not an agent download`, `not allowed in incognito` and `another private window is open` (the act window, below)"), "the error list");
  // The old wordings are gone.
  for (const s of ["closed to every site", "No op moves, resizes or fills an act window:", "So the act's caller opens the act window with `focused` `false`.", "C5's guard never sends it to `about:blank` and sends no `blocked` for it", "the receiver knows only the act windows and act tabs of the copy"]) assert.ok(!says(C10, s), `C10 no longer says: ${s}`);
});

test("each act window vector has C10's shape: its request fits the args, its error is a C10 text, and its window is incognito with one tab", () => {
  const o = opByName.get("windows.create");
  assert.ok(argsFit(o, actV.actWindow.req.args));
  assert.deepEqual(actV.actWindow.chrome, ["windows.create", [actV.actWindow.req.args[0]]], "the scope and the mark stay in the receiver");
  const win = actV.actWindow.res.data;
  assert.equal(win.incognito, true);
  assert.equal(win.tabs.length, 1);
  assert.equal(win.tabs[0].incognito, true);
  assert.deepEqual(actV.actWindow.copy, { ["act:" + win.id]: true });
  assert.deepEqual(actV.windowGet.req.args, [win.id]);
  for (const v of actV.windowErrors) {
    assert.ok(says(C10, "`" + v.error + "`"), `${v.req.id}: C10 names ${v.error}`);
    const op = opByName.get(v.req.op);
    if (v.error === "bad args") assert.ok(!argsFit(op, v.req.args), `${v.req.id}: breaks an arg rule`);
    else assert.ok(argsFit(op, v.req.args), `${v.req.id}: only a later check fails`);
  }
  for (const v of actV.badCookies) assert.ok(v.error === "bad request" ? !isHost(v.req.domain) : isHost(v.req.domain), v.req.id);
  assert.ok(isHost(actV.cookiesReq.domain));
  for (const c of actV.cookiesRes.data.cookies) assert.ok(String(c.value).startsWith("test-"), "a made-up test value");
});

test("review-ce44b and the daemon lead's P1: C5 and C10 state R1's item, the exact join, R2's reads and the relay's URLs, the downloads, the start's sweep, and the four parts that the re-check names", () => {
  for (const s of [
    // R1.
    "- a top-level request of an act tab, by any method, to a subdomain, another scheme or another port of a host of S that the scope's list covers (no rule but B matches a main frame, and B excludes the hosts of S with their subdomains; review-ce44b R1);",
    // The four parts.
    "`excludedRequestDomains` S: each request whose initiator is a host of S: the requests of the site's service workers and shared workers, which no tab rule matches, and those of a new popup before it joins T (an `about:blank` popup has its opener's origin).",
    "So its first navigation that makes a network request, which static rule 1 blocks until its scope rule is in force (C10, the retry), comes after both.",
    "A navigation that makes no request (an `about:blank` document that its opener writes, a `blob:` URL, a page that a service worker answers), and each request that its opener's page makes in it before its join, are not held: rule C stops them only when the opener's page is on a host of S (review-ce44b).",
    "a sign-in often ends with a redirect to another host of the site, whose initiator is a host of S,",
    "a top-level request of an act tab by another method than GET (a form or a script that posts to another site after the form check, also a form that posts into a popup).",
    // R2.
    "The relay's events and reads of the tab still carry its URL (C10, the act window: what the receiver still gives the relay).",
    "For a tab that it does not know (no entry, no mark, no orphan membership, not the restore tab), the guard reads the tab (`tabs.get`) before it acts and before a notice goes, and skips it when it is incognito and no act tab: so a tab whose navigation starts before its `tabs.onCreated` (a tab that Chrome creates with its URL, for example \"Open link in incognito window\"), and an incognito tab from before a start whose read failed or came late, get no `about:blank` and no `blocked` either (review-ce44b R2).",
    "A read that fails acts as before.",
  ]) assert.ok(says(C5, s), `C5 says: ${s}`);
  for (const s of [
    "for a tab that the map knows with no chrome call; else `tabs.update` reads the tab first (`tabs.get`; a read that fails goes on), and `tabs.remove` refuses it from its item's own read of the tabs (review-ce44b R2); `tabs.remove` also checks the map again when its item starts.",
    "`downloads.search` leaves each download of an incognito tab (`incognito` `true`) out of its answer, and `downloads.cancel` of one gets `not an agent download`, with no cancel (it reads the download first with `downloads.search`), except a job's download while a job tab is open and no act tab and no fetch tab is (the job window, below).",
    "So the URL and the title of the operator's incognito pages reach the relay in these events and reads, as for every tab; only the receiver's own notices (`blocked`) never name their host (C5).",
    // P1.
    "The start's sweep (the daemon lead's P1). At the worker's start, when the act's rules are or may be in force (the start found ids 10 to 77, or its removal of the session rules failed or came late) or the copy names an act window or an act tab, the receiver closes every incognito tab that is open, in one item of the removal queue (the receiver's close), and only then removes the act's rules.",
    "While an act runs, every incognito tab belongs to it, because no act window opens while another private window is open; so an act tab whose key had not reached the copy closes too, and so does a private window that the operator opened during an act's seconds.",
    "This holds also when the read of the copy fails or comes after `RESTORE_MAX_MS`.",
    "When a tab does not close, the act's rules stay (fail closed), and the next link change or act window tries again, with the same rule (every incognito tab but a fetch tab or a job tab of this worker and a popup of one: review-46 N3), until one end succeeds.",
  ]) assert.ok(says(C10, s), `C10 says: ${s}`);
  assert.ok(C10.includes("`not an agent download`"), "the error text");
});


// ---- the merge guard's floor (C5, C10; board ab-v16.99; agent-browser C11, the merge guard) ----
// C5's item holds exactly these sentences (board ab-v16.100 adds rule 89 and changes what it does not stop); C10's op row, its kind and the changed row of debugger.detach (old, then new).
const FLOOR_OLD = ["What it does not stop, stated plainly: a write of a guarded tab (agent-browser's model judges those); a write of an operator's marked tab or of an act tab; a request to a host that is not guarded; a message on a WebSocket; and a write in the moment after Chrome's own detach, before the floor is written again."];
const FLOOR_ITEMS = [
  "The merge guard's floor (board ab-v16.99; agent-browser C11, the merge guard; the operator's rule of 2026-11-12: no agent merges a PR of agentwatch's issue triage): session rule id 9, priority 6, `{\"type\":\"block\"}`, `requestDomains` = the guarded hosts, `excludedRequestMethods` `[\"get\",\"head\",\"options\"]`, `resourceTypes` every resource type (the main frame among them), and `excludedTabIds` = the guarded tabs, the marked tabs and the act tabs (no `excludedTabIds` while none is). It blocks each write (a request whose method is not `GET`, `HEAD` or `OPTIONS`) to a guarded host or its subdomains from every other tab, and from each request with no tab (a shared worker, a service worker). The guarded hosts are GitHub's, `github.com`, always, and the hosts that `bridge.mergeGuard` adds (C10). The guarded tabs are the tabs of the last `bridge.mergeGuard` that are bridge tabs: the tabs where agent-browser's model judges each request itself with its own `Fetch`. A fetch tab is never a guarded tab (C10, the fetch window): the receiver leaves it out of `bridge.mergeGuard`'s tabs and out of `excludedTabIds`, so the floor blocks every write to a guarded host from the fetch window (the PageFetch design, section 5.3). Its priority is above every allow rule (the scope rules' 2, the import's rules' 2, rule 8's 2, the act's rules' 5), so no allow rule lets a write through.",
  "Rule 89, the floor's initiator rule (board ab-v16.100; review-125b): session rule id 89, priority 6, `{\"type\":\"block\"}`, `requestDomains` = the guarded hosts, `excludedRequestMethods` `[\"get\",\"head\",\"options\"]`, `excludedResourceTypes` `[\"main_frame\"]`, `excludedInitiatorDomains` = the guarded hosts, and `excludedTabIds` = the marked tabs and the act tabs (no `excludedTabIds` while none is). It blocks each write to a guarded host or its subdomains that is not a top-level request and whose initiator is not a guarded host or its subdomain, in every tab but the marked tabs and the act tabs: the guarded tabs too, and a fetch tab, which it never leaves out. So in a guarded tab, a write to a guarded host from a page or a frame of any other host (its subresources, its form posts into a frame, the requests of its dedicated workers) is blocked, also from a frame that the client's auto-attach does not bring, which has no session in the tab (agent-browser C11, the merge guard). A write of a page or a frame of a guarded host passes it, as before, and so does each top-level request (resource type `main_frame`).",
  "A request with no initiator counts as one of another site: Chromium gives it an opaque origin (`RequestParams` in `extensions/browser/api/declarative_net_request/request_params.cc`), and an opaque origin matches only a rule with no `initiatorDomains` (`DoesOriginMatchInitiatorDomainList` in `components/url_pattern_index/url_pattern_index.cc`; read in Chromium's source of 2026-11-16, not measured; the API's text for `excludedInitiatorDomains` names no case with no initiator). An opaque initiator (a sandboxed frame, a `data:` frame) counts the same. So rule 89 leaves out the main frame: a typed navigation, a top-level form post of the user and every other top-level request of a guarded tab stay where rule 9 leaves them, and agent-browser's model judges them with its own `Fetch` (the tab's own session always holds its main frame).",
  "The receiver writes rules 9 and 89 together, in one `updateSessionRules` call, each time that it writes the floor (below).",
  "GitHub's own pages pass rule 89: DNR matches the initiator, the origin of the document that starts the request (not the host of its script), and each entry of `excludedInitiatorDomains` also excludes its subdomains, so a page or a frame of `github.com` or of a subdomain is never another site. This comes from the guarded hosts and the API's text, not from a real GitHub page. The side effect, stated plainly: in a guarded tab, a write to a guarded host from a document of another host is blocked also when that document is GitHub's own (for example a frame of GitHub's on a host outside the guarded hosts), and so is such a write from an opaque initiator.",
  "The shared vectors: `floor` in `test/vectors/bridge.json` (the floor's rules for one state, and requests that they block or pass).",
  "The receiver writes it at its worker's start, in the same `updateSessionRules` call that removes the session rules of a worker before it (with no guarded tab), so a worker that starts again leaves no moment without it; when that removal fails or has not ended in time, it writes the floor in a call of its own.",
  "It writes it again in the receiver's one chain of rule changes, when it changes: at each `bridge.mergeGuard`, at each change of the marks, and when the act's rules come, change or go (the act tabs leave the floor: the act's sign-in posts to its site, and the act's own guard judges it), and when the fetch window's rules come, change or go.",
  "A tab leaves the guarded tabs before its debugger goes: at the bridge's `debugger.detach` the receiver writes the floor first, then detaches (Chrome lets a paused request go at a detach); at a link change and at the worker's start every tab leaves them before any detach. After Chrome's own detach (`chrome.debugger.onDetach`) the tab leaves them too, a moment after the detach.",
  "What it does not stop, stated plainly: in a guarded tab, a top-level write and a write whose initiator is a guarded host (agent-browser's model judges those; a frame of a guarded host in a page of another host that the client's auto-attach does not bring has no session in the tab, and no layer of the guard judges its writes); a write of an operator's marked tab or of an act tab; a request to a host that is not guarded; a message on a WebSocket; and a write in the moment after Chrome's own detach, before the floor is written again."
];
test("C5 states the merge guard's floor, sentence by sentence, before the rule on how the changes run", () => {
  for (const s of FLOOR_ITEMS) assert.ok(says(C5, s), `C5 says: ${s.slice(0, 120)}`);
  const at = flat(C5).indexOf(flat(FLOOR_ITEMS[0]));
  assert.ok(at > 0 && at < flat(C5).indexOf("Each change is one `updateSessionRules` call, and the changes run one after the other"));
  assert.ok(!/\/home\//.test(FLOOR_ITEMS.join(" ")), "no box path");
  for (const s of FLOOR_OLD) assert.ok(!says(C5, s), `the old text is gone: ${s.slice(0, 80)}`);
  // Rule 89's sentences come right after rule 9's, before the floor's life.
  const ats = FLOOR_ITEMS.map((s) => flat(C5).indexOf(flat(s)));
  assert.deepEqual([...ats].sort((x, y) => x - y), ats, "in this order");
});

const FLOOR_C10 = [
  { old: "| `debugger.detach` | `[tabId]` | `null` | `WAIT_DEFAULT_MS` | Releases a hold of the tab, then `chrome.debugger.detach({tabId})`. A tab that is not a bridge tab also answers `null`. |",
    text: "| `debugger.detach` | `[tabId]` | `null` | `WAIT_DEFAULT_MS` | Takes the tab out of the merge guard's guarded tabs and writes the floor (C5, the merge guard's floor), releases a hold of the tab, then `chrome.debugger.detach({tabId})`. A tab that is not a bridge tab also answers `null`. |" },
  { old: "(a new row after the row of bridge.tabScopes)",
    text: "| `bridge.mergeGuard` | `[guard]` | `null` | `WAIT_DEFAULT_MS` | The receiver's own op (board ab-v16.99): the merge guard's floor (C5). `guard` gives the hosts that the floor adds to GitHub's and the tabs where agent-browser's model guards each request itself, a full replace of both; of the tabs only the bridge tabs that are no fetch tab count (C5, the fetch window's rules). It answers `null` when the floor rule is in force. agent-browser's model sends it at each link up and after each tab that it guards. |" },
  { old: "(a new kind before the kind contentDetails)",
    text: "- `mergeGuard` (`bridge.mergeGuard`, board ab-v16.99): exactly `hosts` and `tabs`. `hosts` is a list of at most 16 hosts, each a normalized C5 entry. `tabs` is a list of at most 1024 ids." },
];
test("C10 states the op bridge.mergeGuard, its kind, and the floor at debugger.detach: each new text exactly, and no old text", () => {
  for (const e of FLOOR_C10) {
    assert.ok(says(C10, e.text), e.text.slice(0, 100));
    if (!e.old.startsWith("(a new ")) assert.ok(!says(C10, e.old), `the old text is gone: ${e.old.slice(0, 80)}`);
  }
});

test("the receiver's floor is the code's: rules 9 and 89, priority 6, GitHub's host, the free methods, rule 89's conditions, the vectors, the limits of bridge.mergeGuard", async () => {
  const { FLOOR_RULE_ID, FLOOR_INITIATOR_RULE_ID, FLOOR_PRIORITY, FLOOR_HOSTS, FLOOR_FREE_METHODS, floorInitiatorRule } = await import("../agent/dnr.js");
  const { MAX_GUARD_HOSTS, MAX_GUARD_TABS } = await import("../agent/bridge.js");
  const c5 = flat(C5);
  assert.ok(c5.includes(`session rule id ${FLOOR_RULE_ID}, priority ${FLOOR_PRIORITY}, \`{"type":"block"}\``));
  assert.ok(c5.includes(`The guarded hosts are GitHub's, \`${FLOOR_HOSTS[0]}\`, always`));
  assert.ok(c5.includes(`\`excludedRequestMethods\` \`${JSON.stringify(FLOOR_FREE_METHODS)}\``));
  assert.ok(c5.includes(`Rule ${FLOOR_INITIATOR_RULE_ID}, the floor's initiator rule (board ab-v16.100; review-125b): session rule id ${FLOOR_INITIATOR_RULE_ID}, priority ${FLOOR_PRIORITY}, \`{"type":"block"}\``));
  const r89 = floorInitiatorRule(["github.com"], []).condition;
  assert.ok(c5.includes(`\`excludedResourceTypes\` \`${JSON.stringify(r89.excludedResourceTypes)}\`, \`excludedInitiatorDomains\` = the guarded hosts`));
  assert.ok(says(C5, "`floor` in `test/vectors/bridge.json`") && bridge.floor.rules.map((r) => r.id).join() === `${FLOOR_RULE_ID},${FLOOR_INITIATOR_RULE_ID}`);
  assert.ok(flat(C10).includes(`a list of at most ${MAX_GUARD_HOSTS} hosts`) && flat(C10).includes(`a list of at most ${MAX_GUARD_TABS} ids`));
});

// ---- PageFetch's fetch window (C4, C5, C10; board ab-v16.102; agent-browser's PageFetch design, sections 5.3 and 5.4) ----

const fetchV = JSON.parse(read("test/vectors/fetch.json"));

test("C4 states PageFetch's fetch window: the feature fetch by membership, fetch_end with its order, its errors and its wait, and the vector", () => {
  const at = flat(C4).indexOf("**PageFetch's fetch window (board ab-v16.102).**");
  assert.ok(at > 0, "C4 has the part");
  const part = flat(C4).slice(at);
  for (const s of [
    "The hello's `features` holds `\"fetch\"` when the receiver has the fetch window and `fetch_end`.",
    "`features` is a list: a reader tests it for membership, never for its order or its length.",
    '`{"t":"req","id":"<id>","op":"fetch_end"}` -> `{"closed":<tabs closed>}`',
    "While a tab of the fetch is open, the fetch window's rules stay, and the answer is `fetch not closed`.",
    "Else the fetch window's rules go (C5; a call that fails answers `rules not removed`, and they stay)",
    "The order of `fetch_end` is the order of `act_end`: first the tabs, then the rules.",
    "A link change and the worker's start end the fetch window too (C10, the fetch window).",
    "while Chrome still holds the context, a new fetch window or act window answers `another private window is open` (C10, the receiver's probe), and the caller tries again on its lock (review-46 N1, review-46b B1).",
    "The shared vector: `test/vectors/fetch.json`",
  ]) assert.ok(says(part, s), `C4 says: ${s}`);
  for (const e of fetchV.errors.main) assert.ok(part.includes("`" + e + "`"), `C4 names the error ${e}`);
  assert.ok(says(C4, "The fetch's caller waits 10 s for `fetch_end`."));
  assert.ok(says(C4, "the request of PageFetch's fetch window (below): `fetch_end`; the request of the storage export (below): `export_storage`; the two requests of the triggered jobs' job window (below): `job_cookies` and `job_end`; the three requests of the session cookies (below): `session_cookies_read`, `session_cookies_set` and `cookies_remove`; and the request of the close before a stop (below): `close_all`."));
  assert.deepEqual(fetchV.features, helloV.hello.features);
  assert.ok(says(protocol, "A receiver without it answers `fetch_end` `unknown op` (channel `main`) and the mark `fetch` of `windows.create` `bad args`."));
});

test("C5 states the fetch window's rules with the code's ids, priorities, patterns and ranges, their life, the guard's skip, the floor, the limits and the measure", async () => {
  const { FETCH_RULE_ID, FETCH_BLOCK_FIRST, FETCH_BLOCK_PRIORITY, FETCH_RULE_MAX, REFUSED_ADDRESSES, fetchRules } = await import("../agent/dnr.js");
  assert.deepEqual(fetchV.rules, fetchRules([fetchV.fetchWindow.res.data.tabs[0].id]));
  assert.deepEqual([FETCH_RULE_ID, FETCH_BLOCK_FIRST, FETCH_BLOCK_PRIORITY, FETCH_RULE_MAX, REFUSED_ADDRESSES.length], [78, 79, 6, 88, 4]);
  for (const s of [
    "Rule 78, of the marked-tab rule 8's kind: priority 2, `{\"type\":\"allow\"}`, `resourceTypes` `[\"main_frame\", \"sub_frame\", \"object\"]`, `tabIds` F, no host condition.",
    "a rule with priority 6, `{\"type\":\"block\"}`, `regexFilter` P, `isUrlFilterCaseSensitive` `true`, every resource type (the main frame among them) and `tabIds` F (ids 79 to 82); and for each P the same rule with `tabIds` `[-1]`, `domainType` `\"thirdParty\"` and `excludedInitiatorDomains` `[\"localhost\",\"local\",\"internal\"]` (ids 83 to 86).",
    "IPv4 `0.0.0.0/8` (with `0.0.0.0`), `10.0.0.0/8`, `127.0.0.0/8` (loopback), `224.0.0.0/4` (multicast), `100.64.0.0/10` (carrier-grade NAT), `172.16.0.0/12`, `192.168.0.0/16` and `169.254.0.0/16` (link-local, with `169.254.169.254`);",
    "IPv6 `::` and `::1`, `fc00::/7` (unique local), `fe80::/10` (link-local) and `ff00::/8` (multicast);",
    "the IPv4-mapped form (`::ffff:0:0/96`) of each IPv4 range above;",
    "`localhost`, `local` and `internal`, and every name under them.",
    "Priority 6 is above every allow rule (the scope rules' 2, the import's rules' 2, rule 8's 2, rule 78's 2, the act's rules' 5)",
    "At the worker's start they stay (the start's removal of every session rule leaves the ids 78 to 88) until the start's end of the fetch has closed every incognito tab that is open; then that end removes them.",
    "The guard skips a fetch tab (the guard and `blocked`, below), and the merge guard's floor (rule 9, below) still blocks every write to a guarded host from it.",
    "What they do not stop, stated plainly: a name that resolves to a refused address",
    "A fetch tab of PageFetch (C10, the fetch window) has no scope, no mark and no list",
    "A fetch tab is never a guarded tab (C10, the fetch window)",
    "A fetch tab of PageFetch sends no `blocked`, and neither does one that closed or was replaced in the last `TOMBSTONE_MS` (C10, the fetch window; board ab-v16.102).",
    `each refused URL of \`test/vectors/fetch.json\` (${fetchV.refused.length}) matched a block in the fetch tab`,
    `each allowed URL (${fetchV.allowed.length}: public hosts, the edges of the ranges, and two userinfo parts that look like a refused host) matched no block`,
    "unless the initiator is `localhost`, `local`, `internal` or a name under them.",
    "The side effect that stays: while a fetch window is open, a worker whose initiator is an IP literal (for example `http://127.0.0.1:8000`) cannot reach a refused address on another site.",
    "The socket blocks (review-168 B1): rule 87, priority 6, `{\"type\":\"block\"}`, `resourceTypes` `[\"websocket\", \"webtransport\"]`, `tabIds` F: every WebSocket and WebTransport of a fetch tab, to any host; and rule 88, the same with `tabIds` `[-1]`, `domainType` `\"thirdParty\"` and `excludedInitiatorDomains` `[\"localhost\",\"local\",\"internal\"]`: each one with no tab, as rules 83 to 86 match.",
    "The side effect, stated plainly: while a fetch window is open, a service worker or a shared worker of the default context whose initiator is not a local name cannot open a WebSocket or a WebTransport to another site.",
    "The ids are 78 to 88, between the act's rules (10 to 77) and the scope rules (100 and up). They count in the 5000 session rules (11 rules)",
    "needs the end of the host (a port of digits or the path) right after the address or the name",
  ]) assert.ok(says(C5, s), `C5 says: ${s}`);
});

test("C10 states the fetch window: the mark and the pair rule, the steps of windows.create, one private window at a time, the fetch tab's state, the exclusions, the end and the vector", () => {
  for (const s of [
    "the string `fetch`, the mark of a fetch window (the fetch window, below; board ab-v16.102), or the string `job`, the mark of a job window (the job window, below).",
    "The pair rule of `windows.create`: `incognito` comes only with a mark, and a mark only with `incognito` `true`; else `bad args`.",
    "With the mark `fetch` and `incognito` `true` (the pair rule): the fetch window (below); its scope needs no list, and its tab gets no scope.",
    "Never for a fetch tab (the fetch window, below).",
    "6. ends PageFetch's fetch window (the fetch window, below; board ab-v16.102)",
    "**The fetch window (board ab-v16.102).**",
    "`windows.create` with `[createData, scope, \"fetch\"]`",
    "Then it ends a left fetch window, as `fetch_end` does (C4)",
    "On a Mac (`chrome.runtime.getPlatformInfo`; receiver 0.3.28), a fetch window whose `createData` has `state` `minimized` is minimized by the receiver right after its create, before its rules, best effort: the update and the reads of the job window's step 7 (below; at most 20 reads, 100 ms apart), and an update or a read that fails, or a window that is still not `minimized` after the last read, logs one warning and the op goes on; every other incognito window keeps the refusal of `windows.update` (`not an agent window`, the tab checks, above);",
    "One private window at a time: the act's work (its window, `act_rules`, `act_cookies` and `act_end`), the fetch's work (its window and `fetch_end`) and the job's work (its window, `job_cookies` and `job_end`: the job window, below) run one at a time, in one chain of the receiver.",
    "An act window and a fetch window never end each other: a fetch window ends only a left fetch window and a left job window, and an act window only a left act and a left job window; a job window ends only a left job window.",
    "The start's sweep of one kind leaves each tab of the other kinds that this worker opened and each popup of one, also when the sweep is still owed after a failure (review-46 N3).",
    "then probes the off-the-record profile, as the act window's step 4 does: while Chrome still holds it, or the probe fails with another error than `Invalid cookie store id: \"1\".`, `another private window is open` too (review-46 N1, review-46b B1);",
    "then probes the off-the-record profile (`cookies.getAll({storeId: \"1\"})`, review-46 N1 and review-46b B1).",
    "Exactly Chrome's error `Invalid cookie store id: \"1\".` means that no such profile exists, and the receiver goes on.",
    "Any other error also answers `another private window is open` (fail closed).",
    "`cookies.getAllCookieStores` cannot see such a profile, because it lists a store only while the store has an open tab;",
    "- A download of a fetch window is cancelled by the receiver (review-168 B2): at each `downloads.onCreated` of an incognito download (`incognito` `true`) while a fetch window, a fetch tab or the fetch window's rules are there, the receiver calls `downloads.cancel` for it itself.",
    // re-check 46C note 3 (receiver 0.3.14).
    "The one exception (re-check 46C note 3, receiver 0.3.14): while an act tab is open and no fetch tab is, the receiver cancels none.",
    "The second exception (the job window, below): while a job tab is open and no fetch tab is, the receiver cancels none either.",
    "so such a download is the act's or the operator's; the fetch window's rules are then left ones, for example those of a `fetch_end` that answered `rules not removed`, or of a link change's or a start's end that did not remove them.",
    "A private window that the operator opens while a fetch tab is open shares the fetch's context, and the receiver cancels its downloads too.",
    "While only the fetch window's rules are left (no fetch tab is open), such a window has a context of its own once Chrome has dropped the fetch's, but the receiver still cancels its downloads until the rules go, except while an act tab is open (the exception, above).",
    "`downloads.cancel` does nothing to a download that is complete, so its file stays.",
    "The fetch tab has no scope, no operator mark and no key `tab:<id>`.",
    "Only `fetch_end` closes a fetch tab.",
    "The vector: `test/vectors/fetch.json`, with C4's `fetch_end` and C5's rules.",
  ]) assert.ok(says(C10, s), `C10 says: ${s}`);
  for (const e of fetchV.errors.bridge) assert.ok(C10.includes("`" + e + "`"), `C10 names the error ${e}`);
  for (const v of fetchV.windowErrors) assert.ok(fetchV.errors.bridge.includes(v.error), v.req.id);
  // The vector's window request fits C10's kinds and the pair rule.
  const req = fetchV.fetchWindow.req;
  assert.deepEqual([req.op, req.args.length, req.args[0].incognito, req.args[2]], ["windows.create", 3, true, "fetch"]);
  assert.ok(argsFit(opByName.get("windows.create"), req.args));
  assert.ok(!argsFit(opByName.get("windows.create"), [{ url: "about:blank" }, "my-repo", "fetch"]), "the pair rule: the mark fetch only with incognito");
});

// ---- the triggered jobs' job window (C4, C5, C10; agent-browser's design note
// docs/superpowers/specs/2026-12-08-job-private-window-design.md) ----

const jobV = JSON.parse(read("test/vectors/job.json"));

test("C4 states the triggered jobs' job window: the feature job, job_cookies with pay_cookies_copy's rules, job_end with its download guard and its errors, the order at the job's end, the waits and the vector", () => {
  const all = flat(C4);
  const at = all.indexOf("**The triggered jobs' job window.**");
  assert.ok(at > 0, "C4 has the part");
  const part = all.slice(at, all.indexOf("**The blanket profile", at));
  for (const s of [
    "Two requests of channel `main` serve it. Only the job's caller sends them: from stage 3, on a box whose switch is on, agent-browser's service. The daemon never sends them.",
    "The hello's `features` holds `\"job\"` when the receiver has the job window (the mark `job` of `windows.create`), `job_cookies`, `job_end`, the downloads ops on a job's items and `downloads.erase` (C10).",
    '`{"t":"req","id":"<id>","op":"job_cookies","tab":<job tab>,"domain":"<site>"}` -> `{"count":<cookies written>}`.',
    "It has `pay_cookies_copy`'s rules (above) for a job tab.",
    "This is the second narrow exception to review-ce44 N10, for a job: the answer holds the count only, never a name or a value, and no log line holds one.",
    "No request copies a cookie of a job's store back into the default context.",
    '`{"t":"req","id":"<id>","op":"job_end"}` -> `{"closed":<tabs closed>}`.',
    "the receiver first reads the downloads in progress (`downloads.search` with `{\"state\":\"in_progress\"}`) and cancels each incognito one (`downloads.cancel`): the download guard.",
    "A read or a cancel that fails answers `job not closed`, and no tab closes.",
    "While a tab of the job is open, the answer is `job not closed`.",
    "With no job window, the answer is `{\"closed\":0}`, and no download is cancelled.",
    "So the job's caller ends the capture, cancels each unfinished download of the job's tabs and ends its handling of each download of the job's tabs first, and only then sends `job_end`",
    "A job window that a failed `job_end` left ends at the next act window's, fetch window's or job window's open (C10, the job window); while a tab of it stays open, or its download guard's read or cancel fails, that open answers `another private window is open`.",
    "Then a domain that the job tab's list (its scope's list: the kind's sites; C5) does not cover gets `bad request` too, with no read of a store",
    "on a Mac with no window rule, C10, the job window",
    "The operator's sign-in send (`import`, C6) stays outside the one chain of private windows (C10, the fetch window: one private window at a time), also on the service's path from stage 3: the receiver opens no private window for it, it writes the default context only, its step 1 leaves every incognito tab open (a job tab too), and its step 2 never puts the restore tab into an incognito window.",
    "`job_cookies` and `job_end` wait behind an import that runs (at most 115 s), as the act's requests do.",
    "The job's caller waits only 10 s: on the service's path from stage 3 it sends no `job_cookies` and no `job_end` while its own import to that Chrome runs, and its wait starts at the import's end (agent-browser C13).",
    "A link change and the worker's start end the job window too (C10, the job window).",
    "The shared vector: `test/vectors/job.json`",
  ]) assert.ok(says(part, s), `C4 says: ${s}`);
  for (const e of jobV.errors.main) assert.ok(part.includes("`" + e + "`"), `C4 names the error ${e}`);
  assert.ok(says(C4, "The job's caller waits 10 s for `job_cookies` and for each `job_end`."));
  assert.deepEqual(jobV.features, helloV.hello.features);
  assert.ok(typeof helloV.jobNote === "string" && helloV.jobNote.includes("job"), "hello.json names the feature job");
  assert.ok(says(protocol, "A receiver without it answers `job_cookies` and `job_end` `unknown op` (channel `main`), `downloads.erase` `unknown op`, and the mark `job` of `windows.create` `bad args`."));
  // The vector's requests and answers have the text's shapes.
  assert.deepEqual(Object.keys(jobV.cookiesReq).sort(), ["domain", "id", "op", "t", "tab"]);
  assert.deepEqual(Object.keys(jobV.cookiesRes.data), ["count"]);
  assert.deepEqual(Object.keys(jobV.endReq).sort(), ["id", "op", "t"]);
  assert.deepEqual(Object.keys(jobV.endRes.data), ["closed"]);
  for (const v of jobV.badCookies) assert.ok(jobV.errors.main.includes(v.error), v.req.id);
});

test("C5 states the job tab: its scope's list and scope rule, the guard and blocked as for an agent tab, and no close by the closing rule or the sweep", () => {
  for (const s of [
    "A job tab of the triggered jobs (C10, the job window) is a tab of its job's scope, as an agent tab of the default context is: its list is its scope's list (the kind's sites), its scope rule and the guard hold for it, and no rule of the act or of the fetch window names it (no rule 78); the closing rule and the sweep never close it (a popup of a job tab whose scope has no list excepted: it joins the orphan set; C10, the job window).",
    "So it never closes a job tab either (C10, the job window).",
    "A job tab is a tab of its scope too, but the sweep never closes it (a popup of a job tab whose scope has no list excepted: it joins the orphan set; C10, the job window); while its scope has no list, no rule allows its main frames.",
    "A job tab of the triggered jobs sends `blocked` with its job's scope, and the guard sends it to `about:blank`, as an agent tab of the default context (C10, the job window): its covered set is its scope's list.",
  ]) assert.ok(says(C5, s), `C5 says: ${s}`);
});

test("C10 states the job window: the mark and the pair rule, the steps of windows.create, the job tab as an agent tab, its eager attach, the exclusions, the downloads ops, downloads.erase, the end, the limits and the vector", () => {
  const all = flat(C10);
  const at = all.indexOf("**The job window.**");
  assert.ok(at > 0, "C10 has the part");
  const part = all.slice(at, all.indexOf("**Removals and the last window", at));
  for (const s of [
    "`windows.create` with `[createData, scope, \"job\"]`, where `createData` has `url` `about:blank` and `incognito` `true` (the pair rule, above); on Linux also `focused` `false`; on a Mac also `state` `minimized`, with `focused` `false` or with no `focused` (agent-browser C11, the job window on the Mac;",
    "The receiver gives Chrome `createData` as it came.",
    "1. checks the scope: `no list for this scope`, as for any new window;",
    "2. asks Chrome whether it allows the receiver in incognito (`chrome.extension.isAllowedIncognitoAccess`, its first chrome call): else `not allowed in incognito`, and no window opens;",
    "3. ends a left job window, as `job_end` does (C4)",
    "It never ends an act or a fetch window;",
    "4. reads every tab and probes the off-the-record profile, as the act window's step 4 does",
    "6. keeps the window as a job window, with the key `job:<windowId>` in the copy",
    "The job tab is an agent tab of the job's scope in a private window.",
    "The copy holds no key `tab:<id>` for it: a worker that starts again closes it (below).",
    "The copy gets its key `jobtab:<id>` (no key `tab:<id>`), so a worker that starts again closes it.",
    "The op's last check keeps only a job tab: any other such tab is detached, and its `tabs.onCreated` has `\"attached\":false`.",
    "Only `job_end` closes the first tab, and with it the job window.",
    "A job popup, also one in the job window, closes by `tabs.remove` or by a client's `Page.close` on its own session, as an agent tab does: the job closes a popup whose `Fetch` or auto-attach failed (agent-browser C13).",
    "While a job tab is open and no act tab and no fetch tab is, `downloads.search` gives the incognito items too, and `downloads.cancel` takes them",
    "an incognito item gets `not an agent download`, and an item in progress gets `download in progress` (Chrome's erase would cancel it).",
    "Else it calls `chrome.downloads.erase({\"id\":<downloadId>})` and answers Chrome's list of the erased ids. An id of no item answers `[]`, with no call of Chrome's erase.",
    "When a tab of it stays open, or the download guard's read or cancel fails: `another private window is open`.",
    "5. writes the key `job:opening` into the copy (a write that fails answers its error, and no window opens), then calls `chrome.windows.create(createData)`.",
    "The key `job:opening` leaves the copy when the op ends.",
    "The receiver also ends the job window itself, the same way and with the same download guard, at each disconnect and each new daemon connection (\"What stops a handler\", above), as it ends the act",
    "At the worker's start, when the copy names a job window, a job tab or `job:opening` (a worker that stopped during a job window's open), or when the start's read of the copy (or of the tabs) fails or comes after `RESTORE_MAX_MS`, the receiver closes every incognito tab that is open, with the download guard first",
    "A later read of the copy that names `job:opening` makes the next end close every incognito tab too.",
    "So no job window stays that the receiver does not know.",
    "Only the service's one-time erase (agent-browser C13), from stage 3, sends it. The relay maps no client's command to it, and the daemon never sends it. Chrome's erase removes the item and its history rows, and the file stays.",
    "The job window needs no new permission: its calls use `cookies`, `downloads` and `tabs`, which the manifest has, and `windows`, which needs none; the manifest's `\"incognito\": \"spanning\"` stays.",
    "No window rule on a Mac. On a Mac (`chrome.runtime.getPlatformInfo` gives `os` `mac`, read once; a read that fails counts as no Mac), each item of the removal queue whose tabs are a job's (`job_end` and each other end of the job window, and the close of a job popup by `tabs.remove` or by a client's `Page.close`) has no window rule (removals and the last window, below)",
    "On Linux the rule stays: Chrome ends with its last window",
    "The design's Mac measurement (its build step 3) records this case too: at the job window's close no window comes, and Chrome keeps running with none.",
    "A private window that the operator opens while a job window is open shares the job's private context: it has the sign-in cookies that `job_cookies` copied, and the job's own session can read its cookies and storage.",
    "Its downloads are the job's for the receiver: `downloads.search` gives them to the relay, `downloads.cancel` takes them, and the download guard cancels each of them that is in progress at the job's end.",
    "A download that starts after the guard's read and before the last tab's close is not cancelled: Chrome can then ask whether to cancel it, and on a Mac that dialog comes on the operator's screen while the window stays (the design, section 3).",
    "(every incognito tab but an act tab or a fetch tab of this worker and a popup of one: review-46 N3)",
    "While no job window, job tab or such state is there, a link change makes no chrome call for the job.",
    "The vector: `test/vectors/job.json`, with C4's `job_cookies` and `job_end`, the downloads ops on a job's items and `downloads.erase`.",
  ]) assert.ok(says(part, s), `C10 says: ${s}`);
  for (const s of [
    "With the mark `job` and `incognito` `true` (the pair rule): the job window (below); its tab gets the scope.",
    "A job tab is in it, with its job's scope (the job window, below).",
    "7. ends the triggered jobs' job window (the job window, below)",
    "It skips every incognito tab but a job tab (the act window, below)",
    "`download in progress` (`downloads.erase`: the job window, below)",
    "The job window (below) answers the act window's texts.",
  ]) assert.ok(says(C10, s), `C10 says: ${s}`);
  for (const e of jobV.errors.bridge) assert.ok(C10.includes("`" + e + "`"), `C10 names the error ${e}`);
  for (const v of [...jobV.windowErrors, ...jobV.eraseErrors]) assert.ok(v.error === "bad args" || jobV.errors.bridge.includes(v.error), v.req.id);
  const ops = table(C10, "| Op | Args | Result | Default wait | What the receiver does |");
  assert.deepEqual(ops.get("downloads.erase").slice(0, 3), ["`[downloadId]`", "`[downloadId]`", "`WAIT_DEFAULT_MS`"]);
  assert.ok(says(ops.get("tabs.remove")[3], "A job popup closes as an agent tab does (the job window, below)."), "tabs.remove row");
  assert.ok(says(ops.get("debugger.sendCommand")[3], "A job popup closes as an agent tab does (the job window, below)."), "debugger.sendCommand row");
  assert.ok(says(ops.get("downloads.erase")[3], "An id of no item answers `[]`, with no call of Chrome's erase. An incognito download gets `not an agent download`, and one in progress `download in progress` (the job window, below)."), "downloads.erase row");
  for (const s of [
    "On a Mac an item whose tabs are a job's (the job window, above), an act's or a fetch's (`act_end` or `fetch_end`, and each other end of the act window or the fetch window, the start's sweep included) has no window rule: Chrome keeps running with no window there.",
    "agent-browser's relay sends no such `tabs.create` then, because before a `tabs.create` that names no window it reads `tabs.query` and, when no tab of the answer is outside incognito, sends `windows.create` with `focused` `false` instead (agent-browser C11, the quiet start).",
    "names a job window, a job tab or `job:opening`, or its read fails or comes late, it closes every incognito tab (the job window, below: the start's sweep).",
    "ends a left job window, as `job_end` does (C4; the job window, below): when a tab of it stays open, or its download guard's read or cancel fails, `another private window is open`. Then it ends a left fetch window",
  ]) assert.ok(says(C10, s), `C10 says: ${s}`);
  // The vector's window requests fit C10's kinds and the pair rule; the bad ones break exactly that.
  for (const req of [jobV.jobWindow.req, jobV.macWindow.req]) {
    assert.deepEqual([req.op, req.args.length, req.args[0].incognito, req.args[0].focused, req.args[2]], ["windows.create", 3, true, false, "job"]);
    assert.ok(argsFit(opByName.get("windows.create"), req.args), req.id);
  }
  assert.equal(jobV.macWindow.req.args[0].state, "minimized");
  for (const v of jobV.windowErrors.filter((x) => x.error === "bad args")) assert.ok(!argsFit(opByName.get("windows.create"), v.req.args), v.req.id);
  assert.ok(argsFit(opByName.get("downloads.erase"), jobV.erase.req.args));
  // No new permission: the manifest has what the text names, and no history permission.
  const manifest = JSON.parse(read("agent/manifest.json"));
  for (const perm of ["cookies", "downloads", "tabs"]) assert.ok(manifest.permissions.includes(perm), perm);
  assert.ok(!manifest.permissions.includes("history"));
  assert.equal(manifest.incognito, "spanning");
  assert.deepEqual(jobV.erase.chrome, ["downloads.erase", [{ id: jobV.erase.req.args[0] }]]);
});

// ---- the job window on a Mac (agent-browser's design note, section 12: the Mac measurement and its fix; receiver
// 0.3.25). The receiver's code and the vector's new error follow with the receiver's build. ----

test("C10 states the job window on a Mac: the createData on each box, step 7's check and minimize with its reads and its error, the job's background tab, the minimize of a page's new window that reaches Chrome, and newTab's openerTabId", () => {
  const all = flat(C10);
  const at = all.indexOf("**The job window.**");
  const part = all.slice(at, all.indexOf("**Removals and the last window", at));
  for (const s of [
    "on Linux also `focused` `false`; on a Mac also `state` `minimized`, with `focused` `false` or with no `focused` (agent-browser C11, the job window on the Mac; the design, sections 4 and 12: a minimized window shows its page as hidden, as a background tab does). The receiver gives Chrome `createData` as it came.",
    "7. on a Mac only (`chrome.runtime.getPlatformInfo`, as for no window rule on a Mac, below; receiver 0.3.25), before the answer of step 6: reads the window (`chrome.windows.get`).",
    "When its `state` is not `minimized`, it calls `chrome.windows.update(<windowId>, {\"state\":\"minimized\"})`, reads the window again, and logs one line with the state that it read first and no URL.",
    "While a read after the update gives a `state` that is not `minimized`, it reads the window again 100 ms later, at most 20 reads after the update in all (receiver 0.3.26): Chrome on a Mac can give `normal` for a window that macOS is still minimizing",
    "When the state is still not `minimized` after the last read, or a read or the update fails, the job window ends as in step 6, and the op answers `job window not minimized`. Else the op answers the window of the last read.",
    "So this step is the receiver's own check of each job window on a Mac, whatever the `createData`.",
    "- The job's background tab (receiver 0.3.25; agent-browser C11, the job page's new windows on the Mac).",
    "`{\"url\":\"about:blank\",\"active\":false,\"windowId\":<job window>,\"openerTabId\":<job tab>}`, `openerTabId` names a job tab in that job window, and `scope` is that job tab's scope, passes: the receiver calls `chrome.tabs.create(newTab)`.",
    "The new tab is a job popup: the map gives it the job's scope, the copy gets its key `jobtab:<id>`, and the eager attach takes it, as it takes an incognito tab whose `openerTabId` is a job tab.",
    "Each other `tabs.create` with the `windowId` of a job window (`active` `true` or absent, another `url`, no `openerTabId`, an `openerTabId` that is no job tab of that window, or another scope) gets `not an agent window`, with no chrome call.",
    "agent-browser's relay sends this call on a Mac only.",
    "- A page's new window that reaches Chrome on a Mac (receiver 0.3.25; the second line of agent-browser C11, the job page's new windows on the Mac).",
    "the receiver minimizes that tab's window and each job window (`chrome.windows.update` with `{\"state\":\"minimized\"}`; a failure is logged with no URL, and no op waits for it).",
    "It only undoes: Chrome showed that tab or window with an activation first",
    "The tab stays a job popup. On Linux the receiver does not do it.",
    "`tabs.create` with its `windowId` (but the job's background tab, below), get `not an agent window` (the tab checks, above).",
  ]) assert.ok(says(part, s), `C10 says: ${s}`);
  for (const s of [
    "`newTab` (`tabs.create`): an object with `url`, and at most `active` (a boolean), `windowId`, `index` and `openerTabId` (ids). `url` is `about:blank`. `openerTabId` passes only in the job's background tab (the job window, below).",
    "`tabs.create` with the `windowId` of one, get `not an agent window`, with no chrome call (but the job's background tab: the job window, below);",
  ]) assert.ok(says(C10, s), `C10 says: ${s}`);
  assert.ok(!says(C10, "and `focused` `false`, and on a Mac also `state` `minimized`"), "the old createData sentence is gone");
  assert.ok(!says(C10, "When the state is still not `minimized`, or a read or the update fails"), "the old single read after the update is gone");
  assert.ok(kindFits("newTab", { url: "about:blank", active: false, windowId: 5, openerTabId: 7 }), "newTab takes openerTabId");
  assert.ok(!kindFits("newTab", { url: "about:blank", openerTabId: "7" }), "openerTabId is an id");
});

test("the secure card checkout's pay act: C4's two requests, the feature pay, and C5's rule 90", () => {
  for (const t of [
    "the two requests of the card payment's pay act (below): `pay_cookies_copy` and `pay_merchant_block`",
    '`{"t":"req","id":"<id>","op":"pay_cookies_copy","tab":<act tab>,"domain":"<registrable domain>"}` -> `{"count":<cookies written>}`.',
    "exception to review-ce44 N10 for the card payment's pay act: the answer holds the count only, never a name or a value, and no log line holds one.",
    '`{"t":"req","id":"<id>","op":"pay_merchant_block","tab":<act tab>,"domain":"<registrable domain>","on":<bool>}` -> `{"rules":[<ids>]}`.',
    "`act_rules` replaces the act's rules A to E and rebuilds rule 90 with the act tabs of those rules; an act tab that joins leaves rule 90 too. `act_end` and a worker's start remove rule 90 with the act's rules.",
    "a domain with no dot or an IP literal is `bad request` too, so that a bare public suffix never names every site of it",
    "the act's caller ends the act at that error.",
    "reads no store of the default context for the act (the one exception is `pay_cookies_copy`, below, which answers no value)",
  ]) assert.ok(says(C4, t), t);
  assert.ok(says(C4, '"features":["scopes","act","fetch","pay","blanket","repo_scopes","export_storage","travel_scopes","job","self_reload","session_cookies","cookies_keep","addresses","close_all"]'));
  assert.ok(says(C5, "Rule 90, the card payment's merchant rule (the secure card checkout; C4, `pay_merchant_block`): session rule id 90, priority 4"));
  assert.ok(says(C5, "rule 90 also blocks the merchant's requests of a worker of the act's own context: a stated limit."));
});

// Board goal ab-4wh, task ab-4wh.1: the blanket profile, today's cut for Linux
// (agent-browser docs/superpowers/specs/2026-11-25-blanket-profile-design.md).
// C4's new part states the receiver's feature blanket and a scope's value "*":
// any http(s) host of the public host class. The receiver 0.3.16 (board
// ab-4wh.2) adds the hello line's feature, the vectors and the code.
test("the blanket profile (board ab-4wh): C4's part states the feature blanket, a scope's value \"*\", the public host class, who sends it, an older receiver's answer and the limits", async () => {
  const heading = "**The blanket profile (board ab-4wh).**";
  const at = flat(C4).indexOf(heading);
  assert.ok(at > flat(C4).indexOf("**PageFetch's fetch window (board ab-v16.102).**"), "C4 has the part, after PageFetch's fetch window");
  const part = flat(C4).slice(at);
  for (const s of [
    "The design is agent-browser `docs/superpowers/specs/2026-11-25-blanket-profile-design.md`, today's cut for Linux (aw-lead and ab-lead, 2026-11-25).",
    "The receiver there is the same package with the same ID, and it does not know which profile it runs in.",
    "From stage 3, on a box whose switch is on, only agent-browser's service sends the value of this part, and only on the blanket Chrome's link; the daemon never sends it.",
    "The receiver 0.3.16 (board ab-4wh.2) has this part, and C5 states its three rules (the public rules).",
    "the blanket Chrome's receiver is the same package, loaded unpacked from a folder of its own: the operator loads it once into the blanket template, with 'Allow in Incognito', and each blanket folder starts with a copy of the template's preference files. That template serves each agent Chrome of a Mac: in repo mode each repo profile's folder and the profile `jobs` start with the same copy, so they load the same folder (agent-browser `docs/contracts/C12.md`, the repo profiles on the Mac). The receiver needs no change for the Mac.",
    "blanket Chrome, a second agent Chrome on a new folder, with its own receiver and its own native link",
    'A receiver with this part has the feature `"blanket"` in its hello\'s `features`. The hello line above and `test/vectors/hello.json` hold it.',
    'In `set_scopes` a value of `scopes` may be `"*"`, as `operator` may be: the scope may open any `http(s)` host of the public host class (below).',
    "Its tabs' main frames, frames and `<object>`/`<embed>` documents load a host of the class (C5, the public rules). Unlike a list's frame rule, which judges the top-level page, the frame rule of `\"*\"` judges the frame's own host: a page of the class loads no frame of a host outside the class, and a top-level document with no request (`about:blank`) loads a frame of a host of the class.",
    "Only a receiver whose hello has the feature `blanket` takes the value, and only for a local scope of a blanket-shaped `set_scopes`: `lists` an empty object, `default` `null`, `operator` `null` or absent, exactly one scope (the one with `\"*\"`), and a good `exclude` or none (below).",
    "Any other `\"*\"` (a remote scope's, or one in an object of another shape) counts 1 in `refused` and applies as `null`, except in the repo shape (the repo profiles, below).",
    "The receiver does not know which profile it runs in, so a `\"*\"` of the blanket shape or of the repo shape applies also in a receiver of the shared profile: only the sender keeps it out.",
    "From stage 3 the service sends the blanket shape only to such a receiver, and only on the blanket Chrome's link, and the repo shape only on a repo profile's link or a travel's link (the repo profiles, below).",
    "`exclude` (board ab-4wh, review I1). One more field of a blanket-shaped `set_scopes`: a list of the host names that the `\"*\"` scope may not open, each one with every name under it.",
    "At most 8 names, and at most 512 characters in all, so that the block rule of C5's public rules stays under Chrome's size limit of a `regexFilter`.",
    "An `exclude` that breaks a rule (it is not a list, or a name breaks a rule) makes the object's `\"*\"` count 1 in `refused` and apply as `null` (fail closed). An object with no `\"*\"` ignores `exclude`.",
    'A receiver without the feature applies `"*"` as `null` and counts it in `refused` (it is no valid name), so the scope has no list and fails closed.',
    "A host is of the class when it is a name of two labels or more, each label of `[a-z0-9_-]` (lowercase, punycode and with no trailing dot, as C5 writes an entry), whose last label holds a letter or `_`, and it is none of these: an IP literal (IPv4 in each form that Chrome's URL parser takes, such as `0x7f.1` or `2130706433`, and IPv6); `localhost`, `local`, `internal`, `home.arpa` or `localdomain`, or a name under one of them; a name of `exclude`, or a name under one of them.",
    "Today's lists cannot say \"any host\": an entry needs two labels and holds no `*` (C5), and `\"*\"` exists only for `operator`, the operator's marked tabs (rule 8).",
    "The class judges a host's name, not its address: a public name that resolves to a private address passes, and so does a name whose address changes to a private one after a check (DNS rebinding).",
    'The shared vectors: `test/vectors/scopes.json` holds objects with `"*"` (also a remote scope\'s) and a sweep with `"*"`, and `test/vectors/hello.json` the feature.',
  ]) assert.ok(says(part, s), `C4 says: ${s.slice(0, 120)}`);
  // The receiver 0.3.16 (board ab-4wh.2): the hello line and its vector hold the feature; the old texts of T1 are gone.
  assert.ok(says(C4, '"features":["scopes","act","fetch","pay","blanket","repo_scopes","export_storage","travel_scopes","job","self_reload","session_cookies","cookies_keep","addresses","close_all"]') && says(C4, 'a local scope\'s `"*"` of the blanket profile, below, the repo shape of the repo profiles, below, the storage export, below, a remote scope\'s `"*"` in the repo shape, below, the triggered jobs\' job window, below, the receiver\'s self-reload, below, the session cookies, below, and the kept cookies of a program\'s profile, below: the field `expires` of `session_cookies_set`, the field `ends` of `session_cookies_read` and the request `cookies_remove`, and the IP addresses of a list, below: the key `addresses` of `set_scopes`, and the close before a stop, below: the request `close_all`);'));
  assert.deepEqual(helloV.hello.features, ["scopes", "act", "fetch", "pay", "blanket", "repo_scopes", "export_storage", "travel_scopes", "job", "self_reload", "session_cookies", "cookies_keep", "addresses", "close_all"]);
  for (const old of ["get it with the receiver 0.3.16 (board ab-4wh.2)", "and C5 gets its rule with that build", "as a list's frame rule loads them", "board ab-4wh.2 adds the objects with"]) assert.ok(!says(C4, old), `the old text is gone: ${old}`);
  // C5 states the public rules with the code's values.
  for (const t of [
    "The public rules (C4, the blanket profile; board ab-4wh.2): the rules of a scope whose value is `\"*\"`. Two allow rules, with the ids of the scope rules (100 and up)",
    "`regexFilter` `PUBLIC_HOST_FILTER` (`agent/dnr.js`), `excludedRequestDomains` `[\"localhost\",\"local\",\"internal\",\"home.arpa\",\"localdomain\"]` and then the names of the object's `exclude`, `resourceTypes: [\"main_frame\"]`, `tabIds` = the tabs of the scope",
    "And the block rule (review M1): session rule id 91, priority 3, `{\"type\":\"block\"}`, `regexFilter` `publicBlockFilter(exclude)` (`agent/dnr.js`), every resource type (the main frame among them), `tabIds` = the tabs of each `\"*\"` scope and the tabs that stay in it or join it (below).",
    "So the block does not rest on how DNR reads a trailing dot in `excludedRequestDomains`, and it blocks each request of the tab to such a name, also a subresource or a WebSocket.",
    "In the check of the worker removal (a list that shrinks), the list of a `\"*\"` scope holds every host of the class minus its `exclude` names: a change from `\"*\"` to a list shrinks; a change from a list to `\"*\"` shrinks only when the list holds a host outside the class or under a name of `exclude`; a change of `exclude` shrinks when it gains a name.",
    "A main frame or a frame of a host outside the class matches no allow rule of the tab, so static rules 1 and 3 block it.",
    "so a service worker of a public site that a tab of `\"*\"` showed goes at a removal: a stated limit.",
  ]) assert.ok(says(C5, t), `C5 says: ${t.slice(0, 100)}`);
  const { PUBLIC_NOT, publicAllowRules, publicBlockRule, PUBLIC_BLOCK_RULE_ID } = await import("../agent/dnr.js");
  const { MAX_EXCLUDE, MAX_EXCLUDE_CHARS } = await import("../agent/scopes.js");
  assert.deepEqual([...PUBLIC_NOT], ["localhost", "local", "internal", "home.arpa", "localdomain"]);
  assert.deepEqual([...publicAllowRules(100, [7]), publicBlockRule([7])].map((r) => [r.id, r.priority, r.action.type]), [[100, 2, "allow"], [101, 2, "allow"], [PUBLIC_BLOCK_RULE_ID, 3, "block"]]);
  assert.equal(PUBLIC_BLOCK_RULE_ID, 91);
  assert.ok(MAX_EXCLUDE === 8 && MAX_EXCLUDE_CHARS === 512);
  // Today a "*" in scopes is no valid name, so an older receiver applies it as null (C4's rule for a value of scopes).
  assert.ok(says(C4, "A scope that matches one of them but whose value is neither a valid name nor `null` applies as `null` and counts 1 in `refused`"));
  assert.ok(says(C5, "no scheme, port, path, `*` or IP address"), "an entry holds no *");
  // No code span over a line break in the part.
  const raw = C4.slice(C4.indexOf(heading));
  assert.ok(raw.split("\n").every((l) => (l.match(/`/g) ?? []).length % 2 === 0), "no code span over a line break");
});

// The repo profiles (agent-browser's per-repo profiles design, sections 4.3 and 11, and its C11, the receiver's part):
// C4's part states the feature repo_scopes and the repo shape, C5 states rule 91 for several "*" scopes, and C10 the
// content setting's host and the hold of a new tab in the receiver 0.3.18's words.
test("the repo profiles: C4's part states the feature repo_scopes, the repo shape, the receiver's call and every other \"*\"; C5 states rule 91 for several \"*\" scopes; C10 the content setting's host and the hold of 0.3.18", () => {
  const heading = "**The repo profiles (the receiver 0.3.20).**";
  const at = flat(C4).indexOf(heading);
  assert.ok(at > flat(C4).indexOf("**The blanket profile ("), "C4 has the part, after the blanket profile");
  const part = flat(C4).slice(at);
  for (const s of [
    "From stage 3 only agent-browser's service sends this shape, and only on a repo profile's link or a travel's link; the daemon never sends it.",
    "A travel's Chrome is one more Chrome of that kind: the Chrome that a travel starts on the serving box, in repo mode on a folder of its own, never one of that box's repo profiles (agent-browser `docs/superpowers/specs/2026-12-08-mac-profiles-and-travel-design.md`, section 6.8). A travel's link is its native link.",
    "A local scope there opens any host of the public host class (the blanket profile, above), and with the feature `travel_scopes` so does a remote scope.",
    "From stage 3 agent-browser's service sends the repo shape with remote scopes on a travel's link (above) only to a receiver with the feature.",
    'A receiver with this part has the feature `"repo_scopes"` in its hello\'s `features`. The hello line above and `test/vectors/hello.json` hold it.',
    'Only a receiver whose hello has the feature `repo_scopes` takes it: a `set_scopes` with `lists` an empty object, `default` `null`, `operator` `"*"`, one scope or more, each with `"*"`, and a good `exclude` (the blanket profile, above).',
    'Each scope of the object is a local scope with `"*"` (the receiver\'s call, the smallest rule that C11 allows) or, with the feature `travel_scopes`, a remote scope with `"*"` (a travel\'s link: agent-browser `docs/superpowers/specs/2026-12-08-mac-profiles-and-travel-design.md`, sections 6.2 and 6.8). An object that holds a scope with `null` or a list name, or a name that matches neither of C11\'s patterns, has no repo shape; without the feature, neither has an object that also holds a remote scope.',
    'The feature `travel_scopes`. A receiver whose repo shape also takes a remote scope with `"*"` (below) has the feature `"travel_scopes"` in its hello\'s `features`. The hello line above and `test/vectors/hello.json` hold it.',
    'A receiver without it gives an object that holds a remote scope no repo shape, so each `"*"` of that object counts 1 in `refused` and applies as `null` (it fails closed).',
    'for example a remote scope\'s `"*"` in a blanket-shaped object, or a `"*"` in an object with a list',
    'The receiver applies C4\'s rule of `"*"` to each of those scopes (the public host class minus `exclude`), with no count in `refused`, and its check of a content setting\'s host takes a host of the class (C10, `contentDetails`).',
    'Every other `"*"` stays as C4 says: outside the blanket shape and the repo shape, it counts 1 in `refused` and applies as `null`',
    "The blanket shape stays as the blanket profile says.",
    'C5\'s public rules hold for each `"*"` scope: two allow rules of its own, and one block rule 91 for the tabs of all of them and the other tabs that C5 names.',
    'The shared vectors: `test/vectors/scopes.json` holds a repo-shaped object, two with remote scopes (one beside a local scope, one of remote scopes only: each marked `"feature":"travel_scopes"`, as each case that needs the feature), four objects that fail closed (one more scope with `null`, a remote scope with a list name, a remote scope with `null`, no `exclude`), and the sweep of one of two `"*"` scopes, and `test/vectors/hello.json` the features.',
  ]) assert.ok(says(part, s), `C4 says: ${s.slice(0, 120)}`);
  assert.ok(says(C4, "The repo profiles (below) add one more shape, for a receiver with the feature `repo_scopes`, and with the feature `travel_scopes` a remote scope's `\"*\"` in that shape."));
  for (const old of ["an object that also holds a remote scope, a scope with `null` or a list name", "one local scope or more, each with `\"*\"`", "a remote scope's `\"*\"`, no `exclude`",
    "by mistake fails closed", "sends a travel's link the repo shape", "`docs/contracts/C12.md`, the travel"]) {
    assert.ok(!says(C4, old), `the old words of the repo shape are gone: ${old}`);
  }
  for (const t of [
    'Rule 91 is one rule, also when several scopes have `"*"` (a repo-shaped `set_scopes`: C4, the repo profiles): its pattern comes only from the object\'s `exclude`, which is one for each `set_scopes`. It comes with the first tab of a `"*"` scope and goes at the first rule update that leaves it no tab.',
    'Each `"*"` scope keeps its own two allow rules, with its own ids of the scope rules.',
    'A sweep (a new `set_scopes` that leaves a `"*"` scope out) removes that scope\'s two allow rules; its tabs stay in rule 91 until they close.',
    'A popup or a replaced tab that joins the orphan set (the sweep, below) while rule 91 is in force joins rule 91 too, until it closes. When such a tab joins while the rule update that removes rule 91 waits for its answer, rule 91 comes back at the next rule update, also with no `"*"` scope, and goes again at the first rule update that leaves it no tab.',
    "After a failed update, each tab that had rule 91 keeps it until an update succeeds (a failed `updateSessionRules`, below). A tab leaves rule 91 at the rule update that its close starts.",
    'The limit: Chrome takes at most 1000 rules with a `regexFilter`, the dynamic and the session rules together: rule 5, rule 91, the two allow rules of each `"*"` scope with an open tab, and the fetch window\'s 8 while it is open. So at most 499 such scopes fit, and at most 495 while a fetch window is open. With more than 495, the write of a fetch window\'s rules fails. Past the bound in force, the rule update fails, and the receiver fails closed',
    'Two limits, stated plainly: a popup of a tab of rule 91 joins it only with its rule update (C10, each tab\'s scope), so a request that its opener\'s script makes from the popup\'s `about:blank` before that update is not blocked; and a request with no tab (a service worker or a shared worker) matches no `tabIds`, so rule 91 never blocks it.',
    'removes every scope rule and rule 8 in one call that keeps rule 91 for each tab that had it, that joins it, or whose scope has `"*"` (static rules 1 and 3 block no subresource and no WebSocket)',
  ]) assert.ok(says(C5, t), `C5 says: ${t.slice(0, 100)}`);
  assert.ok(!says(C5, "One scope at most has `\"*\"`"), "the old words of one \"*\" scope are gone");
  assert.ok(!says(C5, "with a remove-only call"), "a failed update keeps rule 91");
  for (const old of ["and goes with the last.", "past 499 the rule update fails", "a popup of a `\"*\"` tab joins rule 91"]) assert.ok(!says(C5, old), `the old words of rule 91 are gone: ${old}`);
  assert.ok(says(C10, "With a repo-shaped last applied `set_scopes` (C4, the repo profiles) it can also be a host of the public host class that is no name of `exclude` and under none, and with `*.` only when no name of `exclude` is under it."));
  // The hold of a new tab: the words of the receiver 0.3.18 (the document requests of the top frame), with no wide hold of a popup.
  for (const t of [
    "the receiver holds the first document request of a new tab (below).",
    'its own `Fetch.enable` on the tab with the one pattern `{"urlPattern":"*","resourceType":"Document","requestStage":"Request"}`, sent right behind the attach.',
    "The receiver releases a hold itself after `HOLD_MAX_MS = 5000` (from when the hold is on), so a tab never waits for a relay that does not answer.",
    "A detach and a link change never give a held request to the relay: the receiver continues every held request and calls `Fetch.disable`, because no client takes them.",
    "While such a client command waits for its answer, a release waits for that answer too, for at most `HOLD_FORCE_MS` (above).",
    "After `HOLD_FORCE_MS` the release goes on. A client's `Fetch.enable` that answers later can lose its paused requests: until the release's `Fetch.disable` answers, the receiver continues them, and the relay never sees them. That `Fetch.disable` can also end the client's `Fetch`. No event tells the client or the relay, so the client's `Fetch` stays off until it sends `Fetch.enable` again.",
  ]) assert.ok(says(C10, t), `C10 says: ${t.slice(0, 100)}`);
  for (const old of ["(receiver 0.3.19)", "A **popup**: the target info names an opener", "the hold of a popup then fails each of the popup's requests", "Fetch.failRequest", "Measured for the hold of a popup"]) {
    assert.ok(!says(C10, old), `the wide hold's words are gone: ${old}`);
  }
  assert.ok(!says(read("README.md"), "A popup's hold keeps every request of every type"), "the README's words of the wide hold are gone");
  const raw = C4.slice(C4.indexOf(heading));
  assert.ok(raw.split("\n").every((l) => (l.match(/`/g) ?? []).length % 2 === 0), "no code span over a line break");
});

// The storage export (agent-browser's per-repo profiles design, parts 2 and 3, sections 6.2, 6.3 and 8): C4's part states
// the request, its checks, the answer, the feature, the wait, the queue and the size; C6 states the restore page in reverse.
test("the storage export: C4's part states export_storage, its checks, its answer, the feature, the wait, the queue and the size; C6 states the export, with the code's values", async () => {
  const { MAX_EXPORT_BYTES, PAGE_OPTIONS, BAD_REQUEST } = await import("../agent/exporter.js");
  const { FEATURES } = await import("../agent/link.js");
  const heading = "**The storage export (`export_storage`).**";
  const at = flat(C4).indexOf(heading);
  assert.ok(at > flat(C4).indexOf("**The repo profiles ("), "C4 has the part, after the repo profiles");
  const part = flat(C4).slice(at);
  for (const s of [
    "The design is agent-browser `docs/superpowers/specs/2026-12-08-mac-profiles-and-travel-design.md`, sections 6.2, 6.3 and 8",
    "The cookies leave through CDP (`Storage.getCookies`, no receiver change).",
    'A receiver with this part has the feature `"export_storage"` in its hello\'s `features`. The hello line above and `test/vectors/hello.json` hold it.',
    '`{"t":"req","id":"<id>","op":"export_storage","origin":"<origin>","max_bytes":<bytes>}`',
    "`origin` is an `http:` or `https:` origin exactly as the URL parser writes it (the parse's `origin` equals the string: lowercase, punycode, no default port, and no user, path, query or fragment), and its host is a normalized entry of C5 (C5's rules give the host itself: no IP address, no host of one label such as `localhost`, no trailing dot), as an import's `domain` is (C2).",
    "(nothing is read; when Chrome's estimate gives no `usageDetails`, the reader takes the origin's total usage in its place)",
    `\`max_bytes\` is a whole number from 1 to \`MAX_EXPORT_BYTES = ${MAX_EXPORT_BYTES}\` (8 MiB, the design's limit for one origin).`,
    `The receiver checks both fields before any Chrome call, else \`${BAD_REQUEST}\`; the error holds no field of the request.`,
    '`{"origin":"<origin>","storage":<C2 storage>,"skipped":["<database name>"]}`',
    '`{"origin":"<origin>","tooLarge":{"stage":"<estimate or read>","bytes":<bytes>,"largest":<part or null>}}`',
    "`storage` holds `localStorage` and IndexedDB only, in C2's shape with its four fields: `session` is always `{}` and `caches` always `[]` (the design's 6.2: never sessionStorage, never Cache Storage), so an `import` takes it as it is.",
    "in the first tab of a new window of the default context that is not focused. Before the read it checks that the tab shows the restore page (C6 step 3's check). The tab closes after the read, also after a failure.",
    "On a Chrome with no other tab of the default context (for example one with no other normal window), the export's window stays open, not focused, with an `about:blank` tab (C10's window rule); from stage 3, the service stops a Chrome that it started only for the export.",
    "An export and an import never run at once in one receiver: channel `main` runs one request at a time (above), and the two share one queue",
    "The wait: from stage 3, agent-browser's service waits 120 s for `export_storage` (above), as the daemon waits for `import`. The link answers `timeout` at 115 s, and the export ends before 112 s, with the import's budget (C6, step 5).",
    "Its only caller is agent-browser's service, from stage 3, on a box whose switch is on (the far side of the native link: above); agentwatch's daemon never sends it (its old path sends only `ping`, `set_scopes` and `import`).",
    'The receiver then answers `{"origin":"<origin>","tooLarge":{"stage":"read","bytes":<the res\'s UTF-8 bytes>,"largest":null}}` in its place, so an export never answers `too large`.',
    "no log line, error or name of the receiver holds a stored value or a field of the request.",
  ]) assert.ok(says(part, s), `C4 says: ${s.slice(0, 120)}`);
  for (const e of ["open tab", "rules", "attach", "fetch enable", "restore page", "codec", "read storage", "detach", "close tab", "end rules"]) {
    assert.ok(part.includes("`" + e + "`"), `C4 names the error ${e}`);
  }
  assert.ok(says(C4, "The daemon waits 10 s for `ping` and `set_scopes`, 120 s for `import`; from stage 3, agent-browser's service waits 120 s for `export_storage` (the storage export, below)."));
  assert.ok(!says(part, "can give `too large`"), "the old words of the size are gone");
  assert.ok(FEATURES.includes("export_storage") && helloV.hello.features.includes("export_storage"));
  assert.deepEqual([...FEATURES], helloV.hello.features);
  assert.deepEqual(PAGE_OPTIONS, { caches: false, session: false });
  const c6 = section("C6");
  assert.ok(c6.startsWith("\n### C6. The restore page (the receiver's import and its storage export)\n"));
  for (const s of [
    "**The export (C4, `export_storage`).** The storage export runs steps 2 to 5 in reverse for one `origin`, with no step 1: it closes no tab of the origin and changes no cookie.",
    'always the first tab of `windows.create({url: "about:blank", focused: false})` in the default context, never a tab of an open window',
    "Then the import's rules (below) with the origin's host as `domain`",
    "After `webNavigation.onCompleted` for `R`: `executeScript({func: isRestorePage, args: [R]})`, step 3's check of `replacePageState` (title \"agentwatch\", no script elements, `location.href === R`): a page that fails it (for example a site's service worker that answered `R`) fails \"restore page\", and nothing is read.",
    `\`executeScript({func: readPageState, args: [max_bytes, origin, ${JSON.stringify(PAGE_OPTIONS).replace(/,/g, ", ").replace(/:/g, ": ")}]})\``,
    "never sessionStorage or Cache Storage, and it stops at `max_bytes` (`tooLarge`). A page that does not show `origin` fails \"restore page\".",
    "then the end of the import's rules: first the tab, then the rules.",
    "20 s for each step, 60 s for \"read storage\", 100 s for the whole export, and at most 4 s for each cleanup call.",
    "Each rule of C5 and C10 for the restore tab of a running import holds for the export's tab too",
  ]) assert.ok(says(c6, s), `C6 says: ${s.slice(0, 120)}`);
  const raw = C4.slice(C4.indexOf(heading)) + c6.slice(c6.indexOf("**The export (C4"));
  assert.ok(raw.split("\n").every((l) => (l.match(/`/g) ?? []).length % 2 === 0), "no code span over a line break");
});

test("C4 and hello.json hold the feature self_reload, the receiver's self-reload", () => {
  assert.ok(helloV.hello.features.includes("self_reload"));
  assert.ok(typeof helloV.selfReloadNote === "string" && helloV.selfReloadNote.includes("self_reload"));
  for (const s of [
    "The receiver's self-reload (the feature `self_reload`).",
    "`PROGRAM_VERSION` in `agent/sw.js`",
    "once per manifest version: the key `self_reload` of `chrome.storage.local`",
    "before the receiver's startup and before the native port connects",
    "The receiver writes the key first and calls `chrome.runtime.reload()` only when that write succeeded.",
    "A start whose program version still differs from the manifest version, and whose key already holds that manifest version, does not reload again: it logs a warning and starts as usual.",
    "A storage error causes no reload, and the receiver starts as usual.",
    "The daemon takes no action on the feature; it only logs it with the hello's other features.",
  ]) assert.ok(says(C4, s), `C4 says: ${s}`);
});

// The session cookies (agent-browser C12, the session cookies across a stop): C4's part states the feature, the two
// requests and answers, the store, the checks, no window, the time, the queue and the size, with the code's values.
test("the session cookies: C4's part states session_cookies_read and session_cookies_set, the feature, the store, the checks, no window, the time, the queue and the size, with the code's values", async () => {
  const { MAX_SESSION_COOKIES, SESSION_COOKIES_MS, SESSION_COOKIES_TOO_LARGE } = await import("../agent/session-cookies.js");
  const { BAD_REQUEST, COOKIES_FAILED } = await import("../agent/act.js");
  const { FEATURES } = await import("../agent/link.js");
  const heading = "**The session cookies (`session_cookies_read`, `session_cookies_set` and `cookies_remove`).**";
  const at = flat(C4).indexOf(heading);
  assert.ok(at > flat(C4).indexOf("**The storage export (`export_storage`).**"), "C4 has the part, after the storage export");
  const part = flat(C4).slice(at);
  for (const s of [
    "agent-browser `docs/contracts/C12.md`, the session cookies across a stop",
    "Their only caller is agent-browser's service, from stage 3, on a box whose switch is on (the far side of the native link: above); agentwatch's daemon never sends them.",
    'A receiver with this part has the feature `"session_cookies"` in its hello\'s `features`. The hello line above and `test/vectors/hello.json` hold it.',
    "a receiver without it answers `unknown op`.",
    'The three requests use only the cookie store of the default context, the store with the id `"0"`. They never read or write the off-the-record store',
    '`{"t":"req","id":"<id>","op":"session_cookies_read"}` -> `{"cookies":[<C2 cookie>]}`',
    'The receiver reads `cookies.getAll({storeId: "0"})` and `cookies.getAll({storeId: "0", partitionKey: {}})`',
    "Without `ends` (below) it answers only the cookies whose `session` is `true`, each in C2's form as `act_cookies` answers it",
    `A Chrome call that fails answers \`${COOKIES_FAILED}\`.`,
    '`{"t":"req","id":"<id>","op":"session_cookies_set","cookies":[<C2 cookie>]}` -> `{"set":<cookies set>,"failed":<cookies not set>}`',
    "with the set details of an import (C6 step 1:",
    "and with no `expirationDate`, so each cookie is a session cookie again. It never removes a cookie",
    "A cookie that Chrome refuses (a call that fails or that gives no cookie) counts 1 in `failed`",
    "C6 step 1's measured limit of these details holds here too: a partitioned cookie of an http secure-context test site (`*.localhost`) is not set and counts in `failed`",
    `\`cookies\` is a list of at most \`MAX_SESSION_COOKIES = ${MAX_SESSION_COOKIES}\` items.`,
    "its `session` is `true`, and it has no `expirationDate` and no `expires` field.",
    `A request that breaks one of these rules answers \`${BAD_REQUEST}\` as a whole, and the receiver sets no cookie.`,
    "No request of the three opens a window, attaches the debugger or touches a tab",
    `The Chrome calls of each request have \`SESSION_COOKIES_MS = ${SESSION_COOKIES_MS}\` (8 s) in all`,
    "(at 9 s for each request of channel `main` other than `import` and `export_storage`)",
    "the cookie whose call ran out and each cookie after it count in `failed`, and Chrome can still set the cookie whose call ran out after the answer.",
    "The wait: from stage 3, agent-browser's service waits at most 8 s for a read and at most 20 s for a set and for a `cookies_remove` (above).",
    "A set starts no `cookies.set` call after its answer",
    `the receiver answers the error \`${SESSION_COOKIES_TOO_LARGE}\` in its place`,
    "no log line or error of the receiver holds a cookie's name, value or domain, a host of `cookies_remove`, or a count by host",
  ]) assert.ok(says(part, s), `C4 says: ${s.slice(0, 120)}`);
  assert.ok(says(C4, "From stage 3, agent-browser's service waits at most 8 s for each `session_cookies_read` and at most 20 s for each `session_cookies_set` and each `cookies_remove` (agent-browser C12, the session cookies across a stop; the session cookies, below)."));
  assert.ok(!says(C4, "waits 10 s for each `session_cookies_read`") && !says(C4, "waits 10 s for each of the two requests"), "the old waits are gone");
  assert.ok(FEATURES.includes("session_cookies") && helloV.hello.features.includes("session_cookies"));
  assert.equal(helloV.hello.features.at(-4), "session_cookies");
  assert.ok(typeof helloV.sessionCookiesNote === "string" && helloV.sessionCookiesNote.includes("session_cookies"));
  const link = read("agent/link.js");
  assert.match(link, /const DEFAULT_TIMEOUT_MS = 9000;/, "the link's 9 s that the text names");
  const raw = C4.slice(C4.indexOf(heading));
  assert.ok(raw.split("\n").every((l) => (l.match(/`/g) ?? []).length % 2 === 0), "no code span over a line break");
});

// The kept cookies of a program's profile (agent-browser C12, the session cookies across a stop): C4's part states the
// feature cookies_keep, the field expires of session_cookies_set with its bounds, and cookies_remove with its checks
// and answer, with the code's values.
test("the kept cookies of a program's profile: C4 states the feature cookies_keep, expires with its bounds and cookies_remove, with the code's values", async () => {
  const { COOKIES_REMOVE_MS, COOKIES_RESTORE_MS, END_MATCH_S, MAX_EXPIRES_AHEAD_S, MAX_READ_ENDS, MAX_REMOVE_HOSTS, SESSION_COOKIES_MS } = await import("../agent/session-cookies.js");
  const { BAD_REQUEST, COOKIES_FAILED } = await import("../agent/act.js");
  const { FEATURES } = await import("../agent/link.js");
  const heading = "**The session cookies (`session_cookies_read`, `session_cookies_set` and `cookies_remove`).**";
  const part = flat(C4).slice(flat(C4).indexOf(heading));
  for (const s of [
    "In a repo profile and in a program's profile it also sets the session cookies again as persistent cookies (`expires`, below), so that Chrome keeps them on disk (in a program's profile only those of the program's hosts), and it reads those back to renew their end (`ends`, below). In a program's profile it also removes the cookies of a host that leaves the program (`cookies_remove`, below).",
    'The feature `"cookies_keep"` (the receiver 0.3.30): a receiver with it also takes the field `expires` of `session_cookies_set`, the field `ends` of `session_cookies_read` and the request `cookies_remove`. The hello line above and `test/vectors/hello.json` hold it.',
    "The caller sends `expires`, `ends` and `cookies_remove` only to such a receiver. A receiver without it answers `cookies_remove` `unknown op`, it ignores `expires`, so it sets session cookies, and it ignores `ends`, so its read gives session cookies only.",
    '`{"t":"req","id":"<id>","op":"session_cookies_set","cookies":[<C2 cookie>],"expires":<seconds>}`, with the same answer.',
    "With it, the receiver sets each cookie as above, but with `expirationDate` = `expires`, so each cookie is a persistent cookie with that end.",
    `When the request has the field \`expires\`, it is a finite number, later than the receiver's clock and at most \`MAX_EXPIRES_AHEAD_S = ${MAX_EXPIRES_AHEAD_S}\` seconds (400 days, Chrome's own cap of a cookie's end) after it.`,
    `Any other value (a string, \`null\`, a time that is not finite, a past time or a time over the cap) answers \`${BAD_REQUEST}\` as a whole, and the receiver sets no cookie.`,
    '`{"t":"req","id":"<id>","op":"cookies_remove","hosts":["<host>",...],"keep":["<host>",...]}` -> `{"removed":<cookies removed>,"failed":<cookies not removed>}`.',
    "The removal set is each cookie, session or persistent, that a host of `hosts` gets by agent-browser's cookie rule and that no host of `keep` gets by it.",
    "So a host gets a host-only cookie whose domain is the host or a host under it, and a domain cookie whose domain without its leading dot is the host, a host under it or a parent domain of the host (`.example.com` for the host `app.example.com`).",
    "The rule reads the cookie's own domain only: a cookie of another site that is partitioned under a top-level site of a host of `hosts` stays, and so does each cookie of another store.",
    "the URL of the cookie's domain and path (`https://` for a secure cookie, else `http://`), its name, and its `partitionKey` when it has one.",
    "`cookies.remove` takes a URL and a name, and Chrome removes each cookie of that name that a request to that URL would carry (Chromium's `CookieDeletionFilter` with `url` and `cookie_name`)",
    "and it sets back each cookie that is outside the removal set, has the name of a cookie of the set and is gone: with its own values and the set details of an import (C6 step 1), with its own `expirationDate` when it has one.",
    "`removed` counts the cookies of the set that are gone after the calls, also one whose own call gave no details because an earlier call took it; `failed` counts the cookies of the set that are still there.",
    `A first read that fails answers \`${COOKIES_FAILED}\`, and the receiver removes no cookie. A second read that fails also answers \`${COOKIES_FAILED}\`: the removals of the call took place, and no cookie is set back.`,
    `\`hosts\` is a list of 1 to \`MAX_REMOVE_HOSTS = ${MAX_REMOVE_HOSTS}\` items, and \`keep\`, when the request has it, is a list of 0 to \`MAX_REMOVE_HOSTS\` items.`,
    "a string that C5's entry rules (`normalizeEntry`) take and give back unchanged",
    `A request that breaks one of these rules answers \`${BAD_REQUEST}\` as a whole, and the receiver removes no cookie.`,
    "From stage 3 the caller is agent-browser's service, which takes its hosts from the programs that agentwatch gives it: agentwatch refuses the public suffixes of its short list, and the operator's Allow of the program's hosts is the check that remains (agent-browser C12, the programs).",
    "The receiver has no list of public suffixes, and a `cookies_remove` on such a host only removes cookies: it gives no cookie to its caller and sends none to a site.",
    `The Chrome calls of each request have \`SESSION_COOKIES_MS = ${SESSION_COOKIES_MS}\` (8 s) in all`,
    `A \`cookies_remove\` has \`COOKIES_REMOVE_MS = ${COOKIES_REMOVE_MS}\` of those 8 s for its first read and its removals, and \`COOKIES_RESTORE_MS = ${COOKIES_RESTORE_MS}\` for its second read and its set-backs.`,
    "Removals that run out start no more `cookies.remove` calls; the second read then counts each cookie of the set as above. A second read that runs out answers `cookies failed`, and set-backs that run out start no more `cookies.set` calls.",
    '`{"t":"req","id":"<id>","op":"session_cookies_read","ends":[<seconds>,...]}`, with the same answer.',
    `\`ends\` is a list of 1 to \`MAX_READ_ENDS = ${MAX_READ_ENDS}\` items, each a finite number of seconds since the Unix epoch, later than the receiver's clock and at most \`MAX_EXPIRES_AHEAD_S\` (below) after it.`,
    `With it, the answer also holds each persistent cookie of the store \`"0"\` whose \`expirationDate\` is within \`END_MATCH_S = ${END_MATCH_S}\` seconds of an item of \`ends\`, in C2's form as \`act_cookies\` answers it: \`session\` \`false\` and its \`expirationDate\`. No other persistent cookie is in the answer.`,
    'from stage 3, agent-browser\'s service gives each cookie that it keeps the end "the start of a UTC day + 31 days + 0.5 s"',
    "An HTTP `Expires` date has whole seconds, so the half second marks such an end, and a site's own persistent cookie does not match one.",
  ]) assert.ok(says(part, s), `C4 says: ${s.slice(0, 120)}`);
  assert.deepEqual([COOKIES_REMOVE_MS + COOKIES_RESTORE_MS, SESSION_COOKIES_MS], [8000, 8000]);
  assert.equal(MAX_EXPIRES_AHEAD_S, 400 * 24 * 60 * 60);
  assert.ok(FEATURES.includes("cookies_keep") && helloV.hello.features.includes("cookies_keep"));
  assert.equal(helloV.hello.features.at(-3), "cookies_keep");
  assert.ok(typeof helloV.cookiesKeepNote === "string" && helloV.cookiesKeepNote.includes("cookies_keep"));
});

// The close before a stop (agent-browser C12, the stops): C4's part states close_all, the feature, its bound and that no
// client of the relay reaches it, with the code's values.
test("the close before a stop: C4 states close_all, the feature close_all, the bound and that no client reaches it, with the code's values", async () => {
  const { CLOSE_ALL_MS, OPENED_WINDOW, WINDOW_TYPES } = await import("../agent/close-all.js");
  const { FEATURES } = await import("../agent/link.js");
  const { mainOps } = await import("../agent/allowlist.js");
  const { OPS } = await import("../agent/bridge.js");
  const heading = "**The close before a stop (`close_all`; the receiver 0.3.33).**";
  const part = flat(C4).slice(flat(C4).indexOf(heading));
  assert.ok(flat(C4).includes(heading));
  for (const s of [
    "Chrome writes its cookie and site-data changes (the cookie store, `localStorage`) to the profile's folder in batches, and a SIGTERM drops the batch that it has not written yet. Once the profile's last window closes, Chrome writes them.",
    "From stage 3 agent-browser's service sends `close_all` before it signals a Chrome that it stops (agent-browser C12, the stops); agentwatch's daemon never sends it.",
    'A receiver with this part has the feature `"close_all"` in its hello\'s `features`. The hello line above and `test/vectors/hello.json` hold it.',
    "an older receiver answers it `unknown op`.",
    '`{"t":"req","id":"<id>","op":"close_all"}` -> `{"listed":<true or false>,"windows":<windows to close>,"closed":<windows closed in time>,"opened":<0 or 1>}`.',
    'has no window of type `normal` with `incognito` false to close, so the close would write nothing.',
    "An open that fails still counts in `windows` and not in `closed`, with `opened` 0, and the other windows still close.",
    "An open that has not answered by the bound ends the request at once: the answer counts it and every window found in `windows`, with `closed` 0 and `opened` 0, and no other window is removed; a window that Chrome gives after the bound closes when it comes (`chrome.windows.remove`, best effort), with no wait.",
    'gives `{"listed":false,"windows":0,"closed":0,"opened":0}`; one that fails fails the request with its error. Each other answer has `listed` true.',
    "So `listed` false, or `closed` below `windows`, says that the close may have written nothing;",
    `Then the receiver first calls \`chrome.windows.create(${JSON.stringify(OPENED_WINDOW)})\`, and on a Mac (\`chrome.runtime.getPlatformInfo\`) with \`"state":"minimized"\` too, best effort as the fetch window (C10)`,
    "That window counts in `windows`, and `opened` is 1.",
    `(\`chrome.windows.getAll\` with \`windowTypes\` \`${JSON.stringify(WINDOW_TYPES)}\`), normal and incognito, and calls \`chrome.windows.remove\` for each, all at once.`,
    "No removal queue and no window rule (C10) applies: the browser's last window closes too.",
    `So the answer comes \`CLOSE_ALL_MS = ${CLOSE_ALL_MS}\` ms after the request at the latest, with the removes that answered by then.`,
    "the bridge answers an op `close_all` `unknown op`, and a client's `Browser.close` never reaches Chrome",
    "From stage 3, agent-browser's service waits at most 3 s for `close_all`",
  ]) assert.ok(says(part, s) || says(C4, s), `C4 says: ${s.slice(0, 120)}`);
  assert.equal(CLOSE_ALL_MS, 2000);
  assert.ok(FEATURES.includes("close_all") && helloV.hello.features.includes("close_all"));
  assert.equal(helloV.hello.features.at(-1), "close_all");
  assert.ok(typeof helloV.closeAllNote === "string" && helloV.closeAllNote.includes("close_all"));
  assert.equal(typeof mainOps({}).close_all, "function");
  assert.ok(!Object.hasOwn(OPS, "close_all"), "no bridge op of that name");
});
