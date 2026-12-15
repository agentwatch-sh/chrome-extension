import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  MAX_SESSION_COOKIES, SESSION_COOKIES_MS, SESSION_COOKIES_TOO_LARGE, readSessionCookies, setSessionCookies,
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
