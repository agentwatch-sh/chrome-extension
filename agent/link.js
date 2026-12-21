// The receiver's native link to the daemon (contract C4). Two channels share it:
// "main" runs its requests one at a time in arrival order (an import can take
// 115 s); "bridge" starts each request as soon as it is joined, so a bridge
// request never waits behind an import or behind another bridge request.
import { CHANNELS, ChannelJoiner, MAX_RESULT, RESULT_PART_BYTES, jsonTooLarge, splitBytes } from "./wire.js";

const HOST_NAME = "sh.agentwatch.browser";
// Chrome stops a worker after 30 s with no event and no extension API call, and
// a pending timer does not keep it: a reconnect timer of 30 s or more can die
// with the worker. In a Chrome with no window no tab event starts the worker
// again, so the cap stays 10 s below that limit; each connectNative call
// restarts the idle time.
const MAX_DELAY_MS = 20000;
// The daemon waits 10 s (ping, set_scopes) and 120 s (import, export_storage); answer just before.
// A set_scopes that runs longer goes on (allowlist.js runs one at a time),
// and the daemon sends its object again. The bridge sets the wait of each
// bridge request itself (C10).
const TIMEOUT_MS = { import: 115000, export_storage: 115000 };
const DEFAULT_TIMEOUT_MS = 9000;
// The native host drops a message while its daemon socket is down, and it says
// {"t":"link","up":true} after each socket connect. So a notice (blocked) waits
// from a disconnect, or from a connect, to the next link up, and follows that
// hello. At most MAX_WAITING wait; the oldest gives way. A hello or a res never
// waits: a res belongs to its connection. The host sends no "down", so a notice
// during a daemon outage of a running host still reaches only the host, which
// drops it.
const MAX_WAITING = 100;
// The hello's features (C4): "scopes" says that the receiver speaks
// set_scopes, so a new daemon never sends it the old set_allowlist; "act"
// says that it has the act of the stored sign-ins (the act window, act_rules,
// act_cookies and act_end), so the service starts an act only with it;
// "fetch" says that it has PageFetch's fetch window (the mark fetch of
// windows.create, its rules and fetch_end), so the service fetches only with
// it; "pay" says that it has the pay act's requests of the secure card
// checkout (pay_cookies_copy and pay_merchant_block, C4); "export_storage"
// says that it has the storage export (C4); "travel_scopes" says that its
// repo shape also takes a remote scope with "*" (C4, the repo profiles);
// "job" says that it has the triggered jobs' job window (the mark job of
// windows.create, job_cookies, job_end, the downloads ops on a job's items
// and downloads.erase), so the service runs a job only with it;
// "self_reload" says that the receiver reloads itself once when its program
// is older than its manifest (C4); the service only logs it;
// "session_cookies" says that it has session_cookies_read and
// session_cookies_set (C4, the session cookies), so the service reads and
// sets a profile's session cookies with them and opens no window;
// "cookies_keep" says that session_cookies_set takes expires and that it has
// cookies_remove (C4, the session cookies), so the service keeps a program's
// sign-ins on disk with them; "addresses" says that it applies set_scopes'
// addresses (C4), so the service sends that key only to it; "close_all" says
// that it has close_all (C4, the close before a stop), so the service closes
// every window with it before it stops the Chrome. A reader tests each
// feature for membership.
export const FEATURES = Object.freeze(["scopes", "act", "fetch", "pay", "blanket", "repo_scopes", "export_storage", "travel_scopes", "job", "self_reload", "session_cookies", "cookies_keep", "addresses", "close_all"]);

// The daemon drops the link at a message over MAX_TO_DAEMON (wire.js). So a
// bridge res over it goes in parts up to maxResult (C10), any other res over
// it (or a bridge res over maxResult) goes as the error "too large", and any
// other message over it (or a res whose error is still too large) is never
// sent. Returns the messages to post, in order.
export function fitForDaemon(msg, maxResult = MAX_RESULT, partBytes = RESULT_PART_BYTES) {
  if (!jsonTooLarge(msg)) return [msg];
  if (msg.t !== "res") return [];
  if (msg.ch === "bridge") {
    const bytes = new TextEncoder().encode(JSON.stringify(msg));
    if (bytes.length <= maxResult) return splitBytes(msg.id, bytes, partBytes, "bridge");
  }
  const fields = { id: msg.id, ok: false, error: "too large" };
  const res = Object.hasOwn(msg, "ch") ? { t: "res", ch: msg.ch, ...fields } : { t: "res", ...fields };
  return jsonTooLarge(res) ? [] : [res];
}

export class ReceiverLink {
  #chrome;
  #handlers;
  #setTimer;
  #clearTimer;
  #onLinkChange;
  #generation = 0; // counts the disconnects
  #bridgeGeneration = 0; // counts the disconnects and the link ups
  #bridgeUsed = false; // a bridge request came on this daemon connection
  #port = null;
  #joiner = new ChannelJoiner();
  #queue = []; // main requests only
  #running = false;
  #linkUp = false;
  #waiting = [];
  #delay = 1000;

  // handlers: {main: {op: (req) => data}, bridge: (req) => data}. The bridge
  // handler sets its own waits and error texts (C10). onLinkChange runs at
  // each disconnect and each link up (C10's cleanup).
  constructor(chrome, handlers, {
    setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (h) => clearTimeout(h), onLinkChange = () => {},
  } = {}) {
    this.#chrome = chrome;
    this.#handlers = handlers;
    this.#setTimer = setTimer;
    this.#clearTimer = clearTimer;
    this.#onLinkChange = onLinkChange;
  }

