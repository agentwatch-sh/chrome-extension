// The receiver's part of the triggered jobs' job window (contracts C4, C5 and
// C10; agent-browser's design note
// docs/superpowers/specs/2026-12-08-job-private-window-design.md, sections 3,
// 4 and 7).
//
// agent-browser's service runs each triggered job of a kind with sites in a
// job window: an incognito window that the receiver opens (C10 windows.create
// with the mark "job"), so the job's pages leave no trace in the agent
// profile (the design, section 3), and Chrome drops the private context with
// its cookies and storage when the window closes.
// The job tab is an agent tab of the job's scope (jobs/<kind>) in a private
// window: it is in the map with that scope, so its scope rule (C5), the guard,
// bridge.tabScopes, the eager attach and the hold hold for it as for an agent
// tab of the default context. A popup of a job tab is a job tab and takes its
// scope. The copy holds "job:<windowId>" for each job window and
// "jobtab:<id>" for each job popup or replaced job tab (no key tab:<id>), so a
// worker that starts again closes them. Only job_end (and the ends below)
// closes the job window's first tab; a job popup, also one in the job window,
// closes as an agent tab does (the job closes a popup whose Fetch or
// auto-attach failed: agent-browser C13).
//
// - The job window: the scope's list, the incognito allow, the end of a left
//   job window, and no other incognito tab and no private context that Chrome
//   still holds, as for the act window. The act's, the fetch's and the job's
//   work run in one chain (Receiver.serial): one private window at a time. A
//   job window never ends an act or a fetch window; an act window and a fetch
//   window end a left job window before they open (endLeft).
// - job_cookies (C4, channel main): pay_cookies_copy's rules for a job tab.
// - job_end (C4, channel main): each incognito download still in progress is
//   cancelled first, then every job tab closes, then the keys go. A link
//   change, the worker's start and each private window's open end a job
//   window the same way. On a Mac these closes have no window rule.
// - The copy holds "job:opening" from before windows.create to the window's
//   key: a start that finds it, or whose read of the copy failed or came
//   late, closes every incognito tab, so no job window stays unknown.
//
// No log line holds a cookie, a URL, a host or a value of the page.
import { ANOTHER_PRIVATE, BAD_REQUEST, NO_INCOGNITO, NOT_AGENT_WINDOW, copyDefaultCookies, isPayDomain, offTheRecordHeld } from "./act.js";
import { call } from "./attach.js";
import { listCovers } from "./scopes.js";

export const JOB_MARK = "job";
export const JOB_KEY = "job:";
export const JOB_TAB_KEY = "jobtab:";
// In the copy from before a job window's windows.create to its key job:<windowId>: a worker that starts again
// while it is there closes every incognito tab (C10, the job window).
export const JOB_OPENING_KEY = "job:opening";
const KEY = /^job:(0|[1-9][0-9]{0,15})$/;
const TAB_KEY = /^jobtab:(0|[1-9][0-9]{0,15})$/;
// The error texts of the job's requests on channel main (C4).
export const NOT_JOB_TAB = "not a job tab";
export const JOB_NOT_CLOSED = "job not closed";
// Step 7 of the job window on a Mac (C10; receiver 0.3.25).
export const JOB_NOT_MINIMIZED = "job window not minimized";
// Step 7's reads after its update (C10; receiver 0.3.26): Chrome on a Mac can give normal for a window that macOS is
// still minimizing (assumed, not measured).
export const MINIMIZE_READ_MS = 100;
export const MINIMIZE_READS = 20;
export const isMinimized = (w) => !!w && w.state === "minimized";

// One bound for the job window's step 7 and the fetch window's step 4 (C10).
export async function minimizeWindow(chrome, clock, windowId, get) {
  await call(() => chrome.windows.update(windowId, { state: "minimized" }));
  let read = await get();
  for (let n = 1; n < MINIMIZE_READS && !isMinimized(read); n++) {
    await new Promise((resolve) => clock.setTimer(resolve, MINIMIZE_READ_MS));
    read = await get();
  }
  return read;
}

