import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  COOKIES_REMOVE_MS, COOKIES_RESTORE_MS, cookieFor, END_MATCH_S, MAX_EXPIRES_AHEAD_S, MAX_READ_ENDS, MAX_REMOVE_HOSTS, MAX_SESSION_COOKIES, SESSION_COOKIES_MS,
  SESSION_COOKIES_TOO_LARGE, readSessionCookies, removeCookies, setSessionCookies,
} from "../agent/session-cookies.js";
import { mainOps } from "../agent/allowlist.js";
import { FEATURES } from "../agent/link.js";
import { MAX_TO_DAEMON } from "../agent/wire.js";
import { makeFakeChrome } from "./fake-chrome.mjs";
import { callsSince, flush, startReceiver } from "./receiver-harness.mjs";

// The session cookies of the default store (C4, the session cookies): session_cookies_read and session_cookies_set on
// channel main, with chrome.cookies only. Made-up values only: no error, answer of the set or log line may hold one.
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const H = JSON.parse(read("test/vectors/hello.json"));
const SECRET = "SENTINEL-not-a-real-value-5c1e";
const NAME = "sid-SENTINEL-name-5c1e";
const HOST = "app.sentinel-5c1e.localhost";

// Chrome's cookie objects in the fake's store.
const plainSession = { name: NAME, value: SECRET + "-a", domain: HOST, hostOnly: true, path: "/", secure: true, httpOnly: true, sameSite: "lax", session: true, storeId: "0" };
const persistent = { name: "keep", value: SECRET + "-b", domain: "." + HOST, hostOnly: false, path: "/", secure: true, httpOnly: false, sameSite: "no_restriction", session: false, expirationDate: 2000000000.5, storeId: "0" };
const otrSession = { name: "otr", value: SECRET + "-c", domain: HOST, hostOnly: true, path: "/", secure: true, httpOnly: false, sameSite: "lax", session: true, storeId: "1" };
const partedSession = {
  name: "chip", value: SECRET + "-d", domain: "widget.localhost", hostOnly: true, path: "/", secure: true, httpOnly: false, sameSite: "no_restriction", session: true, storeId: "0",
  partitionKey: { topLevelSite: "https://" + HOST, hasCrossSiteAncestor: false },
};
const partedPersistent = { ...partedSession, name: "chip2", session: false, expirationDate: 2000000001 };
// The two in C2's form, as act_cookies answers them.
const plainC2 = { name: NAME, value: SECRET + "-a", domain: HOST, hostOnly: true, path: "/", secure: true, httpOnly: true, sameSite: "lax", session: true };
const partedC2 = {
  name: "chip", value: SECRET + "-d", domain: "widget.localhost", hostOnly: true, path: "/", secure: true, httpOnly: false, sameSite: "no_restriction", session: true,
  partitionKey: { topLevelSite: "https://" + HOST, hasCrossSiteAncestor: false },
};

// A session cookie in C2's form for the set.
const sent = (over = {}) => ({ name: NAME, value: SECRET, domain: HOST, hostOnly: true, path: "/", secure: true, httpOnly: true, sameSite: "lax", session: true, ...over });

async function setup({ cookies = [], tabs = [] } = {}) {
  const s = await startReceiver({ tabs });
  s.f.cookies_ = structuredClone(cookies);
  s.main = async (req) => {
    s.sendMain(req);
    for (let i = 0; i < 20 && s.resOf(req.id).length === 0; i++) await flush();
    const got = s.resOf(req.id);
    assert.equal(got.length, 1, `${req.id}: exactly one res`);
    return got[0];
  };
  return s;
}

// The console during fn: every line that a console method got.
async function consoleOf(fn) {
  const lines = [];
  const saved = {};
  for (const k of ["log", "info", "warn", "error", "debug"]) {
    saved[k] = console[k];
    console[k] = (...args) => lines.push(args.map(String).join(" "));
  }
  try {
    await fn();
  } finally {
    Object.assign(console, saved);
  }
  return lines;
}

const fakeTimers = () => {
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
    fire(ms) {
      for (const t of timers.filter((x) => !x.cleared && x.ms === ms)) {
        t.cleared = true;
        t.fn();
      }
    },
  };
};

// ---- the read ----

test("session_cookies_read answers only the session cookies of store 0, the partitioned one with its partitionKey, each once, in C2's form; it opens no window and attaches nothing", async () => {
  const s = await setup({ cookies: [plainSession, persistent, otrSession, partedSession, partedPersistent] });
  const mark = s.f.calls.length;
  let res;
  const lines = await consoleOf(async () => {
    res = await s.main({ t: "req", id: "sc1", op: "session_cookies_read" });
  });
  assert.deepEqual(res, { t: "res", id: "sc1", ok: true, data: { cookies: [plainC2, partedC2] } });
  // Only the two reads of store "0": no window, no tab, no debugger, no other store.
  assert.deepEqual(callsSince(s.f, mark), [
    ["cookies.getAll", [{ storeId: "0" }]],
    ["cookies.getAll", [{ storeId: "0", partitionKey: {} }]],
  ]);
  assert.equal(s.f.tabs_.length, 0, "a Chrome with no tab");
  assert.ok(!lines.some((l) => l.includes(SECRET) || l.includes(NAME) || l.includes(HOST)), "no log line holds a cookie");
});

