// The receiver's state per worker (one per chrome object): the attachments
// (attach.js), the tab-to-scope map and its copy (tabmap.js), the session
// rules (dnr.js), the removal queue (removals.js), the popups with their
// retry (popups.js) and the worker removal at a marked tab's leave
// (workers.js), with the chrome events that change the map and the operator
// marks. The bridge (bridge.js), set_scopes (allowlist.js) and the
// import (importer.js) share it.
//
// The operator mark (C10, each tab's scope; choice 3 of the design, part 1d):
// a tab that starts at Chrome's New Tab page, that no page opened and that no
// bridge op created is the operator's own tab in the live view (no agent tab
// starts there: the relay opens about:blank only and refuses chrome: URLs). A
// popup of a marked tab is marked too, and so is the tab that replaces one.
// A marked tab has no scope; set_scopes' operator value gives what it may
// open (C5: rule 8 with "*", the named list's rules with a name, no rule
// with null). The bridge never attaches, selects or closes it, and no
// connection sees it.
//
// The act of the stored sign-ins (act.js): an incognito tab gets no mark and
// no scope, except an act tab, which has its caller's scope for the list
// rules (C10, the act window). The fetch window of PageFetch
// (fetch-window.js): a fetch tab has no scope and no mark (C10, the fetch
// window). The job window of the triggered jobs (job-window.js): a job tab is
// an agent tab of its job's scope (C10, the job window). The act's, the
// fetch's and the job's work run in one chain (serial).
import { Act, NOT_AGENT_WINDOW } from "./act.js";
import { attachments, call } from "./attach.js";
import { addressRulesName, publicRulesName, SessionRules } from "./dnr.js";
import { FetchWindow } from "./fetch-window.js";
import { Guard } from "./guard.js";
import { JobWindow } from "./job-window.js";
import { Popups } from "./popups.js";
import { Removals } from "./removals.js";
import { addressHostCovers } from "./lib/domains.js";
import { FEATURES } from "./link.js";
import { ANY, listCovers, PUBLIC } from "./scopes.js";
import { TabMap } from "./tabmap.js";
import { Workers } from "./workers.js";

export const NO_LIST = "no list for this scope";
// The URL of a tab that the operator opens (Ctrl+T, Ctrl+N, the new-tab
// button): Chrome's tabs.onCreated names it in pendingUrl, with url ""
// (measured on Chromium 156). The page then commits at another chrome: URL
// (chrome://new-tab-page-third-party/ there).
export const NEW_TAB_URL = "chrome://newtab/";

// The tab starts at the New Tab page: its pendingUrl, else its url.
const startsAtNewTab = (tab) => (tab.pendingUrl || tab.url) === NEW_TAB_URL;

