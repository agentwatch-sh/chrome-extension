// C4, the session cookies. The worker calls chrome.cookies only: no window, no tab, no debugger. No log line, error
// or name holds a cookie's name, value or domain, or a host of cookies_remove.
import { call } from "./attach.js";
import { BAD_REQUEST, COOKIES_FAILED, toPayloadCookie } from "./act.js";
import { dedupe, inScope, toRemoveDetails, toSetDetails } from "./lib/cookies.js";
import { normalizeEntry } from "./lib/domains.js";
import { jsonTooLarge } from "./wire.js";

export const MAX_SESSION_COOKIES = 10000;
// Chrome caps a cookie's end at 400 days after its set.
export const MAX_EXPIRES_AHEAD_S = 400 * 24 * 60 * 60;
export const MAX_REMOVE_HOSTS = 64;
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

function goodExpires(x, nowMs) {
  return typeof x === "number" && Number.isFinite(x) && x * 1000 > nowMs && x - nowMs / 1000 <= MAX_EXPIRES_AHEAD_S;
}

function budget(opts) {
  const setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer || ((h) => clearTimeout(h));
  const b = { over: false };
  let handle;
  const out = new Promise((_, reject) => {
    handle = setTimer(() => {
      b.over = true;
      reject(new Error("out"));
    }, SESSION_COOKIES_MS);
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
async function readStore(chrome, time) {
  const plain = await time.within(() => chrome.cookies.getAll({ storeId: DEFAULT_STORE }));
  const parted = await time.within(() => chrome.cookies.getAll({ storeId: DEFAULT_STORE, partitionKey: {} }));
  if (!Array.isArray(plain) || !Array.isArray(parted)) throw new Error(COOKIES_FAILED);
  return dedupe([...plain, ...parted]).filter((c) => (c.storeId ?? DEFAULT_STORE) === DEFAULT_STORE);
}

export async function readSessionCookies(chrome, req, opts = {}) {
  const time = budget(opts);
  let cookies;
  try {
    cookies = (await readStore(chrome, time)).filter((c) => c.session === true).map(toPayloadCookie);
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
  if (!Array.isArray(hosts) || hosts.length < 1 || hosts.length > MAX_REMOVE_HOSTS || !hosts.every(isHost)) throw new Error(BAD_REQUEST);
  const time = budget(opts);
  let removed = 0;
  let doomed;
  try {
    try {
      doomed = (await readStore(chrome, time)).filter((c) => hosts.some((h) => inScope(c, h)));
    } catch {
      throw new Error(COOKIES_FAILED);
    }
    for (const c of doomed) {
      if (time.over) break;
      const ok = await time.within(() => chrome.cookies.remove({ ...toRemoveDetails(c), storeId: DEFAULT_STORE })).then(Boolean, () => false);
      if (ok) removed += 1;
    }
  } finally {
    time.end();
  }
  return { removed, failed: doomed.length - removed };
}