export class JobWindow {
  #r; // the Receiver: chrome, map, removals, serial, ruleNames, rules, orphanClose
  #windows = new Set(); // the job windows
  #tabs = new Set(); // the job popups and replaced job tabs with a key jobtab:<id> (and those of the copy at the start)
  // At the worker's start with a job window in the copy: every incognito tab
  // is a tab of the job, as for the act.
  #sweepAll = false;
  // While a job window's windows.create runs: a promise that ends when its
  // tab is in the map (or the op failed), else null.
  #opening = null;
  // The incognito tabs whose eager attach runs (bridge.js, eagerTakes): tabId
  // -> "window" (its tabs.onCreated came while a job window opened) or
  // "popup" (its openerTabId is a job tab).
  #eager = new Map();
  // The first tab of each job window (or the tab that replaced it): no client closes it.
  #firsts = new Set();
  // A job window that no key names may be open: the copy holds job:opening,
  // or the start's read of the copy failed or came late.
  #unknown = false;
  // openerTabId -> running background tab creates. Chrome fires
  // tabs.onCreated before tabs.create answers, so created() must adopt the
  // tab then, or the eager attach's last check drops it.
  #bgPending = new Map();
  #bgTabs = new Map();
  #windowOf = new Map();

  constructor(receiver) {
    this.#r = receiver;
  }

