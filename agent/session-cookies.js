// C4, the session cookies. The worker calls chrome.cookies only: no window, no tab, no debugger. No log line, error
// or name holds a cookie's name, value or domain, or a host of cookies_remove.
import { call } from "./attach.js";
import { BAD_REQUEST, COOKIES_FAILED, toPayloadCookie } from "./act.js";
import { cookieKey, dedupe, toRemoveDetails, toSetDetails } from "./lib/cookies.js";
import { normalizeEntry } from "./lib/domains.js";
import { jsonTooLarge } from "./wire.js";

export const MAX_SESSION_COOKIES = 10000;
// Chrome caps a cookie's end at 400 days after its set.
export const MAX_EXPIRES_AHEAD_S = 400 * 24 * 60 * 60;
export const MAX_REMOVE_HOSTS = 64;
export const MAX_READ_ENDS = 64;
// Chrome keeps an end in microseconds; the caller's ends carry a half second (C4, the field ends).
export const END_MATCH_S = 0.001;
// The two parts of SESSION_COOKIES_MS of a cookies_remove: the first read and the removals, then the second read and the
// set-backs.
export const COOKIES_REMOVE_MS = 6000;
export const COOKIES_RESTORE_MS = 2000;
// Below the link's answer "timeout" for a main request (link.js, 9 s), so a set starts no cookies.set call after its
// answer, when the queue's next request (an import) can run.
export const SESSION_COOKIES_MS = 8000;
export const SESSION_COOKIES_TOO_LARGE = "session cookies too large";
const DEFAULT_STORE = "0";
const SAME_SITE = new Set(["no_restriction", "lax", "strict", "unspecified"]);

const isObject = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

// C2's cookie form, session only: no expirationDate (and no expires, CDP's name for it).
function isSessionCookie(c) {
  if (!isObject(c) || Object.hasOwn(c, "expirationDate") || Object.hasOwn(c, "expires")) return false;
  if (!["name", "value", "domain", "path"].every((k) => typeof c[k] === "string")) return false;
  if (!["hostOnly", "secure", "httpOnly"].every((k) => typeof c[k] === "boolean")) return false;
  if (c.session !== true || !SAME_SITE.has(c.sameSite)) return false;
  if (!Object.hasOwn(c, "partitionKey")) return true;
  const pk = c.partitionKey;
  return isObject(pk) && typeof pk.topLevelSite === "string" &&
    (!Object.hasOwn(pk, "hasCrossSiteAncestor") || typeof pk.hasCrossSiteAncestor === "boolean");
}

// A host in C5's form, as bridge.mergeGuard takes it.
const isHost = (h) => typeof h === "string" && normalizeEntry(h).ok && normalizeEntry(h).entry === h;
const hostList = (v, min) => Array.isArray(v) && v.length >= min && v.length <= MAX_REMOVE_HOSTS && v.every(isHost);

function goodExpires(x, nowMs) {
  return typeof x === "number" && Number.isFinite(x) && x * 1000 > nowMs && x - nowMs / 1000 <= MAX_EXPIRES_AHEAD_S;
}

const goodEnds = (v, nowMs) => Array.isArray(v) && v.length >= 1 && v.length <= MAX_READ_ENDS && v.every((x) => goodExpires(x, nowMs));

/**
 * agent-browser's cookie rule (its seed.ts cookieFor): Chrome would send the cookie to `host` or to a host under it. A
 * host-only cookie (a domain with no leading ".") goes to its host only; a domain cookie to its domain and each host under it.
 */
export function cookieFor(c, host) {
  const d = c.domain.replace(/^\./, "").toLowerCase();
  const match = (a, b) => a === b || a.endsWith("." + b);
  if (!c.domain.startsWith(".")) return match(d, host);
  return match(d, host) || match(host, d);
}

function budget(opts, ms = SESSION_COOKIES_MS) {
  const setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer || ((h) => clearTimeout(h));
  const b = { over: false };
  let handle;
  const out = new Promise((_, reject) => {
    handle = setTimer(() => {
      b.over = true;
      reject(new Error("out"));
    }, ms);
  });
  out.catch(() => {});
  b.within = (fn) => {
    const work = call(fn);
    work.catch(() => {});
    return Promise.race([work, out]);
  };
  b.end = () => clearTimer(handle);
  return b;
}