test("session_cookies_read leaves out a cookie of another store that a read of store 0 gives", async () => {
  const s = await setup();
  s.f.impl["cookies.getAll"] = async (filter) => (filter.partitionKey ? [] : [structuredClone(otrSession), structuredClone(plainSession)]);
  const res = await s.main({ t: "req", id: "sc5", op: "session_cookies_read" });
  assert.deepEqual(res, { t: "res", id: "sc5", ok: true, data: { cookies: [plainC2] } });
  assert.deepEqual(s.f.callsTo("cookies.getAll").map(([f]) => f.storeId), ["0", "0"]);
});

test("session_cookies_read: a Chrome call that fails answers cookies failed, with no cookie in the error", async () => {
  const s = await setup({ cookies: [plainSession] });
  s.f.impl["cookies.getAll"] = async (filter) => {
    if (filter.partitionKey) throw new Error("boom " + NAME);
    return [structuredClone(plainSession)];
  };
  assert.deepEqual(await s.main({ t: "req", id: "sc2", op: "session_cookies_read" }), { t: "res", id: "sc2", ok: false, error: "cookies failed" });
});

test("session_cookies_read: a read that runs out of SESSION_COOKIES_MS answers cookies failed, before the link's 9 s timeout", async () => {
  const t = fakeTimers();
  const f = makeFakeChrome();
  f.impl["cookies.getAll"] = () => new Promise(() => {});
  let settled = null;
  readSessionCookies(f.chrome, { id: "x" }, t).then((v) => (settled = { v }), (e) => (settled = { e }));
  await flush();
  assert.deepEqual(t.timers.filter((x) => !x.cleared).map((x) => x.ms), [SESSION_COOKIES_MS]);
  assert.equal(settled, null);
  t.fire(SESSION_COOKIES_MS);
  await flush();
  assert.ok(settled && settled.e, "the read answered at its time");
  assert.equal(settled.e.message, "cookies failed");
  assert.equal(SESSION_COOKIES_MS, 8000);
  const link = read("agent/link.js");
  const m = /const DEFAULT_TIMEOUT_MS = (\d+);/.exec(link);
  assert.ok(m && SESSION_COOKIES_MS < Number(m[1]), "the op answers before the link's timeout");
});

// ---- the size ----

test("session_cookies_read: a res over MAX_TO_DAEMON answers session cookies too large in its place; a res at the limit goes as it is", async () => {
  const id = "sc3";
  const big = (value) => ({ ...plainSession, value });
  const resBytes = (value) => Buffer.byteLength(JSON.stringify({ t: "res", id, ok: true, data: { cookies: [{ ...plainC2, value }] } }));
  const fill = MAX_TO_DAEMON - resBytes("");
  assert.equal(resBytes("x".repeat(fill)), MAX_TO_DAEMON);

  const s = await setup({ cookies: [big("x".repeat(fill))] });
  const at = await s.main({ t: "req", id, op: "session_cookies_read" });
  assert.equal(at.ok, true, "a res of exactly MAX_TO_DAEMON bytes is sent");
  assert.equal(at.data.cookies[0].value.length, fill);

  s.f.cookies_ = [big("x".repeat(fill + 1))];
  s.port().posted.length = 0;
  const over = await s.main({ t: "req", id: "sc3", op: "session_cookies_read" });
  assert.deepEqual(over, { t: "res", id, ok: false, error: SESSION_COOKIES_TOO_LARGE });
  assert.equal(SESSION_COOKIES_TOO_LARGE, "session cookies too large");
  assert.ok(s.port().posted.every((m) => Buffer.byteLength(JSON.stringify(m)) <= MAX_TO_DAEMON), "no message over the limit");
  assert.ok(!s.port().posted.some((m) => m.error === "too large"), "never the link's too large");
});

// ---- the set ----