  start() {
    this.#connect();
  }

  send(msg) {
    const notice = msg.t !== "hello" && msg.t !== "res";
    if (notice && (!this.#port || !this.#linkUp)) {
      this.#waiting.push(msg);
      if (this.#waiting.length > MAX_WAITING) this.#waiting.shift();
      return;
    }
    if (!this.#port) return;
    // All parts of one res go in one go: no other message comes between them.
    for (const out of fitForDaemon(msg)) this.#post(out);
  }

  // A bridge event (C10) goes at once while eventsOpen(), else it is dropped:
  // it never waits like a notice. Returns false, and sends nothing, for an
  // event over MAX_TO_DAEMON: the bridge then sends bridge.tooLarge.
  sendEvent(ev) {
    if (!this.eventsOpen()) return true;
    if (jsonTooLarge(ev)) return false;
    this.#post(ev);
    return true;
  }

  // True while the link is up and a bridge request came on this daemon
  // connection: a daemon that does not use the bridge gets no bridge event.
  eventsOpen() {
    return this.#port !== null && this.#linkUp && this.#bridgeUsed;
  }

  #post(out) {
    try {
      this.#port.postMessage(out);
    } catch {
      // The port is closing; onDisconnect schedules the reconnect.
    }
  }

  // A disconnect or a new daemon connection: the bridge answers that still
  // run belong to the old one, and the bridge cleans up.
  #linkChanged() {
    this.#bridgeGeneration += 1;
    this.#bridgeUsed = false;
    try {
      void Promise.resolve(this.#onLinkChange()).catch(() => {});
    } catch {
      // The cleanup ignores its errors.
    }
  }

  #hello() {
    this.send({ t: "hello", v: 2, version: this.#chrome.runtime.getManifest().version, channels: [...CHANNELS], features: [...FEATURES] });
  }

  #connect() {
    const port = this.#chrome.runtime.connectNative(HOST_NAME);
    this.#port = port;
    this.#linkUp = false;
    this.#bridgeUsed = false;
    this.#joiner = new ChannelJoiner();
    port.onMessage.addListener((msg) => {
      if (this.#port !== port) return;
      this.#delay = 1000;
      this.#onMessage(msg);
    });
    port.onDisconnect.addListener(() => {
      void this.#chrome.runtime.lastError; // read it, so Chrome logs no unchecked error
      if (this.#port !== port) return;
      this.#port = null;
      this.#generation += 1;
      this.#queue = [];
      this.#linkChanged();
      const ms = this.#delay;
      this.#delay = Math.min(this.#delay * 2, MAX_DELAY_MS);
      this.#setTimer(() => this.#connect(), ms);
    });
    this.#hello();
  }

  #onMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.t === "link") {
      if (msg.up === true) {
        // A new daemon connection: the unfinished parts came from the old one.
        this.#joiner = new ChannelJoiner();
        this.#linkUp = true;
        this.#linkChanged();
        this.#hello();
        const waiting = this.#waiting;
        this.#waiting = [];
        for (const m of waiting) this.send(m);
      }
      return;
    }
    if (msg.t === "part") {
      const joined = this.#joiner.push(msg);
      if (!joined) return;
      const { ch, req } = joined;
      if (!req || req.t !== "req" || typeof req.id !== "string") return;
      if (ch === "main") {
        this.#queue.push(req);
        this.#drain();
      } else {
        this.#bridgeUsed = true;
        void this.#answer(ch, req);
      }
    }
  }

  #withTimeout(promise, op) {
    let handle;
    const timeout = new Promise((_, reject) => {
      const ms = Object.hasOwn(TIMEOUT_MS, op) ? TIMEOUT_MS[op] : DEFAULT_TIMEOUT_MS;
      handle = this.#setTimer(() => reject(new Error("timeout")), ms);
    });
    const done = Promise.resolve(promise);
    done.catch(() => {}); // a late failure after the timeout is ignored
    return Promise.race([done, timeout]).finally(() => this.#clearTimer(handle));
  }

  async #drain() {
    if (this.#running) return;
    this.#running = true;
    try {
      while (this.#queue.length > 0) await this.#answer("main", this.#queue.shift());
    } finally {
      this.#running = false;
    }
  }

  // Runs one request and posts its res; it never rejects. A res names its
  // channel in "ch", except on main, whose res stays as before channels. A
  // main answer is dropped after a disconnect, a bridge answer also after a
  // link up (C10).
  async #answer(ch, req) {
    const generation = () => (ch === "main" ? this.#generation : this.#bridgeGeneration);
    const gen = generation();
    const reply = (fields) => {
      if (gen === generation()) this.send(ch === "main" ? { t: "res", ...fields } : { t: "res", ch, ...fields });
    };
    try {
      let data;
      if (ch === "main") {
        const ops = this.#handlers.main || {};
        const handler = Object.hasOwn(ops, req.op) ? ops[req.op] : null;
        if (typeof handler !== "function") throw new Error("unknown op");
        data = await this.#withTimeout(handler(req), req.op);
      } else {
        const handler = this.#handlers.bridge;
        if (typeof handler !== "function") throw new Error("unknown op");
        data = await handler(req);
      }
      reply({ id: req.id, ok: true, data });
    } catch (e) {
      reply({ id: req.id, ok: false, error: String(e && e.message ? e.message : "request failed") });
    }
  }
}
