// C4, the session cookies. The worker calls chrome.cookies only: no window, no tab, no debugger. No log line, error
// or name holds a cookie's name, value or domain.
import { call } from "./attach.js";
import { BAD_REQUEST, COOKIES_FAILED, toPayloadCookie } from "./act.js";
import { dedupe, toSetDetails } from "./lib/cookies.js";
import { jsonTooLarge } from "./wire.js";

export const MAX_SESSION_COOKIES = 10000;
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

export async function readSessionCookies(chrome, req, opts = {}) {
  const time = budget(opts);
  let cookies;
  try {
    const plain = await time.within(() => chrome.cookies.getAll({ storeId: DEFAULT_STORE }));
    const parted = await time.within(() => chrome.cookies.getAll({ storeId: DEFAULT_STORE, partitionKey: {} }));
    if (!Array.isArray(plain) || !Array.isArray(parted)) throw new Error(COOKIES_FAILED);
    cookies = dedupe([...plain, ...parted])
      .filter((c) => c.session === true && (c.storeId ?? DEFAULT_STORE) === DEFAULT_STORE)
      .map(toPayloadCookie);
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
  const time = budget(opts);
  let set = 0;
  try {
    for (const c of list) {
      if (time.over) break;
      const ok = await time.within(() => chrome.cookies.set({ ...toSetDetails(c), storeId: DEFAULT_STORE })).then(Boolean, () => false);
      if (ok) set += 1;
    }
  } finally {
    time.end();
  }
  return { set, failed: list.length - set };
}