test("session_cookies_set sets each cookie in store 0 with the import's details and no expirationDate, removes nothing, and counts a refused one in failed", async () => {
  const s = await setup({ cookies: [persistent] });
  const cookies = [
    sent(),
    sent({ name: "wide", domain: "." + HOST, hostOnly: false, path: "/app", secure: false, httpOnly: false, sameSite: "unspecified" }),
    sent({ name: "__Host-x", sameSite: "strict" }),
    sent({ name: "chip", domain: "widget.localhost", sameSite: "no_restriction", partitionKey: { topLevelSite: "https://" + HOST, hasCrossSiteAncestor: true } }),
    sent({ name: "refused", domain: "refused.localhost" }),
    sent({ name: "thrown", domain: "thrown.localhost" }),
  ];
  s.f.impl["cookies.set"] = async (d) => {
    if (d.name === "refused") return null;
    if (d.name === "thrown") throw new Error("Failed to parse or set cookie named \"" + d.name + "\".");
    return { ...d };
  };
  const mark = s.f.calls.length;
  let res;
  const lines = await consoleOf(async () => {
    res = await s.main({ t: "req", id: "ss1", op: "session_cookies_set", cookies });
  });
  assert.deepEqual(res, { t: "res", id: "ss1", ok: true, data: { set: 4, failed: 2 } });
  assert.ok(!JSON.stringify(res).includes("refused") && !JSON.stringify(res).includes("thrown"), "no name in the answer");
  const sets = callsSince(s.f, mark);
  assert.ok(sets.every(([p]) => p === "cookies.set"), "only cookies.set: no remove, no window, no tab, no debugger");
  const details = sets.map(([, [d]]) => d);
  assert.deepEqual(details[0], { url: "https://" + HOST + "/", name: NAME, value: SECRET, path: "/", secure: true, httpOnly: true, sameSite: "lax", storeId: "0" });
  assert.deepEqual(details[1], { url: "http://" + HOST + "/app", name: "wide", value: SECRET, path: "/app", secure: false, httpOnly: false, sameSite: "unspecified", domain: "." + HOST, storeId: "0" });
  assert.deepEqual(details[2], { url: "https://" + HOST + "/", name: "__Host-x", value: SECRET, path: "/", secure: true, httpOnly: true, sameSite: "strict", storeId: "0" });
  assert.deepEqual(details[3], {
    url: "https://widget.localhost/", name: "chip", value: SECRET, path: "/", secure: true, httpOnly: true, sameSite: "no_restriction", storeId: "0",
    partitionKey: { topLevelSite: "https://" + HOST, hasCrossSiteAncestor: true },
  });
  assert.equal(details.length, 6);
  for (const d of details) assert.ok(!Object.hasOwn(d, "expirationDate"), "a session cookie: no expirationDate");
  assert.equal(s.f.callsTo("cookies.remove").length, 0);
  assert.deepEqual(s.f.cookies_, [persistent], "the store's other cookie stays");
  assert.ok(!lines.some((l) => l.includes(SECRET) || l.includes(NAME) || l.includes("refused") || l.includes("thrown")), "no log line holds a cookie");
});

test("session_cookies_set: a set that runs out of SESSION_COOKIES_MS starts no more cookies.set; the one that ran out and the rest count in failed", async () => {
  const t = fakeTimers();
  const f = makeFakeChrome();
  let n = 0;
  f.impl["cookies.set"] = (d) => (++n === 2 ? new Promise(() => {}) : Promise.resolve({ ...d }));
  let settled = null;
  setSessionCookies(f.chrome, { cookies: [sent({ name: "a" }), sent({ name: "b" }), sent({ name: "c" }), sent({ name: "d" })] }, t)
    .then((v) => (settled = { v }), (e) => (settled = { e }));
  await flush();
  assert.equal(f.callsTo("cookies.set").length, 2);
  assert.equal(settled, null);
  t.fire(SESSION_COOKIES_MS);
  await flush();
  assert.ok(settled, "the set answered at its time");
  assert.deepEqual(settled.v, { set: 1, failed: 3 });
  assert.equal(f.callsTo("cookies.set").length, 2, "no call after the time ran out");
  assert.ok(t.timers.every((x) => x.cleared), "the timer is cleared");
});

test("session_cookies_set: each rule of the checks answers bad request as a whole, and nothing is set", async () => {
  const bad = [
    ["no cookies", {}],
    ["cookies an object", { cookies: { 0: sent() } }],
    ["cookies a string", { cookies: "[]" }],
    ["cookies null", { cookies: null }],
    ["more than the bound", { cookies: Array.from({ length: MAX_SESSION_COOKIES + 1 }, () => sent()) }],
  ];
  const item = (x) => ({ cookies: [sent({ name: "first" }), x] });
  const drop = (k) => {
    const c = sent();
    delete c[k];
    return c;
  };
  for (const [why, x] of [
    ["an item null", null],
    ["an item a string", "c"],
    ["an item a list", [sent()]],
    ["a number value", sent({ value: 1 })],
    ["no name", drop("name")],
    ["no value", drop("value")],
    ["no domain", drop("domain")],
    ["no path", drop("path")],
    ["a string hostOnly", sent({ hostOnly: "true" })],
    ["no secure", drop("secure")],
    ["no httpOnly", drop("httpOnly")],
    ["session false", sent({ session: false })],
    ["no session", drop("session")],
    ["a sameSite out of the set", sent({ sameSite: "None" })],
    ["no sameSite", drop("sameSite")],
    ["an expirationDate", sent({ expirationDate: 2000000000 })],
    ["an expirationDate of a session cookie, null", sent({ expirationDate: null })],
    ["an expires", sent({ expires: 2000000000 })],
    ["a partitionKey null", sent({ partitionKey: null })],
    ["a partitionKey string", sent({ partitionKey: "https://" + HOST })],
    ["a partitionKey with no topLevelSite", sent({ partitionKey: {} })],
    ["a partitionKey with a string hasCrossSiteAncestor", sent({ partitionKey: { topLevelSite: "https://" + HOST, hasCrossSiteAncestor: "false" } })],
  ]) bad.push([why, item(x)]);
  const f = makeFakeChrome();
  for (const [why, req] of bad) {
    await assert.rejects(setSessionCookies(f.chrome, req), (e) => e.message === "bad request" && !e.message.includes(SECRET), why);
  }
  assert.equal(f.callsTo("cookies.set").length, 0, "nothing set");
  assert.equal(MAX_SESSION_COOKIES, 10000);
  // The bound itself passes; so do an empty list and a partitionKey with no hasCrossSiteAncestor.
  assert.deepEqual(await setSessionCookies(f.chrome, { cookies: Array.from({ length: MAX_SESSION_COOKIES }, () => sent()) }), { set: MAX_SESSION_COOKIES, failed: 0 });
  assert.deepEqual(await setSessionCookies(f.chrome, { cookies: [] }), { set: 0, failed: 0 });
  assert.deepEqual(await setSessionCookies(f.chrome, { cookies: [sent({ partitionKey: { topLevelSite: "https://" + HOST } })] }), { set: 1, failed: 0 });
});

