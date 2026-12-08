// The tab-to-scope map (contract C10, each tab's scope; the orphan-tabs
// rules). Each tab has at most one scope. The map stays at each disconnect and
// each new daemon connection; only a tab's close, a tabs.onReplaced, the end
// of a sweep item that did not close the tab, and the worker's start remove
// entries. A copy lives in chrome.storage.session, one key per tab
// ("tab:<id>", the scope as its value), so a worker that starts again
// restores the map before it connects its native port.
//
// The map also holds, in memory only: the kept entries (an entry that left
// the map, for TOMBSTONE_MS), the orphan set (a tab that a sweep item did not
// close, or a new tab whose scope has no list) with its kept memberships, the
// operator marks (choice 3 of the design: the operator's own tabs, which have
// no scope) with their kept marks, the object of the last set_scopes (what
// applies now: the scope rules and the closing rule) and the last applied one
// (the reference of the checks of a new entry, the sweep and contentDetails).
// The marks have no copy: they go at the worker's start, and those tabs then
// fail closed.
//
// The act tabs of the sign-in act (C10, the act window; act.js) are in the
// map with their caller's scope, for the list rules only: bridge.tabScopes
// leaves them out, and they have no key in the copy (a worker that starts
// again gives no act tab a scope). A popup or a replaced tab of an act tab is
// an act tab. An act tab that closed or was replaced stays one for
// TOMBSTONE_MS (wasAct), as a mark does.
//
// The fetch tabs of PageFetch (C10, the fetch window; fetch-window.js) are
// not in the map: they have no scope, no mark and no key tab:<id>, and the
// scope's list does not apply to them (C5, the fetch window's rules). A
// popup or a replaced tab of a fetch tab is a fetch tab. A fetch tab that
// closed or was replaced stays one for TOMBSTONE_MS (wasFetch).
//
// The job tabs of the triggered jobs (C10, the job window; job-window.js) are
// in the map with their job's scope, as agent tabs of the default context are:
// bridge.tabScopes names them. They have no key tab:<id> in the copy (a worker
// that starts again closes them). A popup or a replaced tab of a job tab is a
// job tab. A job tab that closed or was replaced stays one for TOMBSTONE_MS
// (wasJob).
import { NO_SCOPES, isScope } from "./scopes.js";

export const TOMBSTONE_MS = 10000;
export const RESTORE_MAX_MS = 2000;
const KEY = /^tab:(0|[1-9][0-9]{0,15})$/;
export const keyOf = (tabId) => "tab:" + tabId;

export class TabMap {
  #chrome;
  #clock; // {now, setTimer, clearTimer}
  #entries = new Map(); // tabId -> scope
  #kept = new Map(); // tabId -> {scope, until}: entries that left the map
  #orphans = new Set();
  #keptOrphans = new Map(); // tabId -> until: orphan memberships of closed tabs
  #gone = new Map(); // tabId -> until: tabs that closed (no entry is written for them)
  #marks = new Set(); // the marked tabs: the operator's own
  #keptMarks = new Map(); // tabId -> until: marks of tabs that closed or were replaced
  #acts = new Set(); // the act tabs of the sign-in act (act.js)
  #incognito = new Set(); // the incognito tabs that the receiver knows (tabs.onCreated, the start's read, tabs.onReplaced)
  #keptActs = new Map(); // tabId -> until: act tabs that closed or were replaced
  #fetches = new Set(); // the fetch tabs of PageFetch (fetch-window.js)
  #keptFetches = new Map(); // tabId -> until: fetch tabs that closed or were replaced
  #jobs = new Set(); // the job tabs of the triggered jobs (job-window.js)
  #keptJobs = new Map(); // tabId -> until: job tabs that closed or were replaced
  #restored = false;
  #restoring = null;
  // The object of the last set_scopes (it applies now), and the last applied one.
  current = NO_SCOPES;
  reference = null;
  // The copy as the start's read gave it (in time or late): the receiver keeps
  // other keys in chrome.storage.session too (workers.js).
  onCopy = () => {};
  // The start's read of the copy or of the tabs failed or came late (job-window.js).
  onCopyLost = () => {};

  constructor(chrome, clock) {
    this.#chrome = chrome;
    this.#clock = clock;
  }

  // ---- the restore at the worker's start ----

  get restored() {
    return this.#restored;
  }