  get #chrome() {
    return this.#r.chrome;
  }

  // A job window of this worker (or of the copy at its start).
  isWindow(windowId) {
    return this.#windows.has(windowId);
  }

  // A job window or a job tab is (or may be) there.
  get open() {
    return this.#unknown || this.#windows.size > 0 || this.#tabs.size > 0 || this.#r.map.jobs().length > 0;
  }

  // The start's read of the copy failed or came late (tabmap.js): a job
  // window of a worker before this one may be open, with no key read.
  copyLost() {
    this.#unknown = true;
  }

  // A job popup or a replaced job tab: its key jobtab:<id> goes into the copy,
  // so a worker that starts again closes it (best effort: job_end closes it by
  // its id anyway).
  keepTab(tabId) {
    this.#tabs.add(tabId);
    void call(() => this.#chrome.storage.session.set({ [JOB_TAB_KEY + tabId]: true })).catch(() => {});
  }

  // ---- the eager attach of a job tab (bridge.js; C10, the hold) ----

  // The eager attach reads this twice for an incognito tab. Its first read
  // (at tabs.onCreated) takes a job tab, a tab whose tabs.onCreated comes
  // while a job window opens (that window's tab, before its answer), and a
  // tab whose openerTabId is a job tab (a popup before its navigation
  // target). Its last read (once the attach and the hold are on, the opener
  // look-up ended and the window's answer came) keeps a job tab only.
  eagerTakes(tab) {
    const map = this.#r.map;
    const id = tab.id;
    if (this.#eager.delete(id)) return map.isJob(id);
    const opener = tab.openerTabId;
    const kind = map.isJob(id) ? "job"
      : Number.isInteger(opener) ? (map.wasJob(opener) ? "popup" : null)
        : this.#opening !== null ? "window" : null;
    if (kind !== null) this.#eager.set(id, kind);
    return kind !== null;
  }

  // In the eager op, on its attachment (attach.js onEagerOn): a tab that may
  // be the opening job window's waits for the window's answer.
  eagerOn(tabId) {
    return this.#eager.get(tabId) === "window" && this.#opening !== null ? this.#opening : Promise.resolve();
  }

  // The opener look-up (popups.js) also runs for an incognito tab whose
  // openerTabId is a job tab.
  looksUp(tabId) {
    return this.#eager.get(tabId) === "popup";
  }

  // tabs.onRemoved: the tab's eager state goes.
  tabRemoved(tabId) {
    this.#eager.delete(tabId);
    this.#firsts.delete(tabId);
    this.#bgTabs.delete(tabId);
    this.#windowOf.delete(tabId);
  }

  // ---- the job's background tab and the second line (C10; receiver 0.3.25) ----

  backgroundFits(props, scope) {
    const map = this.#r.map;
    if (!props || props.active !== false || props.url !== "about:blank") return false;
    if (!Number.isInteger(props.windowId) || !this.#windows.has(props.windowId)) return false;
    const opener = props.openerTabId;
    return Number.isInteger(opener) && map.isJob(opener) && map.scopeOf(opener) === scope && this.#windowOf.get(opener) === props.windowId;
  }

  backgroundTab(props, scope) {
    const r = this.#r;
    if (!this.backgroundFits(props, scope)) return Promise.reject(new Error(NOT_AGENT_WINDOW));
    const opener = props.openerTabId;
    this.#bgPending.set(opener, (this.#bgPending.get(opener) ?? 0) + 1);
    const done = () => {
      const n = (this.#bgPending.get(opener) ?? 1) - 1;
      if (n > 0) this.#bgPending.set(opener, n);
      else this.#bgPending.delete(opener);
    };
    return call(() => this.#chrome.tabs.create(props)).then(async (tab) => {
      done();
      if (!tab || !Number.isInteger(tab.id)) throw new Error(NOT_AGENT_WINDOW);
      const got = this.#bgTabs.get(tab.id) ?? this.#adoptBackground(tab, opener);
      if (!got || !got.job) {
        if (!r.map.isGone(tab.id)) r.orphanClose(tab.id);
        throw new Error(NOT_AGENT_WINDOW);
      }
      await got.ruled;
      return tab;
    }, (e) => {
      done();
      throw e;
    });
  }

  #adoptBackground(tab, opener) {
    const got = this.#r.adoptTab(tab.id, this.#r.map.opener(opener));
    this.#bgTabs.set(tab.id, got);
    if (Number.isInteger(tab.windowId)) this.#windowOf.set(tab.id, tab.windowId);
    return got;
  }

  // Runs before the eager attach's listener. The minimize is an undo only:
  // Chrome already activated itself when it showed the page's new window, and
  // no extension call gives the front back on a Mac.
  created(tab) {
    if (!tab || !Number.isInteger(tab.id) || tab.incognito !== true || !Number.isInteger(tab.openerTabId)) return;
    const opener = tab.openerTabId;
    if (this.#bgPending.has(opener) && this.#windows.has(tab.windowId) && !this.#bgTabs.has(tab.id)) {
      this.#adoptBackground(tab, opener);
      return;
    }
    if (this.#bgTabs.has(tab.id) || !this.#r.map.wasJob(opener)) return;
    if (Number.isInteger(tab.windowId)) this.#windowOf.set(tab.id, tab.windowId);
    void this.#r.isMac().then((mac) => {
      if (!mac) return;
      const ids = new Set(this.#windows);
      if (Number.isInteger(tab.windowId)) ids.add(tab.windowId);
      for (const id of ids) {
        void call(() => this.#chrome.windows.update(id, { state: "minimized" })).catch(() => console.warn("agentwatch receiver: a window of a job was not minimized"));
      }
    });
  }

  // tabs.onReplaced: the tab that replaces a job window's first tab is its first tab.
  replaced(addedTabId, removedTabId) {
    if (this.#firsts.delete(removedTabId)) this.#firsts.add(addedTabId);
    // Else a later background tab with the added tab as its opener answers not an agent window.
    const w = this.#windowOf.get(removedTabId);
    if (w !== undefined) {
      this.#windowOf.delete(removedTabId);
      this.#windowOf.set(addedTabId, w);
    }
  }

  // A job popup: a client may close it (tabs.remove, a Page.close on its own
  // session), as an agent tab; the job window's first tab only job_end closes.
  closable(tabId) {
    return this.#r.map.isJob(tabId) && !this.#firsts.has(tabId);
  }

  // ---- the job window (C10 windows.create with the mark "job") ----

  // data: the createData (url about:blank, incognito true, focused false,
  // and on a Mac state minimized); scope: the job's scope, which must have a
  // list; op: the bridge request's state. The incognito check is the first
  // chrome call (no await before it). Answers the Window when the job tab's
  // scope rule is in force and the window's key is in the copy.
  create(scope, data, op, noList) {
    const r = this.#r;
    if (!r.map.hasList(scope)) return Promise.reject(new Error(noList));
    const allowed = call(() => this.#chrome.extension.isAllowedIncognitoAccess()).then((a) => a === true, () => false);
    return r.serial(async () => {
      if (!(await allowed)) throw new Error(NO_INCOGNITO);
      if (op.stale()) throw new Error("detached");
      // A left job window (a job_end that failed, a crash of the service): its
      // windows and its popups go first. A tab of it that stays open is
      // another private window.
      try {
        await this.#end();
      } catch {
        throw new Error(ANOTHER_PRIVATE);
      }
      // All incognito windows share one context: no other may be open (an act's, a fetch's, the operator's).
      const tabs = await call(() => this.#chrome.tabs.query({}));
      if ((Array.isArray(tabs) ? tabs : []).some((t) => t && t.incognito === true)) throw new Error(ANOTHER_PRIVATE);
      // Nor may Chrome still hold that context with no tab (review-46 N1, review-46b B1).
      if (await offTheRecordHeld(this.#chrome)) throw new Error(ANOTHER_PRIVATE);
      if (op.stale()) throw new Error("detached");
      // A worker that stops during the open leaves this key: its start then
      // closes every incognito tab, so no job window stays unknown.
      await call(() => this.#chrome.storage.session.set({ [JOB_OPENING_KEY]: true }));
      let opened;
      this.#opening = new Promise((resolve) => {
        opened = () => {
          this.#opening = null;
          resolve();
        };
      });
      try {
        return await this.#open(scope, data, op, noList, opened);
      } finally {
        opened();
        await call(() => this.#chrome.storage.session.remove(JOB_OPENING_KEY)).catch(() => {});
      }
    });
  }

  async #open(scope, data, op, noList, opened) {
    const r = this.#r;
    const win = await call(() => this.#chrome.windows.create(data));
    const tab = win && Array.isArray(win.tabs) ? win.tabs[0] : null;
    if (!win || win.incognito !== true || !tab || !Number.isInteger(tab.id) || !Number.isInteger(win.id)) {
      // Chrome gave no incognito window with a tab that the receiver can reach.
      if (tab && Number.isInteger(tab.id) && tab.incognito !== true) r.orphanClose(tab.id);
      if (win && win.incognito === true && Number.isInteger(win.id)) {
        // An incognito window with no tab: it closes as a job window that is left.
        this.#windows.add(win.id);
        await this.#end().catch(() => {});
      }
      throw new Error(NO_INCOGNITO);
    }
    this.#windows.add(win.id);
    const keyed = call(() => this.#chrome.storage.session.set({ [JOB_KEY + win.id]: true }));
    keyed.catch(() => {});
    if (r.map.isGone(tab.id)) {
      // The tab closed already: no entry (as for tabs.create).
      await this.#end().catch(() => {});
      return win;
    }
    if (!r.map.hasList(scope)) {
      // A sweep came during the op.
      await this.#end().catch(() => {});
      throw new Error(noList);
    }
    r.map.set(tab.id, scope);
    r.map.addJob(tab.id);
    this.#firsts.add(tab.id);
    this.#windowOf.set(tab.id, win.id);
    opened();
    const ruled = r.rules.replaceLists(r.ruleNames(scope));
    const [a, b] = await Promise.allSettled([ruled, keyed]);
    if (a.status === "rejected" || b.status === "rejected") {
      // A failed rule update fails closed, and so does a failed key: the job window ends.
      await this.#end().catch(() => {});
      throw a.status === "rejected" ? a.reason : b.reason;
    }
    if (op.stale()) {
      // A link change came during the op: no job window survives it.
      await this.#end().catch(() => {});
      throw new Error("detached");
    }
    return (await r.isMac()) ? this.#minimized(win) : win;
  }

  // Chrome 158 shows the window of a create with focused false through
  // ShowInactive(), which ignores state, and --window-size or
  // --window-position sets each new window normal: createData alone does not
  // give a minimized window on a Mac (agent-browser's design note, 12).
  async #minimized(win) {
    const c = this.#chrome;
    const get = () => call(() => c.windows.get(win.id, { populate: true }));
    let read = null;
    try {
      read = await get();
      if (!isMinimized(read)) {
        const first = read && typeof read.state === "string" ? read.state : "unknown";
        console.warn(`agentwatch receiver: the job window opened ${first}; the receiver minimizes it`);
        read = await minimizeWindow(c, this.#r.clock, win.id, get);
      }
    } catch {
      read = null;
    }
    if (!isMinimized(read)) {
      await this.#end().catch(() => {});
      throw new Error(JOB_NOT_MINIMIZED);
    }
    return read;
  }

  // ---- the requests of channel main (C4) ----

  // job_cookies: the cookies of a site and its subdomains in the default
  // context's store, written into the job tab's store, as pay_cookies_copy
  // writes them into an act tab's. Answers {count} only.
  cookies(req) {
    return this.#r.serial(async () => {
      const { tab, domain } = req;
      if (!Number.isInteger(tab) || tab < 0 || !isPayDomain(domain)) throw new Error(BAD_REQUEST);
      if (!this.#r.map.isJob(tab)) throw new Error(NOT_JOB_TAB);
      // Only a site of the job tab's own list: the kind's sites.
      if (!listCovers(this.#r.tabList(tab, this.#r.map.current), domain.replace(/^\./, ""))) throw new Error(BAD_REQUEST);
      return { count: await copyDefaultCookies(this.#chrome, tab, domain) };
    });
  }

  // job_end: the download guard, then every job tab closes (the job windows
  // and their popups, by the receiver's close). Answers {closed}.
  end() {
    return this.#r.serial(() => this.#end());
  }

  // An act window's or a fetch window's open, inside the chain: a job window
  // that is there now is a left one (the service's one lock holds the job
  // until job_end answers).
  endLeft() {
    return this.#end();
  }

  // The worker's start, when the copy names a job window or a job tab: every
  // incognito tab that is open closes (as the act's start does: while a job
  // runs, every incognito tab belongs to it).
  endAtStart() {
    this.#sweepAll = true;
    return this.end();
  }

  async #end() {
    const r = this.#r;
    const windows = new Set(this.#windows);
    const tabs = new Set(this.#tabs);
    // A tab of the job: a job tab, a tab of a job window, a tab of a key
    // jobtab:<id>, and an incognito tab whose opener is one of them (a popup
    // whose navigation target has not come yet).
    const known = (id) => r.map.wasJob(id) || tabs.has(id);
    // The start's sweep, and each end while a job window that no key names
    // may be open, takes every incognito tab but an act tab or a fetch tab of
    // this worker and a popup of one (review-46 N3).
    const unknown = this.#unknown;
    const sweepAll = this.#sweepAll || unknown;
    const other = (id) => Number.isInteger(id) && (r.map.wasAct(id) || r.map.wasFetch(id));
    const ofOther = (t) => other(t.id) || other(t.openerTabId);
    const ofJob = (t) => t && Number.isInteger(t.id) && (r.map.isJob(t.id) || (t.incognito === true && ((sweepAll && !ofOther(t)) ||
      windows.has(t.windowId) || tabs.has(t.id) || (Number.isInteger(t.openerTabId) && known(t.openerTabId)))));
    let closed = 0;
    if (sweepAll || windows.size > 0 || tabs.size > 0 || r.map.jobs().length > 0) {
      await this.#cancelDownloads();
      // On a Mac Chrome keeps running with no window: the job's closes open none (C10, the window rule).
      const windowRule = !(await r.isMac());
      const item = await r.removals.closeOwn({ select: (all) => all.filter(ofJob).map((t) => t.id), windowRule });
      closed = item.closed.length;
      if (item.error) throw new Error(JOB_NOT_CLOSED);
      let again;
      try {
        again = await call(() => this.#chrome.tabs.query({}));
      } catch {
        throw new Error(JOB_NOT_CLOSED);
      }
      if ((Array.isArray(again) ? again : []).some(ofJob)) throw new Error(JOB_NOT_CLOSED);
    }
    this.#sweepAll = false;
    if (unknown) {
      this.#unknown = false;
      await call(() => this.#chrome.storage.session.remove(JOB_OPENING_KEY)).catch(() => {});
    }
    if (windows.size > 0 || tabs.size > 0) {
      for (const id of windows) this.#windows.delete(id);
      for (const id of tabs) this.#tabs.delete(id);
      // A key that stays closes nothing at the next start: its window and its tabs are gone.
      const keys = [...[...windows].map((id) => JOB_KEY + id), ...[...tabs].map((id) => JOB_TAB_KEY + id)];
      await call(() => this.#chrome.storage.session.remove(keys)).catch(() => {});
    }
    return { closed };
  }

  // The download guard of each end: a download still in progress when the
  // last private window closes makes Chrome ask whether to cancel it, and on
  // a Mac that dialog comes on the operator's screen while the window stays
  // (the design note, section 3). DownloadItem names no tab: while a job runs,
  // every incognito download is the job's (or of a private window that the
  // operator opened in the job's context). A failed read or cancel closes no
  // tab: the caller tries again.
  async #cancelDownloads() {
    const c = this.#chrome;
    try {
      const items = await call(() => c.downloads.search({ state: "in_progress" }));
      const ids = (Array.isArray(items) ? items : []).filter((d) => d && d.incognito === true && d.state === "in_progress" && Number.isInteger(d.id)).map((d) => d.id);
      await Promise.all(ids.map((id) => call(() => c.downloads.cancel(id))));
    } catch {
      throw new Error(JOB_NOT_CLOSED);
    }
  }

  // ---- the downloads ops (C10) ----

  // downloads.search and downloads.cancel take the job's incognito items
  // while a job tab is open and no act tab and no fetch tab is: C11's rule
  // removes Chrome's copy of the job's file through its item.
  get downloadsOpen() {
    const map = this.#r.map;
    return map.jobs().length > 0 && map.acts().length === 0 && map.fetches().length === 0;
  }

  // ---- the link and the worker ----

  // A link change (C10's cleanup): the job window ends. No chrome call when none is open.
  linkChanged() {
    if (!this.open) return Promise.resolve();
    return this.end().catch(() => {});
  }

  // The copy at the worker's start (tabmap.js, its one read): the job
  // windows and job tabs of a worker before this one. The start's end
  // (receiver.js startup) closes them.
  restored(data) {
    if (Object.hasOwn(data ?? {}, JOB_OPENING_KEY)) this.#unknown = true;
    for (const k of Object.keys(data ?? {})) {
      const w = KEY.exec(k);
      if (w) this.#windows.add(Number(w[1]));
      const t = TAB_KEY.exec(k);
      if (t) this.#tabs.add(Number(t[1]));
    }
  }
}