test("through the receiver's link: a bad session_cookies_set answers bad request and sets nothing", async () => {
  const s = await setup();
  const res = await s.main({ t: "req", id: "ss2", op: "session_cookies_set", cookies: [sent(), sent({ expires: 1 })] });
  assert.deepEqual(res, { t: "res", id: "ss2", ok: false, error: "bad request" });
  assert.equal(s.f.callsTo("cookies.set").length, 0);
});

// ---- the queue ----

test("the two requests share channel main's one-request queue: a set waits until a read before it answered", async () => {
  const s = await setup({ cookies: [plainSession] });
  let release;
  s.f.impl["cookies.getAll"] = () => new Promise((r) => (release = r));
  s.sendMain({ t: "req", id: "q1", op: "session_cookies_read" });
  s.sendMain({ t: "req", id: "q2", op: "session_cookies_set", cookies: [sent()] });
  await flush();
  assert.equal(s.f.callsTo("cookies.set").length, 0, "the set waits");
  delete s.f.impl["cookies.getAll"];
  release([]);
  for (let i = 0; i < 20 && s.resOf("q2").length === 0; i++) await flush();
  assert.equal(s.resOf("q1")[0].ok, true);
  assert.deepEqual(s.resOf("q2")[0].data, { set: 1, failed: 0 });
});

// ---- the wiring and the hello ----

test("channel main routes both ops; the hello holds the feature session_cookies, as hello.json does", () => {
  const ops = mainOps(makeFakeChrome().chrome);
  assert.equal(typeof ops.session_cookies_read, "function");
  assert.equal(typeof ops.session_cookies_set, "function");
  assert.ok(FEATURES.includes("session_cookies"));
  assert.deepEqual([...FEATURES], H.hello.features);
  assert.ok(typeof H.sessionCookiesNote === "string" && H.sessionCookiesNote.includes("session_cookies"));
});

// ---- the kept cookies of a program's profile (the feature cookies_keep) ----

const NOW_MS = 1_800_000_000_000;
const now = () => NOW_MS;
const DAY_S = 24 * 60 * 60;

test("session_cookies_set with expires sets each cookie with expirationDate = expires; without it, none", async () => {
  const f = makeFakeChrome();
  const expires = NOW_MS / 1000 + 30 * DAY_S;
  const cookies = [sent(), sent({ name: "wide", domain: "." + HOST, hostOnly: false }), sent({ name: "chip", partitionKey: { topLevelSite: "https://" + HOST } })];
  assert.deepEqual(await setSessionCookies(f.chrome, { cookies, expires }, { now }), { set: 3, failed: 0 });
  const kept = f.callsTo("cookies.set").map(([d]) => d);
  assert.equal(kept.length, 3);
  for (const d of kept) assert.equal(d.expirationDate, expires, "a persistent cookie with the request's end");
  assert.equal(kept[1].domain, "." + HOST);
  assert.deepEqual(kept[2].partitionKey, { topLevelSite: "https://" + HOST });
  const g = makeFakeChrome();
  assert.deepEqual(await setSessionCookies(g.chrome, { cookies }, { now }), { set: 3, failed: 0 });
  for (const [d] of g.callsTo("cookies.set")) assert.ok(!Object.hasOwn(d, "expirationDate"), "without expires: a session cookie");
});

test("session_cookies_set: each bad expires answers bad request as a whole, and nothing is set; the bounds themselves pass", async () => {
  const f = makeFakeChrome();
  const nowS = NOW_MS / 1000;
  for (const [why, expires] of [
    ["a string", String(nowS + DAY_S)],
    ["null", null],
    ["a list", [nowS + DAY_S]],
    ["undefined, but present", undefined],
    ["NaN", NaN],
    ["Infinity", Infinity],
    ["-Infinity", -Infinity],
    ["a past time", nowS - 1],
    ["now itself", nowS],
    ["over 400 days ahead", nowS + MAX_EXPIRES_AHEAD_S + 1],
  ]) {
    await assert.rejects(setSessionCookies(f.chrome, { cookies: [sent()], expires }, { now }), (e) => e.message === "bad request", why);
  }
  assert.equal(f.callsTo("cookies.set").length, 0, "nothing set");
  assert.equal(MAX_EXPIRES_AHEAD_S, 400 * DAY_S);
  assert.deepEqual(await setSessionCookies(f.chrome, { cookies: [sent()], expires: nowS + MAX_EXPIRES_AHEAD_S }, { now }), { set: 1, failed: 0 });
  assert.deepEqual(await setSessionCookies(f.chrome, { cookies: [sent()], expires: nowS + 0.5 }, { now }), { set: 1, failed: 0 });
  // A good expires does not admit an item with its own end.
  await assert.rejects(setSessionCookies(f.chrome, { cookies: [sent({ expirationDate: nowS + DAY_S })], expires: nowS + DAY_S }, { now }), (e) => e.message === "bad request");
});