  // Runs fn at once when the restore has ended (or never started: a test
  // with no worker start), else after it. A handler that reads or writes the
  // map runs through this.
  whenRestored(fn) {
    if (this.#restored || this.#restoring === null) return fn();
    return this.#restoring.then(fn);
  }

  // C10, at the worker's start: first before() (the removal of every session
  // rule), then read the copy, keep the entries of the tabs that exist, and
  // remove the keys of the others. When chrome.storage.session.get or
  // chrome.tabs.query fails, or has not answered in RESTORE_MAX_MS, the map
  // starts empty (a late answer of get still removes its keys). The handlers
  // wait from this call on. Never rejects.
  restore(before = async () => {}) {
    if (this.#restoring) return this.#restoring;
    this.#restoring = Promise.resolve()
      .then(before)
      .catch(() => {})
      .then(() => this.#restore())
      .catch(() => {})
      .finally(() => {
        this.#restored = true;
      });
    return this.#restoring;
  }

  async #restore() {
    const area = this.#chrome.storage && this.#chrome.storage.session;
    if (!area) return;
    const reading = new Promise((resolve) => resolve(area.get(null)));
    const querying = new Promise((resolve) => resolve(this.#chrome.tabs.query({})));
    reading.then((data) => this.onCopy(data ?? {}), () => {}).catch(() => {});
    querying.catch(() => {});
    const got = await this.#within(Promise.all([reading, querying]), RESTORE_MAX_MS);
    if (!got.ok) {
      this.onCopyLost();
      // A late answer of the copy: remove each of its keys that no entry holds.
      reading.then((data) => this.#removeKeys(Object.keys(data ?? {}).filter((k) => KEY.test(k) && !this.#entries.has(Number(KEY.exec(k)[1])))), () => {});
      return;
    }
    const [data, tabs] = got.value;
    for (const t of Array.isArray(tabs) ? tabs : []) this.noteTab(t);
    const open = new Set((Array.isArray(tabs) ? tabs : []).map((t) => t && t.id));
    const drop = [];
    for (const [k, v] of Object.entries(data ?? {})) {
      const m = KEY.exec(k);
      if (!m) continue;
      const tabId = Number(m[1]);
      if (open.has(tabId) && isScope(v)) this.#entries.set(tabId, v);
      else drop.push(k);
    }
    await this.#within(this.#removeKeys(drop), RESTORE_MAX_MS);
  }

  #removeKeys(keys) {
    if (keys.length === 0) return Promise.resolve();
    return new Promise((resolve) => resolve(this.#chrome.storage.session.remove(keys))).catch(() => {});
  }

  #within(promise, ms) {
    let handle;
    const late = new Promise((resolve) => {
      handle = this.#clock.setTimer(() => resolve({ ok: false }), ms);
    });
    const done = promise.then((value) => ({ ok: true, value }), () => ({ ok: false }));
    return Promise.race([done, late]).finally(() => this.#clock.clearTimer(handle));
  }

  // ---- the copy ----

  writeKey(tabId, scope) {
    return new Promise((resolve) => resolve(this.#chrome.storage.session.set({ [keyOf(tabId)]: scope })));
  }

  removeKey(tabId) {
    return new Promise((resolve) => resolve(this.#chrome.storage.session.remove(keyOf(tabId))));
  }

  // ---- the entries ----

  #prune() {
    const now = this.#clock.now();
    for (const m of [this.#kept, this.#keptOrphans, this.#gone, this.#keptMarks, this.#keptActs, this.#keptFetches, this.#keptJobs]) {
      for (const [k, v] of m) if ((typeof v === "number" ? v : v.until) <= now) m.delete(k);
    }
  }

  has(tabId) {
    return this.#entries.has(tabId);
  }

  scopeOf(tabId) {
    return this.#entries.get(tabId);
  }

  // bridge.tabScopes: every entry, in no set order, except the act tabs: no
  // connection sees an act tab, also after a link change.
  list() {
    return [...this.#entries].filter(([tabId]) => !this.#acts.has(tabId)).map(([tabId, scope]) => ({ tabId, scope }));
  }

  entries() {
    return this.#entries.entries();
  }

  // The scope has a list in the last applied set_scopes (none before the first).
  hasList(scope) {
    return this.reference !== null && this.reference.listOf(scope) !== null;
  }

  // A tab that closed: its entry is never written (no stale entry).
  isGone(tabId) {
    this.#prune();
    return this.#gone.has(tabId);
  }

  set(tabId, scope) {
    this.#entries.set(tabId, scope);
  }

  // The entry leaves the map; it is kept for TOMBSTONE_MS. Gives the scope
  // that it had, or undefined.
  leave(tabId) {
    const scope = this.#entries.get(tabId);
    if (scope === undefined) return undefined;
    this.#entries.delete(tabId);
    this.#prune();
    this.#kept.set(tabId, { scope, until: this.#clock.now() + TOMBSTONE_MS });
    return scope;
  }

  // ---- the orphan set ----

  isOrphan(tabId) {
    return this.#orphans.has(tabId);
  }

  addOrphan(tabId) {
    this.#orphans.add(tabId);
  }

  orphans() {
    return [...this.#orphans];
  }

  #leaveOrphans(tabId) {
    if (!this.#orphans.delete(tabId)) return false;
    this.#prune();
    this.#keptOrphans.set(tabId, this.#clock.now() + TOMBSTONE_MS);
    return true;
  }

  // ---- the operator marks ----

  isMarked(tabId) {
    return this.#marks.has(tabId);
  }

  // The marked tabs, in the order of their marks.
  marked() {
    return [...this.#marks];
  }

  mark(tabId) {
    this.#marks.add(tabId);
  }

  // The mark goes with no kept mark: the tab is no operator tab (a page
  // opened it, or a bridge op created it). True when it had the mark.
  unmark(tabId) {
    return this.#marks.delete(tabId);
  }

  // The mark of a tab that closed or was replaced: kept for TOMBSTONE_MS.
  #leaveMarks(tabId) {
    if (!this.#marks.delete(tabId)) return false;
    this.#prune();
    this.#keptMarks.set(tabId, this.#clock.now() + TOMBSTONE_MS);
    return true;
  }

  // ---- the incognito tabs ----

  // A tab of tabs.onCreated or of the start's read: an incognito tab joins the set.
  noteTab(tab) {
    if (tab && Number.isInteger(tab.id) && tab.incognito === true) this.#incognito.add(tab.id);
  }

  // An incognito tab: one that the receiver knows (an act tab, a fetch tab
  // and a job tab are). A tab that the start's read missed (it failed) counts
  // as a tab of the default context.
  isIncognito(tabId) {
    return this.#incognito.has(tabId) || this.isServiceTab(tabId);
  }

  // An incognito tab that is no act tab, no fetch tab and no job tab: the operator's own (C5, C10).
  isOtherIncognito(tabId) {
    return this.#incognito.has(tabId) && !this.isServiceTab(tabId);
  }

  // An act tab, a fetch tab or a job tab: the incognito tabs of agent-browser's
  // service, which its own sessions attach (C10).
  isServiceTab(tabId) {
    return this.#acts.has(tabId) || this.#fetches.has(tabId) || this.#jobs.has(tabId);
  }

  // Some incognito tab is open.
  hasIncognito() {
    return this.#incognito.size > 0 || this.#acts.size > 0 || this.#fetches.size > 0 || this.#jobs.size > 0;
  }

  // ---- the act tabs ----

  // An act tab now (not one that closed).
  isAct(tabId) {
    return this.#acts.has(tabId);
  }

  // An act tab now, or one that closed or was replaced in the last TOMBSTONE_MS.
  wasAct(tabId) {
    this.#prune();
    return this.#acts.has(tabId) || this.#keptActs.has(tabId);
  }

  addAct(tabId) {
    this.#acts.add(tabId);
  }

  acts() {
    return [...this.#acts];
  }

  #leaveActs(tabId) {
    if (!this.#acts.delete(tabId)) return false;
    this.#prune();
    this.#keptActs.set(tabId, this.#clock.now() + TOMBSTONE_MS);
    return true;
  }

  // ---- the fetch tabs ----

  // A fetch tab now (not one that closed).
  isFetch(tabId) {
    return this.#fetches.has(tabId);
  }

  // A fetch tab now, or one that closed or was replaced in the last TOMBSTONE_MS.
  wasFetch(tabId) {
    this.#prune();
    return this.#fetches.has(tabId) || this.#keptFetches.has(tabId);
  }

  addFetch(tabId) {
    this.#fetches.add(tabId);
  }

  fetches() {
    return [...this.#fetches];
  }

  #leaveFetches(tabId) {
    if (!this.#fetches.delete(tabId)) return false;
    this.#prune();
    this.#keptFetches.set(tabId, this.#clock.now() + TOMBSTONE_MS);
    return true;
  }

  // ---- the job tabs ----

  // A job tab now (not one that closed).
  isJob(tabId) {
    return this.#jobs.has(tabId);
  }

  // A job tab now, or one that closed or was replaced in the last TOMBSTONE_MS.
  wasJob(tabId) {
    this.#prune();
    return this.#jobs.has(tabId) || this.#keptJobs.has(tabId);
  }

  addJob(tabId) {
    this.#jobs.add(tabId);
  }

  jobs() {
    return [...this.#jobs];
  }

  #leaveJobs(tabId) {
    if (!this.#jobs.delete(tabId)) return false;
    this.#prune();
    this.#keptJobs.set(tabId, this.#clock.now() + TOMBSTONE_MS);
    return true;
  }

  // ---- the events ----

  // tabs.onRemoved: the entry, the orphan membership and the mark leave, and
  // each is kept for TOMBSTONE_MS. Gives the scope that the tab had, or
  // undefined.
  removed(tabId) {
    this.#incognito.delete(tabId);
    const scope = this.leave(tabId);
    this.#leaveOrphans(tabId);
    this.#leaveMarks(tabId);
    this.#leaveActs(tabId);
    this.#leaveFetches(tabId);
    this.#leaveJobs(tabId);
    this.#gone.set(tabId, this.#clock.now() + TOMBSTONE_MS);
    return scope;
  }

  // The scope of a new tab that a tab of the map opens or replaces (a popup's
  // sourceTabId, a replaced tab): {orphan: true} for a tab of the orphan set
  // or a kept membership of one (the set spreads as the mark does), else its
  // entry, {mark: true} for a marked tab, else its kept entry or kept mark,
  // else null (no scope). The entry of an act tab (or a kept one) gives
  // {scope, act: true}: the new tab is an act tab too, and that of a job tab
  // {scope, job: true}. A fetch tab (or a kept one) gives {fetch: true}: the
  // new tab is a fetch tab too.
  opener(tabId) {
    this.#prune();
    if (this.#fetches.has(tabId) || this.#keptFetches.has(tabId)) return { fetch: true };
    const act = this.#acts.has(tabId) || this.#keptActs.has(tabId) ? { act: true }
      : this.#jobs.has(tabId) || this.#keptJobs.has(tabId) ? { job: true } : {};
    if (this.#orphans.has(tabId) || this.#keptOrphans.has(tabId)) return { orphan: true };
    if (this.#entries.has(tabId)) return { scope: this.#entries.get(tabId), ...act };
    if (this.#marks.has(tabId)) return { mark: true };
    if (this.#kept.has(tabId)) return { scope: this.#kept.get(tabId).scope, ...act };
    if (this.#keptMarks.has(tabId)) return { mark: true };
    return null;
  }

  // The new tab of opener() joins the map, the orphan set or the marks. From
  // the first applied set_scopes after the worker's start on, a scope with no
  // list never enters the map: its tab joins the orphan set. Before it, such
  // a tab enters the map with its scope (that set_scopes sweeps it). A tab of
  // a marked tab is marked, a tab of an act tab is an act tab, and a tab of
  // a fetch tab is a fetch tab (not in the map), and a tab of a job tab is a
  // job tab. Gives {orphan: true}, {mark: true}, {fetch: true}, {scope},
  // {scope, act: true} or {scope, job: true} (the tab entered the map) or null.
  adopt(tabId, from) {
    if (from === null) return null;
    if (from.fetch) {
      this.#fetches.add(tabId);
      return { fetch: true };
    }
    if (from.mark) {
      this.#marks.add(tabId);
      return { mark: true };
    }
    if (from.orphan || (this.reference !== null && this.reference.listOf(from.scope) === null)) {
      this.#orphans.add(tabId);
      return { orphan: true };
    }
    this.#entries.set(tabId, from.scope);
    if (from.act) {
      this.#acts.add(tabId);
      return { scope: from.scope, act: true };
    }
    if (from.job) {
      this.#jobs.add(tabId);
      return { scope: from.scope, job: true };
    }
    return { scope: from.scope };
  }

  // tabs.onReplaced: the removed tab leaves the map (its entry is kept), the
  // orphan set and the marks; its added tab takes its place (opener() before,
  // adopt() after).
  release(tabId) {
    this.#incognito.delete(tabId);
    this.leave(tabId);
    this.#leaveOrphans(tabId);
    this.#leaveMarks(tabId);
    this.#leaveActs(tabId);
    this.#leaveFetches(tabId);
    this.#leaveJobs(tabId);
  }

  // ---- set_scopes ----

  // A new applied object becomes the reference. It drops the kept entries of
  // each scope that it gives a list, so a popup of an old tab never joins a
  // later session of the same name.
  applyReference(next) {
    this.reference = next;
    for (const [tabId, k] of this.#kept) if (next.listOf(k.scope) !== null) this.#kept.delete(tabId);
  }
}
