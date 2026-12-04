// The hold of a new tab (contract C10). The eager attach (attach.js) starts
// it: the hold's own Fetch.enable pauses the tab's requests, so the tab waits
// as with Chrome's waitForDebuggerOnStart. A popup (a tab whose target info
// names an opener) keeps every paused request, of every type and frame. Any
// other tab keeps the document requests of its top frame only.
// bridge.release, a detach, a link change or HOLD_MAX_MS ends it. At the
// last three a popup's hold fails its held requests and then each later one,
// until a client's Fetch command answers or the tab's attachment ends.
//
// The bridge's commands share the tab's one chrome.debugger session, and one
// Fetch handler serves the session. So a client's Fetch.enable on the tab
// replaces the hold's patterns: from its answer on, the tab's Fetch events
// are the client's, and the release gives the held requests'
// Fetch.requestPaused to the relay instead of continuing them. A client's
// Fetch.disable continues every paused request and turns Fetch off: it ends
// the hold. The hold's other Fetch events never reach the relay.

export const HOLD_MAX_MS = 5000;
// A release that waits for a client's Fetch command forces the finish after this.
export const HOLD_FORCE_MS = 2000;
// Each new tab starts with this one, until its target info answers.
const EVERY = [{ urlPattern: "*", requestStage: "Request" }];
const DOCUMENTS = [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }];
// Not BlockedByClient: that error starts the popup retry's reload
// (popups.js), which no hold pauses, and a blocked notice. onFailed keeps
// the retry from sending its notice for this error.
const FAILED = "Aborted";
// Weakest first: a stronger end replaces the end of a release that waits.
// let: the eager op leaves a tab that got the mark (its requests continue).
// gone: a detach or a link change.
const ENDS = ["relay", "let", "bound", "gone"];

export class Holds {
  #chrome;
  // tabId -> {requests, top, popup, client, sent, end, wake, releasing, fail, timer, done}
  #holds = new Map();
  setTimer = (fn, ms) => setTimeout(fn, ms);
  clearTimer = (h) => clearTimeout(h);
  forward = () => {}; // (source, method, params): an event of the tab to the relay
  onKept = () => {}; // (tabId): the hold keeps a document request of the tab's top frame (popups.js)
  onFailed = () => {}; // (tabId): the hold fails a document request of the tab's top frame (popups.js)

  constructor(chrome) {
    this.#chrome = chrome;
  }

  // The command starts now, so it reaches Chrome before the caller's next call.
  #send(tabId, method, params) {
    return new Promise((resolve) => resolve(this.#chrome.debugger.sendCommand({ tabId }, method, params)));
  }

  #end(tabId, hold) {
    this.clearTimer(hold.timer);
    if (this.#holds.get(tabId) === hold) this.#holds.delete(tabId);
  }

  // Starts the hold of a tab that the eager attach is attaching; the caller
  // sends nothing between its attach and this. True when the hold is on. Its
  // Fetch events count from before Fetch.enable answers: a request can pause
  // before that answer comes. The tab's target gives the id of its top frame.
  // Until the target info answers (or when it fails), the hold is a popup's.
  async start(tabId) {
    const hold = {
      requests: [], top: undefined, popup: undefined, client: false, sent: 0, end: "relay", wake: null, releasing: false, fail: false, timer: null, done: null,
    };
    this.#holds.set(tabId, hold);
    const enabling = this.#send(tabId, "Fetch.enable", { patterns: EVERY });
    this.#send(tabId, "Target.getTargetInfo", {}).then((r) => {
      const info = r && r.targetInfo ? r.targetInfo : {};
      const named = (id) => typeof id === "string" && id !== "";
      // Chrome clears openerId when an opener with no opener of its own
      // closes; openerFrameId stays (measured on Chromium 156).
      if (named(info.openerId) || named(info.openerFrameId)) hold.popup = true;
      else this.#narrow(tabId, hold);
    }, () => {});
    new Promise((resolve) => resolve(this.#chrome.debugger.getTargets())).then((targets) => {
      const page = Array.isArray(targets) ? targets.find((t) => t && t.tabId === tabId && t.type === "page") : undefined;
      if (page && typeof page.id === "string") hold.top = page.id;
    }, () => {});
    try {
      await enabling;
    } catch {
      this.#end(tabId, hold);
      return false;
    }
    if (this.#holds.get(tabId) !== hold || hold.done) return false;
    hold.timer = this.setTimer(() => {
      if (this.#holds.get(tabId) === hold) void this.release(tabId, "bound");
    }, HOLD_MAX_MS);
    return true;
  }

  // A request other than a top-frame document that paused before the read
  // keeps the tab a popup's: an opener's script can have made it. After a
  // client's Fetch command, the hold's Fetch.enable would replace the
  // client's patterns; after a release began, it would turn Fetch on again.
  #narrow(tabId, hold) {
    if (this.#holds.get(tabId) !== hold || hold.releasing) return;
    if (hold.requests.some((k) => !k.doc)) {
      hold.popup = true;
      return;
    }
    hold.popup = false;
    if (!hold.done && !hold.client && hold.sent === 0) this.#send(tabId, "Fetch.enable", { patterns: DOCUMENTS }).catch(() => {});
  }

  #answer(tabId, k, fail) {
    const requestId = k.params.requestId;
    if (fail && k.doc) this.onFailed(tabId);
    const params = fail ? { requestId, errorReason: FAILED } : { requestId };
    this.#send(tabId, fail ? "Fetch.failRequest" : "Fetch.continueRequest", params).catch(() => {});
  }