test("through the receiver's link: session_cookies_set with expires uses the receiver's clock; a past expires answers bad request", async () => {
  const s = await setup();
  const expires = Math.floor(Date.now() / 1000) + 30 * DAY_S;
  const res = await s.main({ t: "req", id: "sk1", op: "session_cookies_set", cookies: [sent()], expires });
  assert.deepEqual(res, { t: "res", id: "sk1", ok: true, data: { set: 1, failed: 0 } });
  assert.equal(s.f.callsTo("cookies.set")[0][0].expirationDate, expires);
  const past = await s.main({ t: "req", id: "sk2", op: "session_cookies_set", cookies: [sent()], expires: Math.floor(Date.now() / 1000) - 60 });
  assert.deepEqual(past, { t: "res", id: "sk2", ok: false, error: "bad request" });
  assert.equal(s.f.callsTo("cookies.set").length, 1);
});

// ---- the read's ends ----

// An end of the service's own form: a UTC day's start + 31 days + 0.5 s.
const E = 1_800_000_000 - (1_800_000_000 % 86_400) + 31 * 86_400 + 0.5;
const persistentAt = (name, expirationDate) => ({ name, value: SECRET + "-" + name, domain: HOST, hostOnly: true, path: "/", secure: true, httpOnly: true, sameSite: "lax", session: false, expirationDate, storeId: "0" });

test("session_cookies_read with ends also answers each persistent cookie of store 0 whose end is within 0.001 s of one of ends, in C2's form with its expirationDate; a whole second or another fraction is not read", async () => {
  const f = makeFakeChrome();
  f.cookies_ = [plainSession, persistentAt("ours", E), persistentAt("near", E + 0.0005), persistentAt("whole", E - 0.5), persistentAt("fraction", E + 0.123), persistentAt("far", E + 86_400), { ...persistentAt("otr", E), storeId: "1" }];
  const got = await readSessionCookies(f.chrome, { id: "x", ends: [E, E + 86_400 * 2] }, { now });
  assert.deepEqual(got.cookies.map((c) => c.name), [NAME, "ours", "near"]);
  assert.deepEqual(got.cookies[1], { name: "ours", value: SECRET + "-ours", domain: HOST, hostOnly: true, path: "/", secure: true, httpOnly: true, sameSite: "lax", session: false, expirationDate: E });
  assert.deepEqual((await readSessionCookies(f.chrome, { id: "y" }, { now })).cookies.map((c) => c.name), [NAME], "without ends: the session cookies only");
  assert.deepEqual([MAX_READ_ENDS, END_MATCH_S], [64, 0.001]);
});

test("session_cookies_read: each bad ends answers bad request as a whole, with no Chrome call; the bounds pass", async () => {
  const f = makeFakeChrome();
  const nowS = NOW_MS / 1000;
  for (const [why, ends] of [
    ["null", null], ["a number", E], ["an empty list", []], ["more than the bound", Array.from({ length: MAX_READ_ENDS + 1 }, (_, i) => E + i)],
    ["a string", [String(E)]], ["NaN", [NaN]], ["Infinity", [Infinity]], ["a past time", [nowS - 1]], ["now itself", [nowS]],
    ["over 400 days ahead", [nowS + MAX_EXPIRES_AHEAD_S + 1]], ["one bad among good ones", [E, "x"]],
  ]) {
    await assert.rejects(readSessionCookies(f.chrome, { id: "x", ends }, { now }), (e) => e.message === "bad request", why);
  }
  assert.equal(f.calls.filter(([p]) => p.startsWith("cookies.")).length, 0, "no Chrome call");
  assert.deepEqual(await readSessionCookies(f.chrome, { id: "x", ends: Array.from({ length: MAX_READ_ENDS }, (_, i) => nowS + 1 + i) }, { now }), { cookies: [] });
  assert.deepEqual(await readSessionCookies(f.chrome, { id: "x", ends: [nowS + MAX_EXPIRES_AHEAD_S] }, { now }), { cookies: [] });
});

// ---- cookies_remove ----

test("the cookie rule is agent-browser's (its seed.ts cookieFor, the same cases): a host-only cookie of the host or a host under it, a domain cookie of such a host or of a parent domain of the host", () => {
  const c = (name, domain) => ({ name, domain });
  const shared = [c("host", "example.com"), c("dom", ".example.com"), c("login", "login.example.org"), c("parent", ".example.org"), c("deep", "a.login.example.org"),
    c("other", "other.example.org"), c("far", ".far.example"), c("wwwhost", "www.example.net")];
  assert.deepEqual(shared.filter((x) => ["example.com", "login.example.org"].some((h) => cookieFor(x, h))).map((x) => x.name), ["host", "dom", "login", "parent", "deep"]);
  assert.equal(cookieFor(c("x", "other.example.org"), "login.example.org"), false, "a sibling host-only cookie");
  assert.equal(cookieFor(c("x", ".example.org"), "login.example.org"), true, "a parent domain's cookie goes to the named host");
  assert.equal(cookieFor(c("x", "example.org"), "login.example.org"), false, "a host-only cookie of the parent does not");
  assert.equal(cookieFor(c("x", ".sub.example.com"), "example.com"), true, "a domain cookie of a host under the named host");
  assert.equal(cookieFor(c("x", "badexample.com"), "example.com"), false, "no suffix match without a dot");
});