export class Receiver {
  // The timers and the clock; the bridge sets its own (tests use fake ones).
  clock = {
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h),
    now: () => Date.now(),
  };
  // The bridge sends an event of C10 through this (bridge.js sets it).
  emit = () => {};
  // The blocked notices of C4 go through this (sw.js sets it: the link).
  notify = () => {};
  // Copy keys whose removal failed or came late: the next set_scopes removes them again.
  staleKeys = new Set();
  // The hello's features (link.js); set_scopes applies its addresses only with "addresses".
  features = FEATURES;
  // Act tabs whose join of the act's rules runs: no scope rule names them yet (act.js).
  #joining = new Set();
  // The one chain of the act's, the fetch's and the job's work (act.js, fetch-window.js, job-window.js).
  #private = Promise.resolve();
  // A promise of the platform's read (isMac), once.
  #mac = null;

  constructor(chrome) {
    this.chrome = chrome;
    this.att = attachments(chrome);
    const clock = {
      setTimer: (fn, ms) => this.clock.setTimer(fn, ms),
      clearTimer: (h) => this.clock.clearTimer(h),
      now: () => this.clock.now(),
    };
    this.map = new TabMap(chrome, clock);
    this.rules = new SessionRules(chrome, () => this.#model(), clock, () => (this.map.current.operator === ANY ? this.map.marked() : []), () => this.map.marked(),
      (tabId) => this.map.isOrphan(tabId) || (this.map.has(tabId) && this.listName(this.map.scopeOf(tabId)) === null));
    // The merge guard's floor (C5): a tab that leaves the bridge leaves its guard first.
    this.att.onUnguard = (tabIds) => this.rules.unguard(tabIds);
    this.removals = new Removals(chrome, {
      att: this.att, map: this.map, clock, closable: (tabId) => this.job.closable(tabId), bareJob: () => this.isMac(),
    });
    // A reset's detach of a tab waits for the receiver's close commands that run on it (C10).
    this.att.closeCommands = (tabId) => this.removals.openCommands(tabId);
    this.popups = new Popups(this);
    this.guard = new Guard(this);
    this.workers = new Workers(this);
    this.act = new Act(this);
    this.fetchWindow = new FetchWindow(this);
    this.job = new JobWindow(this);
    // The start's one read of the copy gives the record of workers.js back
    // too, and the act windows, fetch windows and job windows of a worker
    // before this one (they close).
    this.map.onCopy = (data) => {
      this.workers.restored(data);
      this.act.restored(data);
      this.fetchWindow.restored(data);
      this.job.restored(data);
    };
    // A start whose read of the copy failed or came late can leave a job window that no key names (C10, the job window).
    this.map.onCopyLost = () => this.job.copyLost();
    this.att.holds.onKept = (tabId) => this.popups.paused(tabId);
    this.att.onEagerOn = (tabId) => Promise.all([this.popups.lookUp(tabId), this.job.eagerOn(tabId)]);
    this.#listen();
  }

  // The lists of the open tabs of the map, under the last set_scopes: list
  // name -> {entries, tabIds}. With an operator value that names a list, the
  // marked tabs are in that list's tabIds too. A scope with addresses (C4)
  // also has its own name, addressRulesName, with {entries: {addresses}}: two
  // scopes of one list can hold different addresses.
  #model() {
    const cur = this.map.current;
    const out = new Map();
    const add = (name, entries, tabId) => {
      if (!out.has(name)) out.set(name, { entries, tabIds: [] });
      out.get(name).tabIds.push(tabId);
    };
    for (const [tabId, scope] of this.map.entries()) {
      if (this.#joining.has(tabId)) continue; // its scope rule waits for the act's rules
      const name = this.listName(scope);
      if (name === null) continue;
      add(name, cur.entriesOf(scope), tabId);
      const addresses = cur.addressesOf(scope);
      if (addresses.length > 0) add(addressRulesName(scope), { addresses }, tabId);
    }
    if (cur.operator !== null && cur.operator !== ANY) for (const tabId of this.map.marked()) add(cur.operator, cur.lists[cur.operator], tabId);
    return out;
  }

  // C10 at the worker's start, before the native port connects: every
  // session rule goes (and dynamic rules 2 and 4), then the map comes back
  // from its copy. Never rejects.
  startup() {
    // The start keeps the act's rules (ids 10 to 77) of a worker before
    // this one until the act's end has closed the act windows and act tabs
    // of the copy; that end then removes them (C10, the act window). The
    // fetch window's rules (ids 78 to 88) stay the same way until the
    // fetch's end (C10, the fetch window). A job window has no rules of its
    // own: the copy's job windows and job tabs close (C10, the job window).
    return this.map.restore(() => this.rules.start()).then(() => {
      if (this.act.open) void this.act.endAtStart().catch(() => {});
      if (this.fetchWindow.open) void this.fetchWindow.endAtStart().catch(() => {});
      if (this.job.open) void this.job.endAtStart().catch(() => {});
    });
  }

  // On a Mac Chrome keeps running with no window, so a job's, an act's and a
  // fetch's closes need no window rule (C10). A read that fails counts as no
  // Mac: the rule stays.
  isMac() {
    if (this.#mac === null) this.#mac = call(() => this.chrome.runtime.getPlatformInfo()).then((i) => !!i && i.os === "mac", () => false);
    return this.#mac;
  }

  // The act's, the fetch's and the job's work run one at a time, in one
  // chain: a window's open, the act's rules and cookies, the job's cookies,
  // and each end. So no two private windows ever open: the second one's
  // check of the incognito tabs comes after the first one's window.
  serial(fn) {
    const run = this.#private.then(fn);
    this.#private = run.then(() => {}, () => {});
    return run;
  }

  // The list of a tab's scope under the last set_scopes (for its two rules).
  // A scope's "*" (C4, the blanket profile and the repo profiles) has its two
  // allow rules of C5's public rules under a name of its own
  // (publicRulesName): the name "*" stays rule 8's, the operator's.
  listName(scope) {
    const name = scope === undefined ? null : this.map.current.listOf(scope);
    return name === PUBLIC ? publicRulesName(scope) : name;
  }

  // Every rule update of a scope's tab names both of its names.
  ruleNames(scope) {
    return scope === undefined ? [null] : [this.listName(scope), addressRulesName(scope)];
  }

  // The rules of the marked tabs under the last set_scopes, for
  // rules.replaceLists: ANY (rule 8), the operator's list, or null (none).
  markList() {
    return this.map.current.operator;
  }

  // A tab got or lost the mark: the rules of the marks, and a check of the
  // worker removal (a site that no marked tab shows any more).
  #markRules() {
    void this.rules.replaceLists([this.markList()]).catch(() => {});
    // The floor leaves the marked tabs out (C5, the merge guard's floor).
    void this.rules.syncFloor().catch(() => {});
    void this.workers.schedule();
  }

  // A tab's list under set (a ScopeSet; C5): ANY (every host: a marked tab
  // with the operator value "*"), its entries, or null (no list). A tab of the
  // orphan set has none; a tab of a scope has its scope's list; a marked tab
  // its operator value; any other tab of no scope the union of the lists. The
  // closing rule reads it (by the last applied set_scopes), and so does C5's
  // guard (guard.js, by the last set_scopes); the restore tab of a running
  // import is the caller's case.
  tabList(tabId, set) {
    if (this.map.isOrphan(tabId)) return null;
    const scope = this.map.scopeOf(tabId);
    if (scope !== undefined) return set.entriesOf(scope);
    if (this.map.isMarked(tabId)) return set.markEntries();
    return set.union();
  }

  // A marked tab has no scope, so it never gets addresses (C4).
  tabAddresses(tabId, set) {
    if (this.map.isOrphan(tabId)) return [];
    return set.addressesOf(this.map.scopeOf(tabId));
  }

  // The closing rule and the guard read it; every name-only path reads
  // tabList alone, so an address never reaches one.
  tabCovers(tabId, set, host) {
    return listCovers(this.tabList(tabId, set), host) || addressHostCovers(this.tabAddresses(tabId, set), host);
  }

  // A key of the copy goes: true when it went. A failure leaves it for the
  // next set_scopes (and so does one that ends too late: allowlist.js).
  dropKey(tabId) {
    const key = "tab:" + tabId;
    return this.map.removeKey(tabId).then(() => {
      this.staleKeys.delete(key);
      return true;
    }, () => {
      this.staleKeys.add(key);
      return false;
    });
  }

  // A new tab of the orphan set: it closes in the removal queue, by the
  // receiver's close.
  orphanClose(tabId) {
    this.map.addOrphan(tabId);
    void this.removals.closeOwn({ ids: [tabId] }).catch(() => {});
  }

  // A new tab that a tab of the map replaces (tabs.onReplaced) or opens (a
  // popup, from webNavigation.onCreatedNavigationTarget) takes that tab's
  // scope (C10, each tab's scope). from: map.opener() of the other tab. The
  // new tab enters the map: bridge.tabScope goes as soon as the entry is in
  // the map, then its key and its list's rules follow (got.ruled: that rule
  // update). Or (a scope with no list from the first applied set_scopes on,
  // or a tab of the orphan set) it joins the orphan set and closes, with no
  // key and no bridge.tabScope. A tab of a marked tab is marked: no key, no
  // bridge.tabScope, and the rules of the marks follow (got.ruled); a bridge
  // tab that gets the mark is detached (a marked tab is never a bridge tab).
  // A tab of an act tab, a fetch tab or a job tab is one too (below). A tab
  // that closed gets nothing (no stale entry). Gives what map.adopt() gives.
  adoptTab(tabId, from) {
    if (this.map.isGone(tabId)) return null;
    const got = this.map.adopt(tabId, from);
    if (got && got.orphan) {
      this.orphanClose(tabId);
      void this.rules.join91(tabId).catch(() => {});
    } else if (got && got.act) {
      // A tab of an act tab is an act tab: no bridge.tabScope and no key
      // tab:<id> (no connection sees it), but a key acttab:<id>, so a worker
      // that starts again closes it. It joins the tabIds of the act's rules
      // A, B, D and E first (while they hold), then its list's rules, so its
      // first navigation waits for both. A join that fails closes it.
      this.#joining.add(tabId);
      this.act.keepTab(tabId);
      const joined = this.rules.addActTab(tabId);
      got.ruled = joined.then(() => {
        this.#joining.delete(tabId);
        return this.rules.replaceLists(this.ruleNames(got.scope));
      }, (e) => {
        this.#joining.delete(tabId);
        if (this.map.has(tabId)) this.map.leave(tabId);
        if (!this.map.isGone(tabId)) this.orphanClose(tabId);
        throw e;
      });
      got.ruled.catch(() => {});
    } else if (got && got.fetch) {
      // A tab of a fetch tab is a fetch tab: no bridge.tabScope and no key
      // tab:<id>, but a key fetchtab:<id>, so a worker that starts again
      // closes it. It joins the tabIds of the fetch window's rules (the
      // any-host rule and the blocks of the refused addresses) while they
      // hold. A join that fails closes it.
      this.fetchWindow.keepTab(tabId);
      got.ruled = this.rules.addFetchTab(tabId).catch((e) => {
        if (!this.map.isGone(tabId)) this.orphanClose(tabId);
        throw e;
      });
      got.ruled.catch(() => {});
    } else if (got && got.job) {
      // A tab of a job tab is a job tab: its scope and bridge.tabScope, as an
      // agent tab's popup, but a key jobtab:<id> (no key tab:<id>), so a
      // worker that starts again closes it.
      this.emit("bridge.tabScope", { tabId, scope: got.scope });
      this.job.keepTab(tabId);
      got.ruled = this.rules.replaceLists(this.ruleNames(got.scope));
      got.ruled.catch(() => {});
    } else if (got && got.mark) {
      got.ruled = this.rules.replaceLists([this.markList()]);
      got.ruled.catch(() => {});
      if (this.att.isBridgeTab(tabId)) void this.att.detach(tabId).catch(() => {});
    } else if (got) {
      this.emit("bridge.tabScope", { tabId, scope: got.scope });
      void this.map.writeKey(tabId, got.scope).catch(() => {});
      got.ruled = this.rules.replaceLists(this.ruleNames(got.scope));
      got.ruled.catch(() => {});
    }
    return got;
  }

  opened(tabId, sourceTabId) {
    const ids = Number.isInteger(tabId) && Number.isInteger(sourceTabId);
    const unmarked = Number.isInteger(tabId) && this.map.unmark(tabId);
    const got = ids ? this.adoptTab(tabId, this.map.opener(sourceTabId)) : null;
    if (unmarked && !(got && got.mark)) this.#markRules();
    if (ids) this.guard.opened(tabId, sourceTabId);
    this.popups.adopted(tabId, got);
  }

  // windows.create with the mark "act" (C10, the act window): act.js.
  createAct(scope, data, op) {
    return this.act.create(scope, data, op, NO_LIST);
  }

  // windows.create with the mark "fetch" (C10, the fetch window):
  // fetch-window.js. The scope needs no list.
  createFetch(data, op) {
    return this.fetchWindow.create(data, op);
  }

  // windows.create with the mark "job" (C10, the job window): job-window.js.
  createJob(scope, data, op) {
    return this.job.create(scope, data, op, NO_LIST);
  }

  // tabs.create and windows.create (C10, each tab's scope): the scope of the
  // last applied set_scopes has a list, else no list for this scope and no
  // tab. create() calls Chrome at once (no await before it). The new tab
  // gets the scope; the op answers when the tab's scope rule is in force and
  // its key is in the copy. A tab or window that Chrome put into an incognito
  // window (a tabs.create with no windowId while one has the focus) is no
  // agent tab: it closes, and the op answers not an agent window.
  createTab(scope, create, tabOf) {
    if (!this.map.hasList(scope)) return Promise.reject(new Error(NO_LIST));
    const made = new Promise((resolve) => resolve(create()));
    return this.#adoptNew(made, scope, tabOf);
  }

  // A client's tabs.create (C10): a windowId of an incognito window (an act
  // window, an act popup's window, the operator's) gets not an agent window
  // and opens nothing. With no windowId while an incognito tab is open, the
  // tab opens in a window of the default context (the focused one, else the
  // last), so a focused incognito window never takes it (review-ce44 N9).
  // With no incognito tab, Chrome gets the call as it came.
  newTab(props) {
    const c = this.chrome;
    if (Object.hasOwn(props, "windowId")) {
      return call(() => c.windows.get(props.windowId)).then((w) => {
        if (w && w.incognito === true) throw new Error(NOT_AGENT_WINDOW);
        return c.tabs.create(props);
      });
    }
    if (!this.map.hasIncognito()) return c.tabs.create(props);
    return call(() => c.windows.getAll({ windowTypes: ["normal"] })).then((all) => {
      const normal = (Array.isArray(all) ? all : []).filter((w) => w && w.incognito !== true && Number.isInteger(w.id));
      const w = normal.find((x) => x.focused) ?? normal.at(-1);
      return c.tabs.create(w ? { ...props, windowId: w.id } : props);
    });
  }

  #adoptNew(made, scope, tabOf) {
    return made.then(async (result) => {
      const tabId = tabOf(result);
      if (result && result.incognito === true) {
        if (Number.isInteger(tabId)) this.orphanClose(tabId);
        throw new Error(NOT_AGENT_WINDOW);
      }
      if (Number.isInteger(tabId)) await this.#assign(tabId, scope);
      return result;
    });
  }

  async #assign(tabId, scope) {
    // No stale entry: a tab that closed gets none.
    if (this.map.isGone(tabId)) return;
    // No bridge op creates a marked tab (its URL is about:blank, so Chrome's
    // tabs.onCreated never names the New Tab page; this keeps the rule).
    const unmarked = this.map.unmark(tabId);
    if (unmarked) this.#markRules();
    // A sweep came during the op: the scope check again at the entry write.
    if (!this.map.hasList(scope)) {
      this.orphanClose(tabId);
      throw new Error(NO_LIST);
    }
    this.map.set(tabId, scope);
    const ruled = this.rules.replaceLists(this.ruleNames(scope));
    const copied = this.map.writeKey(tabId, scope);
    const [r, k] = await Promise.allSettled([ruled, copied]);
    if (r.status === "fulfilled" && k.status === "fulfilled") return;
    // A failed rule update fails closed, and a failed write of the key is
    // handled the same way: the new tab leaves the map and closes.
    if (this.map.has(tabId)) {
      this.map.leave(tabId);
      void this.dropKey(tabId);
      if (r.status === "fulfilled") void this.rules.replaceLists(this.ruleNames(scope)).catch(() => {});
    }
    if (!this.map.isGone(tabId)) this.orphanClose(tabId);
    throw r.status === "rejected" ? r.reason : k.reason;
  }

  #listen() {
    const c = this.chrome;
    // The operator mark, in the handler (before any await), so the bridge's
    // eager attach of the tab, which comes in the next listener of this
    // event, skips it. A tab whose navigation target came first is a page's
    // popup. The mark needs no restore of the map (no copy holds it); its
    // rule update runs in the rules' chain, after the start's removal.
    // An incognito tab gets no mark: all incognito tabs share the act's
    // context. The map learns each incognito tab here (C5, C10).
    c.tabs.onCreated.addListener((tab) => {
      this.map.noteTab(tab);
      this.popups.noteCreated(tab);
      this.job.created(tab);
      if (!tab || !Number.isInteger(tab.id) || tab.incognito === true || !startsAtNewTab(tab)) return;
      const id = tab.id;
      if (this.popups.has(id) || this.map.has(id) || this.map.isOrphan(id) || this.map.isGone(id) || this.att.isRestoreTab(id)) return;
      this.map.mark(id);
      this.#markRules();
    });
    // The entry goes and the event goes before any other await (the next
    // query of the removal queue and the relay then see the tab gone).
    c.tabs.onRemoved.addListener((tabId, removeInfo) => this.map.whenRestored(() => {
      const marked = this.map.isMarked(tabId);
      const scope = this.map.removed(tabId);
      this.popups.removed(tabId);
      this.guard.removed(tabId);
      this.job.tabRemoved(tabId);
      this.emit("tabs.onRemoved", { tabId, removeInfo });
      this.removals.tabRemoved(tabId);
      if (scope !== undefined) {
        void this.rules.replaceLists(this.ruleNames(scope)).catch(() => {});
        void this.dropKey(tabId);
      } else {
        void this.rules.drop91(tabId).catch(() => {});
      }
      if (marked) this.#markRules();
    }));
    // The added tab takes the removed tab's scope (or its mark); bridge.tabScope
    // goes right before the receiver's tabs.onReplaced event. A scope with no
    // list (from the first applied set_scopes on), or a tab of the orphan set:
    // the added tab joins the orphan set and closes.
    c.tabs.onReplaced.addListener((addedTabId, removedTabId) => this.map.whenRestored(() => {
      const before = this.map.scopeOf(removedTabId);
      // The added tab takes only the removed tab's state: a mark that its own
      // tabs.onCreated gave it goes first.
      const marked = this.map.unmark(addedTabId) || this.map.isMarked(removedTabId);
      const from = this.map.opener(removedTabId);
      const incognito = this.map.isIncognito(removedTabId);
      this.map.release(removedTabId);
      if (incognito) this.map.noteTab({ id: addedTabId, incognito: true });
      this.popups.removed(removedTabId);
      this.guard.replaced(addedTabId, removedTabId);
      this.job.replaced(addedTabId, removedTabId);
      const got = this.adoptTab(addedTabId, from);
      this.emit("tabs.onReplaced", { addedTabId, removedTabId });
      this.removals.tabRemoved(removedTabId);
      if (before !== undefined) {
        void this.dropKey(removedTabId);
        void this.rules.replaceLists(this.ruleNames(before)).catch(() => {});
      } else {
        void this.rules.drop91(removedTabId).catch(() => {});
      }
      // The added tab's mark replaced the rules of the marks already; its
      // pages join the record of workers.js, and the removed tab's other
      // origins go.
      if (marked && !(got && got.mark)) this.#markRules();
      if (got && got.mark) void this.workers.schedule({ learn: true });
    }));
    // A popup takes the scope of its sourceTabId (never chrome.tabs'
    // openerTabId: it names the active tab): the entry is in the map in the
    // handler, then bridge.tabScope, its key and its list's rules. A popup of
    // a marked tab is marked. Then the event goes, and (with the eager attach
    // off) the popup's tabs.onCreated after it. receiver.js sends this event:
    // it changes the map. A page opened this tab, so a mark that its
    // tabs.onCreated gave it goes: it takes its opener's scope or mark.
    c.webNavigation.onCreatedNavigationTarget.addListener((details) => {
      const tabId = details && details.tabId;
      this.popups.target(tabId);
      return this.map.whenRestored(() => {
        if (!this.popups.byOpener(tabId)) this.opened(tabId, details && details.sourceTabId);
        this.emit("webNavigation.onCreatedNavigationTarget", { details });
        this.popups.announced(tabId);
      });
    });
    // C5's guard (layers 2 and 3) and the blocked notice of a navigation that
    // DNR blocked (C4): guard.js. They come before the bridge's listeners of
    // these events (popups.js, the relay's events).
    c.webNavigation.onBeforeNavigate.addListener((d) => this.guard.beforeNavigate(d));
    c.webNavigation.onCommitted.addListener((d) => this.guard.committed(d));
    c.webNavigation.onErrorOccurred.addListener((d) => this.guard.errorOccurred(d));
    // A frame of any tab commits, or its navigation ends on an error page: the
    // worker removal's record and check (workers.js).
    c.webNavigation.onCommitted.addListener((d) => this.workers.committed(d));
    c.webNavigation.onErrorOccurred.addListener((d) => this.workers.errorOccurred(d));
    // A download of a fetch window: the receiver cancels it (fetch-window.js; C10, the fetch window).
    c.downloads.onCreated.addListener((item) => this.fetchWindow.downloadCreated(item));
  }
}

// One Receiver per chrome object (one per worker start).
const byChrome = new WeakMap();

export function receiver(chrome) {
  let r = byChrome.get(chrome);
  if (!r) {
    r = new Receiver(chrome);
    byChrome.set(chrome, r);
  }
  return r;
}