  #isDoc(hold, params) {
    return params.resourceType === "Document" && (hold.top === undefined || params.frameId === hold.top);
  }

  // A debugger event: true when it belongs to a hold, so it never reaches the
  // relay. Before the release the hold keeps each paused request of a popup,
  // and of a tab whose target info has not answered; of a tab with no opener
  // only each document request of its top frame (while the top frame is not
  // known yet, each document request), and it continues any other one at once
  // (a frame's: for example a frame of a page whose own request left before
  // the hold was on). The release continues (or fails) each one until
  // Fetch.disable answers.
  event(source, method, params) {
    if (method !== "Fetch.requestPaused" || source.sessionId !== undefined) return false;
    if (params === null || typeof params !== "object") return false;
    const hold = this.#holds.get(source.tabId);
    if (!hold || (hold.client && !hold.fail)) return false;
    const k = { params, doc: this.#isDoc(hold, params) };
    if (hold.releasing) {
      this.#answer(source.tabId, k, hold.fail);
    } else if (k.doc || hold.popup !== false) {
      hold.requests.push(k);
      if (k.doc) this.onKept(source.tabId);
    } else {
      this.#answer(source.tabId, k, false);
    }
    return true;
  }

  // The document requests of the tab's top frame that the hold keeps now.
  keptCount(tabId) {
    const hold = this.#holds.get(tabId);
    return hold && !hold.client ? hold.requests.filter((k) => k.doc).length : 0;
  }

  // A client's Fetch.enable or Fetch.disable on the tab's own session, just
  // sent (sent: its promise). Until it answers, a release waits: the hold's
  // Fetch.disable would turn the client's Fetch off. Its answer: Fetch.enable
  // makes the tab's Fetch events the client's; Fetch.disable has continued
  // every paused request and ended Fetch, so the hold is over.
  clientFetch(tabId, method, sent) {
    const hold = this.#holds.get(tabId);
    if (hold && hold.fail) {
      // A popup's hold that fails each request ends at the command's answer.
      Promise.resolve(sent).then(() => this.#end(tabId, hold), () => {});
      return;
    }
    if (!hold || hold.releasing) return;
    hold.sent += 1;
    const settle = (ok) => {
      hold.sent -= 1;
      if (ok && this.#holds.get(tabId) === hold && !hold.releasing) {
        if (method === "Fetch.enable") hold.client = true;
        else this.#end(tabId, hold);
      }
      if (hold.sent === 0 && hold.wake) hold.wake();
    };
    Promise.resolve(sent).then(() => settle(true), () => settle(false));
  }

  // Ends the hold of the tab (none: nothing to do); end is one of ENDS. With
  // a client's Fetch on, the held requests' events go to the relay at
  // bridge.release (and at HOLD_MAX_MS for a tab with no opener), and the
  // client continues them. Else the held requests continue and the hold's
  // Fetch ends; a popup's fail at the bound, a detach and a link change, and
  // its Fetch stays on (#finish). With no client Fetch command in flight,
  // the chrome calls start before this returns, so they reach Chrome before
  // the relay's next command; else they wait for those answers.
  release(tabId, end = "relay") {
    const hold = this.#holds.get(tabId);
    if (!hold) return Promise.resolve();
    if (ENDS.indexOf(end) > ENDS.indexOf(hold.end)) hold.end = end;
    if (hold.done) return hold.done;
    this.clearTimer(hold.timer);
    if (hold.sent > 0) {
      hold.done = new Promise((resolve) => (hold.wake = resolve)).then(() => this.#finish(tabId, hold));
      // A command that never answers must not keep the tab held for ever.
      hold.timer = this.setTimer(() => hold.wake(), HOLD_FORCE_MS);
    } else {
      hold.done = this.#finish(tabId, hold);
    }
    return hold.done;
  }

  #finish(tabId, hold) {
    if (this.#holds.get(tabId) !== hold) return Promise.resolve(); // a client's Fetch.disable ended it
    const popup = hold.popup !== false;
    if (hold.client && (hold.end === "relay" || (hold.end === "bound" && !popup))) {
      this.#end(tabId, hold);
      for (const k of hold.requests) this.forward({ tabId }, "Fetch.requestPaused", k.params);
      return Promise.resolve();
    }
    hold.releasing = true;
    hold.fail = popup && (hold.end === "bound" || hold.end === "gone");
    for (const k of hold.requests) this.#answer(tabId, k, hold.fail);
    hold.requests = [];
    if (hold.fail) {
      // Fetch.disable would let go each request that pauses on its way. At
      // the bound a client's Fetch takes the later requests; else the hold
      // fails each one until a client's Fetch command answers, the detach of
      // a detach or a link change (attach.js), or Chrome's own detach.
      if (hold.client && hold.end === "bound") this.#end(tabId, hold);
      return Promise.resolve();
    }
    return this.#send(tabId, "Fetch.disable").catch(() => {}).then(() => this.#end(tabId, hold));
  }

  // C10's cleanup: every hold ends, also one whose client turned Fetch on,
  // because that client's connection is gone.
  releaseAll() {
    for (const tabId of [...this.#holds.keys()]) void this.release(tabId, "gone");
  }

  // The tab's attachment ended, and the hold with it.
  drop(tabId) {
    const hold = this.#holds.get(tabId);
    if (hold) this.#end(tabId, hold);
  }
}