// The store for cookies_remove: the hosts suno-5c1e.example, eleven-5c1e.example and app.labs-5c1e.example.
const R = "suno-5c1e.example";
const ck = (over) => ({ name: NAME, value: SECRET, domain: R, hostOnly: true, path: "/", secure: true, httpOnly: true, sameSite: "lax", session: true, storeId: "0", ...over });
const goes = [
  ck({ name: "host-session" }),
  ck({ name: "host-persistent", session: false, expirationDate: 2000000000 }),
  ck({ name: "dot-host", domain: "." + R, hostOnly: false }),
  ck({ name: "sub", domain: "studio." + R }),
  ck({ name: "dot-sub", domain: ".a.b." + R, hostOnly: false }),
  ck({ name: "parted", partitionKey: { topLevelSite: "https://other-5c1e.example" } }),
  ck({ name: "other-host-of-list", domain: "eleven-5c1e.example" }),
  ck({ name: "labs-parent", domain: ".labs-5c1e.example", hostOnly: false }),
];
const stays = [
  ck({ name: "parent", domain: ".parent-5c1e.example", hostOnly: false }),
  ck({ name: "labs-host-only", domain: "labs-5c1e.example" }),
  ck({ name: "other", domain: "other-5c1e.example" }),
  ck({ name: "suffix-only", domain: "not" + R }),
  ck({ name: "incognito", storeId: "1" }),
  ck({ name: "other-site-parted", domain: "widget-5c1e.example", partitionKey: { topLevelSite: "https://" + R } }),
];
const HOSTS3 = [R, "eleven-5c1e.example", "app.labs-5c1e.example"];

test("cookies_remove removes by the cookie rule: each cookie, session or persistent, partitioned or not, that a host gets (a parent-domain cookie too), in store 0 only; a cookie of another site partitioned under a host stays; it opens no window and logs no cookie or host", async () => {
  const s = await setup({ cookies: [...goes, ...stays] });
  s.f.liveCookies = true;
  s.f.tabs_.push({ id: 900, incognito: true, windowId: 9, url: "about:blank" });
  const mark = s.f.calls.length;
  let res;
  const lines = await consoleOf(async () => {
    res = await s.main({ t: "req", id: "cr1", op: "cookies_remove", hosts: HOSTS3 });
  });
  assert.deepEqual(res, { t: "res", id: "cr1", ok: true, data: { removed: goes.length, failed: 0 } });
  assert.deepEqual(s.f.cookies_.map((c) => c.name).sort(), stays.map((c) => c.name).sort(), "only the cookies that the hosts get go");
  const calls = callsSince(s.f, mark);
  assert.deepEqual(calls.slice(0, 2), [["cookies.getAll", [{ storeId: "0" }]], ["cookies.getAll", [{ storeId: "0", partitionKey: {} }]]]);
  assert.deepEqual(calls.slice(-2), [["cookies.getAll", [{ storeId: "0" }]], ["cookies.getAll", [{ storeId: "0", partitionKey: {} }]]], "the second read");
  assert.ok(calls.slice(2, -2).every(([p, [d]]) => p === "cookies.remove" && d.storeId === "0"), "only removes of store 0: no window, no tab, no debugger, no set-back");
  const urls = calls.filter(([p]) => p === "cookies.remove").map(([, [d]]) => [d.name, d.url]);
  assert.deepEqual(urls, [
    ["host-session", "https://suno-5c1e.example/"], ["host-persistent", "https://suno-5c1e.example/"], ["dot-host", "https://suno-5c1e.example/"],
    ["sub", "https://studio.suno-5c1e.example/"], ["dot-sub", "https://a.b.suno-5c1e.example/"],
    ["other-host-of-list", "https://eleven-5c1e.example/"], ["labs-parent", "https://labs-5c1e.example/"], ["parted", "https://suno-5c1e.example/"],
  ], "the partitioned read comes second");
  const parted = calls.find(([p, [d]]) => p === "cookies.remove" && d.name === "parted");
  assert.deepEqual(parted[1][0].partitionKey, { topLevelSite: "https://other-5c1e.example" }, "the partitioned cookie goes with its key");
  assert.ok(!JSON.stringify(res).includes(R), "no host in the answer");
  assert.ok(!lines.some((l) => l.includes(SECRET) || l.includes(NAME) || l.includes(R)), "no log line holds a cookie or a host");
});