// Every cookie of the default store, partitioned or not, each once.
export async function readStore(chrome, time) {
  const plain = await time.within(() => chrome.cookies.getAll({ storeId: DEFAULT_STORE }));
  const parted = await time.within(() => chrome.cookies.getAll({ storeId: DEFAULT_STORE, partitionKey: {} }));
  if (!Array.isArray(plain) || !Array.isArray(parted)) throw new Error(COOKIES_FAILED);
  return dedupe([...plain, ...parted]).filter((c) => (c.storeId ?? DEFAULT_STORE) === DEFAULT_STORE);
}

// cookies.remove takes each cookie of its name that a request to its URL would carry (Chromium's CookieDeletionFilter
// with url and cookie_name): also one of a parent domain or a shorter path, and the host-only or domain twin.
export function takenBeside(before, after, set) {
  const present = new Set(after.map(cookieKey));
  const inSet = new Set(set.map(cookieKey));
  const names = new Set(set.map((c) => c.name));
  return before.filter((c) => !inSet.has(cookieKey(c)) && names.has(c.name) && !present.has(cookieKey(c)));
}

export const setBackDetails = (c) => ({ ...toSetDetails(c), storeId: DEFAULT_STORE });

export async function readSessionCookies(chrome, req, opts = {}) {
  const ends = Object.hasOwn(req, "ends") ? req.ends : null;
  if (Object.hasOwn(req, "ends") && !goodEnds(ends, (opts.now ?? Date.now)())) throw new Error(BAD_REQUEST);
  const ours = (c) => ends !== null && c.session !== true && typeof c.expirationDate === "number" && ends.some((e) => Math.abs(c.expirationDate - e) <= END_MATCH_S);
  const time = budget(opts);
  let cookies;
  try {
    cookies = (await readStore(chrome, time)).filter((c) => c.session === true || ours(c)).map(toPayloadCookie);
  } catch {
    throw new Error(COOKIES_FAILED);
  } finally {
    time.end();
  }
  const answer = { cookies };
  if (jsonTooLarge({ t: "res", id: req.id, ok: true, data: answer })) throw new Error(SESSION_COOKIES_TOO_LARGE);
  return answer;
}

export async function setSessionCookies(chrome, req, opts = {}) {
  const list = req.cookies;
  if (!Array.isArray(list) || list.length > MAX_SESSION_COOKIES || !list.every(isSessionCookie)) throw new Error(BAD_REQUEST);
  const keep = Object.hasOwn(req, "expires");
  if (keep && !goodExpires(req.expires, (opts.now ?? Date.now)())) throw new Error(BAD_REQUEST);
  const time = budget(opts);
  let set = 0;
  try {
    for (const c of list) {
      if (time.over) break;
      const details = { ...toSetDetails(c), storeId: DEFAULT_STORE };
      if (keep) details.expirationDate = req.expires;
      const ok = await time.within(() => chrome.cookies.set(details)).then(Boolean, () => false);
      if (ok) set += 1;
    }
  } finally {
    time.end();
  }
  return { set, failed: list.length - set };
}

export async function removeCookies(chrome, req, opts = {}) {
  const hosts = req.hosts;
  const keep = Object.hasOwn(req, "keep") ? req.keep : [];
  if (!hostList(hosts, 1) || !hostList(keep, 0)) throw new Error(BAD_REQUEST);
  const first = budget(opts, COOKIES_REMOVE_MS);
  let before;
  let doomed;
  try {
    try {
      before = await readStore(chrome, first);
    } catch {
      throw new Error(COOKIES_FAILED);
    }
    doomed = before.filter((c) => hosts.some((h) => cookieFor(c, h)) && !keep.some((k) => cookieFor(c, k)));
    for (const c of doomed) {
      if (first.over) break;
      // Chrome removes each cookie of this name that a request to this URL would carry: the second read finds the others.
      await first.within(() => chrome.cookies.remove({ ...toRemoveDetails(c), storeId: DEFAULT_STORE })).catch(() => null);
    }
  } finally {
    first.end();
  }
  const second = budget(opts, COOKIES_RESTORE_MS);
  try {
    let after;
    try {
      after = await readStore(chrome, second);
    } catch {
      throw new Error(COOKIES_FAILED);
    }
    for (const c of takenBeside(before, after, doomed)) {
      if (second.over) break;
      await second.within(() => chrome.cookies.set(setBackDetails(c))).catch(() => null);
    }
    const present = new Set(after.map(cookieKey));
    const removed = doomed.filter((c) => !present.has(cookieKey(c))).length;
    return { removed, failed: doomed.length - removed };
  } finally {
    second.end();
  }
}