test("cookies_remove with keep: a cookie that a host of keep gets by the cookie rule stays, also a parent-domain one; keep may be empty", async () => {
  const f = makeFakeChrome();
  f.liveCookies = true;
  f.cookies_ = [ck({ name: "host" }), ck({ name: "dot-host", domain: "." + R, hostOnly: false }), ck({ name: "www", domain: "www." + R }), ck({ name: "studio", domain: "studio." + R }),
    ck({ name: "labs-parent", domain: ".labs-5c1e.example", hostOnly: false })];
  const res = await removeCookies(f.chrome, { hosts: [R, "app.labs-5c1e.example"], keep: ["www." + R, "other.labs-5c1e.example"] });
  assert.deepEqual(res, { removed: 2, failed: 0 });
  assert.deepEqual(f.cookies_.map((c) => c.name).sort(), ["dot-host", "labs-parent", "www"], "the kept hosts' cookies stay");
  f.cookies_ = [ck({ name: "host" })];
  assert.deepEqual(await removeCookies(f.chrome, { hosts: [R], keep: [] }), { removed: 1, failed: 0 });
});

test("cookies_remove sets back what Chrome's remove took beside the set (a same-name cookie of a parent domain, with its own end), with literal URLs; a set cookie that an earlier call took counts as removed", async () => {
  const P1 = ck({ name: "sid", domain: ".suno-5c1e.example", hostOnly: false, session: false, expirationDate: 2000000000.5, httpOnly: false, sameSite: "no_restriction" });
  const W1 = ck({ name: "sid", domain: "www.suno-5c1e.example" });
  const s = await setup({ cookies: [ck({ name: "sid", domain: "app.suno-5c1e.example", path: "/app" }), ck({ name: "sid", domain: "app.suno-5c1e.example" }), P1,
    ck({ name: "plain", domain: "app.suno-5c1e.example", secure: false }), W1] });
  s.f.liveCookies = true;
  const mark = s.f.calls.length;
  const res = await s.main({ t: "req", id: "cr3", op: "cookies_remove", hosts: ["app.suno-5c1e.example"], keep: ["www.suno-5c1e.example"] });
  assert.deepEqual(res.data, { removed: 3, failed: 0 }, "the second sid went with the first call: removed, not failed");
  const calls = callsSince(s.f, mark);
  assert.deepEqual(calls.filter(([p]) => p === "cookies.remove").map(([, [d]]) => [d.url, d.name]), [
    ["https://app.suno-5c1e.example/app", "sid"], ["https://app.suno-5c1e.example/", "sid"], ["http://app.suno-5c1e.example/", "plain"],
  ]);
  assert.deepEqual(calls.filter(([p]) => p === "cookies.set").map(([, [d]]) => d), [{
    url: "https://suno-5c1e.example/", name: "sid", value: SECRET, path: "/", secure: true, httpOnly: false, sameSite: "no_restriction",
    domain: ".suno-5c1e.example", expirationDate: 2000000000.5, storeId: "0",
  }], "only the parent-domain twin goes back, with its own end");
  const byName = (c) => `${c.name}@${c.domain}${c.path}`;
  assert.deepEqual(s.f.cookies_.map(byName).sort(), [byName(P1), byName(W1)].sort());
  assert.equal(s.f.cookies_.find((c) => c.domain === ".suno-5c1e.example").expirationDate, 2000000000.5);
});

test("cookies_remove sets back only a cookie of a name of the set: a cookie of another name that is gone after the removals (a page took it meanwhile) stays gone", async () => {
  const f = makeFakeChrome();
  const target = ck({ name: "sid", domain: "app." + R }), other = ck({ name: "page-own", domain: "www." + R });
  let reads = 0;
  f.impl["cookies.getAll"] = async (filter) => (filter.partitionKey ? [] : ++reads === 1 ? [structuredClone(target), structuredClone(other)] : []);
  assert.deepEqual(await removeCookies(f.chrome, { hosts: ["app." + R] }), { removed: 1, failed: 0 });
  assert.equal(f.callsTo("cookies.set").length, 0, "nothing set back");
});

test("cookies_remove: a refused or a thrown removal of a cookie that stays counts in failed, and the work goes on; a first read that fails removes nothing, and a second read that fails answers cookies failed", async () => {
  const s = await setup({ cookies: [ck({ name: "a" }), ck({ name: "refused" }), ck({ name: "thrown" }), ck({ name: "b" })] });
  s.f.liveCookies = true;
  s.f.impl["cookies.remove"] = async (d) => {
    if (d.name === "refused") return null;
    if (d.name === "thrown") throw new Error("boom " + d.name);
    s.f.cookies_ = s.f.cookies_.filter((c) => c.name !== d.name);
    return { ...d };
  };
  const res = await s.main({ t: "req", id: "cr2", op: "cookies_remove", hosts: [R] });
  assert.deepEqual(res, { t: "res", id: "cr2", ok: true, data: { removed: 2, failed: 2 } });
  assert.equal(s.f.callsTo("cookies.remove").length, 4);

  const g = makeFakeChrome();
  g.cookies_ = [ck({ name: "a" })];
  g.impl["cookies.getAll"] = async (filter) => {
    if (filter.partitionKey) throw new Error("boom");
    return [ck({ name: "a" })];
  };
  await assert.rejects(removeCookies(g.chrome, { hosts: [R] }), (e) => e.message === "cookies failed");
  assert.equal(g.callsTo("cookies.remove").length, 0);

  const h = makeFakeChrome();
  h.liveCookies = true;
  h.cookies_ = [ck({ name: "a" })];
  let reads = 0;
  h.impl["cookies.getAll"] = async (filter) => {
    if (++reads > 2) throw new Error("boom");
    return filter.partitionKey ? [] : structuredClone(h.cookies_);
  };
  await assert.rejects(removeCookies(h.chrome, { hosts: [R] }), (e) => e.message === "cookies failed");
  assert.equal(h.callsTo("cookies.remove").length, 1, "the removal took place");
});

test("cookies_remove: bad hosts or keep answer bad request as a whole, with no Chrome call; the bounds pass", async () => {
  const f = makeFakeChrome();
  const many = (n) => Array.from({ length: n }, (_, i) => `h${i}.example`);
  const badHosts = [
    ["a number", [R, 1]], ["null", [null]], ["uppercase", ["Suno-5c1e.example"]], ["a trailing dot", [R + "."]], ["one label", ["localhost"]],
    ["an IP address", ["127.0.0.1"]], ["a port", [R + ":443"]], ["a scheme", ["https://" + R]], ["a path", [R + "/x"]], ["a space", [" " + R]],
    ["a wildcard", ["*." + R]], ["an underscore", ["a_b.example"]], ["Unicode, not punycode", ["bücher.example"]], ["an empty label", ["a..example"]],
  ];
  for (const [why, hosts] of [["no hosts", undefined], ["hosts a string", R], ["hosts an object", { 0: R }], ["an empty list", []], ["more than the bound", many(MAX_REMOVE_HOSTS + 1)], ...badHosts]) {
    await assert.rejects(removeCookies(f.chrome, { hosts }), (e) => e.message === "bad request", why);
  }
  for (const [why, keep] of [["keep null", null], ["keep a string", R], ["keep over the bound", many(MAX_REMOVE_HOSTS + 1)], ...badHosts.map(([w, k]) => ["keep: " + w, k])]) {
    await assert.rejects(removeCookies(f.chrome, { hosts: [R], keep }), (e) => e.message === "bad request", why);
  }
  assert.equal(f.calls.filter(([p]) => p.startsWith("cookies.")).length, 0, "no Chrome call");
  assert.equal(MAX_REMOVE_HOSTS, 64);
  assert.deepEqual(await removeCookies(f.chrome, { hosts: many(MAX_REMOVE_HOSTS), keep: many(MAX_REMOVE_HOSTS) }), { removed: 0, failed: 0 });
  assert.deepEqual(await removeCookies(f.chrome, { hosts: ["xn--bcher-kva.example"] }), { removed: 0, failed: 0 });
});

test("cookies_remove: the first read and the removals have COOKIES_REMOVE_MS, the second read and the set-backs COOKIES_RESTORE_MS; removals that run out start no more calls and the second read counts the set; a second read that runs out answers cookies failed", async () => {
  assert.equal(COOKIES_REMOVE_MS + COOKIES_RESTORE_MS, SESSION_COOKIES_MS);
  const t = fakeTimers();
  const f = makeFakeChrome();
  f.cookies_ = [ck({ name: "a" }), ck({ name: "b" }), ck({ name: "c" })];
  let n = 0;
  f.impl["cookies.remove"] = (d) => {
    if (++n === 2) return new Promise(() => {});
    f.cookies_ = f.cookies_.filter((c) => c.name !== d.name);
    return Promise.resolve({ ...d });
  };
  let settled = null;
  removeCookies(f.chrome, { hosts: [R] }, t).then((v) => (settled = { v }), (e) => (settled = { e }));
  await flush();
  assert.equal(f.callsTo("cookies.remove").length, 2);
  assert.equal(settled, null);
  t.fire(COOKIES_REMOVE_MS);
  await flush();
  assert.deepEqual(settled.v, { removed: 1, failed: 2 });
  assert.equal(f.callsTo("cookies.remove").length, 2, "no call after the time ran out");
  assert.ok(t.timers.every((x) => x.cleared), "the timers are cleared");

  const u = fakeTimers();
  const g = makeFakeChrome();
  g.cookies_ = [ck({ name: "a" })];
  let reads = 0;
  g.impl["cookies.getAll"] = (filter) => (++reads > 2 ? new Promise(() => {}) : Promise.resolve(filter.partitionKey ? [] : structuredClone(g.cookies_)));
  let late = null;
  removeCookies(g.chrome, { hosts: [R] }, u).then((v) => (late = { v }), (e) => (late = { e }));
  await flush();
  assert.equal(late, null);
  u.fire(COOKIES_RESTORE_MS);
  await flush();
  assert.equal(late?.e?.message, "cookies failed");
});

test("channel main routes cookies_remove; the hello holds the feature cookies_keep, as hello.json does", () => {
  const ops = mainOps(makeFakeChrome().chrome);
  assert.equal(typeof ops.cookies_remove, "function");
  assert.ok(FEATURES.includes("cookies_keep"));
  assert.deepEqual([...FEATURES], H.hello.features);
  assert.ok(typeof H.cookiesKeepNote === "string" && H.cookiesKeepNote.includes("cookies_keep"));
});
