// A small fake of the chrome APIs the receiver uses. Every call is recorded in
// fake.calls as [apiPath, args]. A test replaces one API's behaviour with
// fake.impl[apiPath] = (...args) => result.
//
// The fake models one browser behaviour for the restore page: when
// fake.autoNavigate is true (the default), tabs.update fires
// debugger.onEvent "Fetch.requestPaused" for the new URL, and a later
// "Fetch.fulfillRequest" for that request fires webNavigation.onCompleted.
//
// For the bridge (C10): fake.targets_ is what debugger.getTargets returns,
// and runtime.id is the agent package's ID in the bridge vector.
//
// For the removals (C10): tabs.remove of a tab of fake.tabs_ removes it and
// fires tabs.onRemoved before it answers; Target.closeTarget of a target of
// fake.targets_ does the same for its tab (Chrome closes it with no
// beforeunload). With fake.trackNewTabs, a tab of tabs.create gets a target
// ("T<id>") and closes the same way. fake.sessionRules_ and fake.dynamicRules_
// hold the DNR rules. An updateSessionRules call whose result holds more than
// fake.regexLimit_ rules with a regexFilter fails as a whole (Chrome's
// MAX_NUMBER_OF_REGEX_RULES, 1000).
// When fake.autoNavigate is true, the import's last script (leaveRestorePage)
// fires webNavigation.onCommitted for its URL.
//
// For the act of the stored sign-ins (C4, C10; act.js): extension.isAllowedIncognitoAccess
// gives fake.incognitoAllowed, cookies.getAllCookieStores gives fake.cookieStores_, and
// cookies.getAll with a storeId gives the cookies of that store (a cookie with no storeId is of
// the default store "0", which a getAll with no storeId reads). As real Chrome does
// (review-46b B1), getAllCookieStores lists a store other than "0" only while an incognito tab
// is open, and the last incognito tab's close drops it from fake.cookieStores_. The
// off-the-record profile itself lives while an incognito tab of fake.tabs_ is open and then
// fake.otrLingerMs longer (real Chrome: up to about 1 s; fake.dropOtr() ends it at once): while
// it lives, cookies.getAll({storeId: "1"}) answers its cookies; else it rejects with Chrome's
// 'Invalid cookie store id: "1".'.
//
// A debugger command needs an attachment of the tab, as in Chrome: a
// sendCommand on a tab with no debugger.attach since its last detach rejects
// (fake.attached_; a command sent right behind the attach call counts, as
// Chrome runs them in order; an attach that fails takes it back).
// Target.getTargetInfo gives the tab's target info, with an openerId only for
// a tab of fake.openers_ (tabId -> the opener's target id).
// Page.getNavigationHistory gives fake.histories_.get(tabId), else one link
// entry (a new tab's).
//
// For the worker removal of the recorded origins (C5): webNavigation.getAllFrames
// gives fake.frames_.get(tabId) when the test set it, else the main frame of a
// tab of fake.tabs_ at its url, and null for a tab that does not exist (as
// Chrome does).

function makeEvent() {
  const listeners = [];
  return {
    addListener: (fn) => listeners.push(fn),
    removeListener: (fn) => {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    hasListener: (fn) => listeners.includes(fn),
    fire: (...args) => listeners.slice().map((fn) => fn(...args)),
    listeners,
  };
}

const later = (fn) => setTimeout(fn, 0);

// Chrome converts an executeScript result to its own value type, whose
// dictionaries sort their keys (measured on Chromium 156). A string is kept.
function chromeResult(x) {
  if (Array.isArray(x)) return x.map(chromeResult);
  if (x !== null && typeof x === "object") {
    const out = {};
    for (const k of Object.keys(x).sort()) out[k] = chromeResult(x[k]);
    return out;
  }
  return x;
}

export function makeFakeChrome() {
  const calls = [];
  const fake = {
    calls,
    ports: [],
    tabs_: [],
    cookies_: [],
    cookieDomains: null, // the domain filter of cookies.getAll: null, "chrome" or "partitioned-all" (see cookies.getAll)
    liveCookies: false, // true: cookies.set and cookies.remove change cookies_ as Chrome does (see cookies.remove)
    impl: {},
    autoNavigate: true,
    paused: new Map(), // requestId -> {tabId, url}
    storage_: { local: {}, session: {} },
    permissions_: { origins: [], permissions: [] },
    partitionKey: undefined, // reply of cookies.getPartitionKey, or undefined for none
    pageRead: { storage: { local: {}, session: {}, idb: [], caches: [] }, skipped: [] },
    restorePageCheck: true, // the answer of the storage export's page check (isRestorePage)
    permissionAnswer: true,
    pageResult: { local: 0, session: 0, idb_databases: 0, idb_records: 0, cache_entries: 0, errors: [] },
    manifest: { version: "0.1.0" },
    targets_: [],
    trackAttachments: false, // model Chrome's attachment ownership for removal races
    trackDebuggerCommands: false, // detach fails running commands; an explicit detach sends no onDetach
    debuggerCommands_: new Set(),
    sessionRules_: [],
    regexLimit_: 1000,
    incognitoAllowed: true,
    cookieStores_: [{ id: "0", tabIds: [] }],
    otrLingerMs: 0,
    otrLingering_: null, // the off-the-record profile after its last incognito tab closed (a token), or null
    dynamicRules_: [],
    trackNewTabs: false,
    frames_: new Map(), // tabId -> the frames that webNavigation.getAllFrames gives
    openers_: new Map(), // tabId -> the openerId of its Target.getTargetInfo
    histories_: new Map(), // tabId -> the answer of its Page.getNavigationHistory
    attached_: new Set(), // the tabs that this extension attached
    created_: new Map(), // tabId -> windowId: the tabs of tabs.create, with trackNewTabs
    chrome: null,
  };
  const rec = (path, impl) => (...args) => {
    calls.push([path, args]);
    const f = Object.hasOwn(fake.impl, path) ? fake.impl[path] : impl;
    const tabId = path.startsWith("debugger.") && args[0] ? args[0].tabId : undefined;
    const had = fake.attached_.has(tabId);
    if (path === "debugger.attach") fake.attached_.add(tabId);
    if (path === "debugger.detach") fake.attached_.delete(tabId);
    const result = f ? f(...args) : undefined;
    if (path === "debugger.attach" && !had) Promise.resolve(result).catch(() => fake.attached_.delete(tabId));
    if (path !== "debugger.sendCommand" || !fake.trackDebuggerCommands) return result;
    let reject;
    const detached = new Promise((res, rej) => (reject = rej));
    const command = { tabId: args[0].tabId, reject };
    fake.debuggerCommands_.add(command);
    return Promise.race([result, detached]).finally(() => fake.debuggerCommands_.delete(command));
  };
  const port = {
    posted: [],
    onMessage: makeEvent(),
    onDisconnect: makeEvent(),
    postMessage(msg) {
      calls.push(["port.postMessage", [msg]]);
      port.posted.push(msg);
    },
    fireMessage: (msg) => port.onMessage.fire(msg),
    fireDisconnect: () => port.onDisconnect.fire(port),
  };
  let requestSeq = 0;
  // A storage area. get(keys) takes a string, a list or null; set() fires
  // chrome.storage.onChanged with {key: {oldValue, newValue}}, "<area>".
  function makeArea(name) {
    return {
      get: rec("storage." + name + ".get", async (keys) => {
        const data = fake.storage_[name];
        if (keys === null || keys === undefined) return structuredClone(data);
        const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
        const out = {};
        for (const k of list) if (Object.hasOwn(data, k)) out[k] = structuredClone(data[k]);
        return out;
      }),
      set: rec("storage." + name + ".set", async (items) => {
        const changes = {};
        for (const [k, v] of Object.entries(items)) {
          changes[k] = { oldValue: fake.storage_[name][k], newValue: structuredClone(v) };
          fake.storage_[name][k] = structuredClone(v);
        }
        chrome.storage.onChanged.fire(changes, name);
      }),
      remove: rec("storage." + name + ".remove", async (keys) => {
        const changes = {};
        for (const k of typeof keys === "string" ? [keys] : keys) {
          if (!Object.hasOwn(fake.storage_[name], k)) continue;
          changes[k] = { oldValue: fake.storage_[name][k], newValue: undefined };
          delete fake.storage_[name][k];
        }
        if (Object.keys(changes).length > 0) chrome.storage.onChanged.fire(changes, name);
      }),
    };
  }
  const chrome = {
    runtime: {
      id: "abcdefghijklmnopabcdefghijklmnop",
      getURL: (path) => "chrome-extension://abcdefghijklmnopabcdefghijklmnop/" + path,
      get lastError() {
        calls.push(["runtime.lastError", []]);
        return undefined;
      },
      connectNative: rec("runtime.connectNative", () => {
        // A fresh port per connect, so a test can fire a disconnect on the old one.
        const p = Object.create(port, {
          posted: { value: [] },
          onMessage: { value: makeEvent() },
          onDisconnect: { value: makeEvent() },
        });
        p.postMessage = (msg) => {
          calls.push(["port.postMessage", [msg]]);
          p.posted.push(msg);
        };
        p.fireMessage = (msg) => p.onMessage.fire(msg);
        p.fireDisconnect = () => p.onDisconnect.fire(p);
        fake.ports.push(p);
        return p;
      }),
      getManifest: () => fake.manifest,
      reload: rec("runtime.reload", () => {}),
      sendMessage: rec("runtime.sendMessage", async () => undefined),
      getPlatformInfo: rec("runtime.getPlatformInfo", async () => ({ os: "linux", arch: "x86-64" })),
      openOptionsPage: rec("runtime.openOptionsPage", async () => {}),
      onMessage: makeEvent(),
      onStartup: makeEvent(),
    },
    declarativeNetRequest: {
      updateDynamicRules: rec("declarativeNetRequest.updateDynamicRules", async (d) => {
        fake.dynamicRules_ = applyRules(fake.dynamicRules_, d);
      }),
      updateSessionRules: rec("declarativeNetRequest.updateSessionRules", async (d) => {
        const next = applyRules(fake.sessionRules_, d);
        if (next.filter((r) => r.condition && typeof r.condition.regexFilter === "string").length > fake.regexLimit_) {
          throw new Error("The number of regex rules exceeds the limit.");
        }
        fake.sessionRules_ = next;
      }),
      getSessionRules: rec("declarativeNetRequest.getSessionRules", async () => structuredClone(fake.sessionRules_)),
    },
    browsingData: {
      remove: rec("browsingData.remove", async () => {}),
    },
    tabs: {
      query: rec("tabs.query", async () => fake.tabs_.map((t) => ({ ...t }))),
      get: rec("tabs.get", async (tabId) => {
        const t = fake.tabs_.find((x) => x.id === tabId);
        if (!t) throw new Error("No tab with id: " + tabId);
        return { ...t };
      }),
      remove: rec("tabs.remove", async (tabId) => {
        fake.closeTab(tabId);
      }),
      create: rec("tabs.create", async (props) => {
        const tab = { id: 900 + calls.length, ...props };
        if (fake.trackNewTabs) {
          fake.created_.set(tab.id, props.windowId ?? 1);
          fake.targets_.push({ id: "T" + tab.id, tabId: tab.id, type: "page", attached: false });
        }
        return tab;
      }),
      update: rec("tabs.update", async (tabId, props) => {
        // about:blank makes no request (C5's guard sends a tab there).
        if (fake.autoNavigate && !/^about:blank([?#]|$)/.test(props.url ?? "")) fake.pauseRequest(tabId, props.url);
        return { id: tabId, ...props };
      }),
      reload: rec("tabs.reload", async () => {}),
      onCreated: makeEvent(),
      onUpdated: makeEvent(),
      onRemoved: makeEvent(),
      onReplaced: makeEvent(),
    },
    windows: {
      // A window is incognito when a tab of fake.tabs_ in it is (the act of the stored sign-ins).
      get: rec("windows.get", async (windowId) => (fake.tabs_.some((t) => t.windowId === windowId && t.incognito === true) ? { id: windowId, incognito: true } : { id: windowId })),
      getAll: rec("windows.getAll", async () => {
        const out = new Map();
        for (const t of fake.tabs_) if (Number.isInteger(t.windowId) && !out.has(t.windowId)) out.set(t.windowId, { id: t.windowId, incognito: t.incognito === true, focused: false, type: "normal" });
        return [...out.values()];
      }),
      create: rec("windows.create", async (data) => ({ id: 800 + calls.length, ...data })),
      update: rec("windows.update", async (windowId, info) => ({ id: windowId, ...info })),
      remove: rec("windows.remove", async () => {}),
    },
    downloads: {
      search: rec("downloads.search", async () => []),
      cancel: rec("downloads.cancel", async () => {}),
      erase: rec("downloads.erase", async () => []),
      onCreated: makeEvent(),
      onChanged: makeEvent(),
    },
    contentSettings: Object.fromEntries(
      ["location", "notifications", "camera", "microphone", "clipboard", "automaticDownloads", "cookies"].map((type) => [type, {
        set: rec("contentSettings." + type + ".set", async () => {}),
        clear: rec("contentSettings." + type + ".clear", async () => {}),
      }]),
    ),
    extension: {
      isAllowedIncognitoAccess: rec("extension.isAllowedIncognitoAccess", async () => fake.incognitoAllowed),
    },
    cookies: {
      // Without partitionKey: unpartitioned cookies only. With partitionKey {}:
      // every cookie, so the two reads overlap (as in Chrome). Without storeId:
      // the default store's. The domain filter (board ab-dkr) follows
      // fake.cookieDomains: null (the default) ignores it; "chrome" keeps a
      // cookie whose domain (without its leading dot) is the filter's domain or
      // a subdomain of it, in both reads (as Chromium 156 does, measured);
      // "partitioned-all" does so in the read without partitionKey only, and
      // the read with partitionKey {} gives every cookie of the store, of every
      // domain (a Chrome that does not filter that read by domain).
      getAll: rec("cookies.getAll", async (filter) => {
        if ((filter.storeId ?? "0") === "1" && !fake.tabs_.some((t) => t.incognito === true) && fake.otrLingering_ === null) {
          throw new Error('Invalid cookie store id: "1".');
        }
        const filtered = typeof filter.domain === "string" && (fake.cookieDomains === "chrome" || (fake.cookieDomains === "partitioned-all" && !filter.partitionKey));
        const want = String(filter.domain).replace(/^\./, "").toLowerCase();
        const ofDomain = (c) => {
          const d = String(c.domain).replace(/^\./, "").toLowerCase();
          return d === want || d.endsWith("." + want);
        };
        return fake.cookies_.filter((c) => (filter.partitionKey ? true : !c.partitionKey) && (c.storeId ?? "0") === (filter.storeId ?? "0") &&
          (!filtered || ofDomain(c))).map((c) => ({ ...c }));
      }),
      getAllCookieStores: rec("cookies.getAllCookieStores", async () =>
        structuredClone(fake.cookieStores_.filter((x) => x.id === "0" || fake.tabs_.some((t) => t.incognito === true)))),
      getPartitionKey: rec("cookies.getPartitionKey", async () =>
        fake.partitionKey ? { partitionKey: fake.partitionKey } : {}),
      // With fake.liveCookies a set replaces the cookie of its name, domain, path and partition key in cookies_.
      set: rec("cookies.set", async (details) => {
        if (!fake.liveCookies) return { ...details };
        const u = new URL(details.url);
        const domain = details.domain === undefined ? u.hostname : (details.domain.startsWith(".") ? details.domain : "." + details.domain);
        const c = {
          name: details.name, value: details.value, domain, hostOnly: details.domain === undefined, path: details.path ?? "/",
          secure: details.secure === true, httpOnly: details.httpOnly === true, sameSite: details.sameSite ?? "unspecified",
          session: details.expirationDate === undefined, storeId: details.storeId ?? "0",
          ...(details.expirationDate === undefined ? {} : { expirationDate: details.expirationDate }),
          ...(details.partitionKey ? { partitionKey: structuredClone(details.partitionKey) } : {}),
        };
        const same = (x) => x.name === c.name && x.domain === c.domain && x.path === c.path && (x.storeId ?? "0") === c.storeId &&
          JSON.stringify(x.partitionKey ?? null) === JSON.stringify(c.partitionKey ?? null);
        fake.cookies_ = [...fake.cookies_.filter((x) => !same(x)), c];
        return { ...c };
      }),
      // With fake.liveCookies a remove takes, as Chromium's CookieDeletionFilter with url and cookie_name, each cookie of
      // its name that a request to its URL would carry (domain, path and secure match; the same partition key), and
      // answers null when it took none.
      remove: rec("cookies.remove", async (details) => {
        if (!fake.liveCookies) return { ...details };
        const u = new URL(details.url);
        const host = u.hostname, path = u.pathname || "/";
        const carried = (c) => {
          const d = c.domain.replace(/^\./, "");
          const domainOk = c.hostOnly ? host === d : host === d || host.endsWith("." + d);
          const pathOk = path === c.path || (path.startsWith(c.path) && (c.path.endsWith("/") || path[c.path.length] === "/"));
          return c.name === details.name && (c.storeId ?? "0") === (details.storeId ?? "0") && domainOk && pathOk &&
            (!c.secure || u.protocol === "https:") && (c.partitionKey?.topLevelSite ?? null) === (details.partitionKey?.topLevelSite ?? null);
        };
        const gone = fake.cookies_.filter(carried);
        fake.cookies_ = fake.cookies_.filter((c) => !carried(c));
        return gone.length ? { url: details.url, name: details.name, storeId: details.storeId ?? "0" } : null;
      }),
    },
    debugger: {
      attach: rec("debugger.attach", async ({ tabId }) => {
        if (fake.trackAttachments) {
          const t = fake.targets_.find((x) => x.tabId === tabId);
          if (!t) throw new Error("No target with given id found");
          if (t.attached) throw new Error("Another debugger is already attached to the tab");
          t.attached = true;
        }
      }),
      detach: rec("debugger.detach", async ({ tabId }) => {
        if (!fake.trackAttachments) return;
        const t = fake.targets_.find((x) => x.tabId === tabId);
        if (t) t.attached = false;
        if (fake.trackDebuggerCommands) {
          for (const c of fake.debuggerCommands_) {
            if (c.tabId === tabId) c.reject(new Error("Detached while handling command."));
          }
        }
      }),
      getTargets: rec("debugger.getTargets", async () => fake.targets_.map((t) => ({ ...t }))),
      sendCommand: rec("debugger.sendCommand", async (target, method, params) => {
        if (!fake.attached_.has(target.tabId)) throw new Error(`Debugger is not attached to the tab with id: ${target.tabId}.`);
        if (method === "Target.closeTarget") {
          const t = fake.targets_.find((x) => x.id === params.targetId);
          if (!t) throw new Error("No target with given id found");
          fake.closeTab(t.tabId);
          return { success: true };
        }
        if (method === "Page.getNavigationHistory") {
          return structuredClone(fake.histories_.get(target.tabId) ?? { currentIndex: 0, entries: [{ id: 1, url: "", userTypedURL: "", title: "", transitionType: "link" }] });
        }
        if (method === "Target.getTargetInfo") {
          const t = fake.targets_.find((x) => x.tabId === target.tabId);
          const opener = fake.openers_.has(target.tabId) ? { openerId: fake.openers_.get(target.tabId) } : {};
          return { targetInfo: { targetId: t ? t.id : "T" + target.tabId, type: "page", title: "", url: "", attached: true, canAccessOpener: false, ...opener } };
        }
        if (method === "Fetch.fulfillRequest" && fake.paused.has(params.requestId)) {
          const { tabId, url } = fake.paused.get(params.requestId);
          later(() => chrome.webNavigation.onCompleted.fire({ tabId, frameId: 0, url }));
        }
        return {};
      }),
      onEvent: makeEvent(),
      onDetach: makeEvent(),
    },
    permissions: {
      request: rec("permissions.request", async () => fake.permissionAnswer),
      remove: rec("permissions.remove", async () => true),
      contains: rec("permissions.contains", async (p) =>
        (p.origins ?? []).every((o) => fake.permissions_.origins.includes(o))),
      onAdded: makeEvent(),
      getAll: rec("permissions.getAll", async () => ({
        origins: fake.permissions_.origins.slice(), permissions: fake.permissions_.permissions.slice(),
      })),
    },
    storage: {
      local: makeArea("local"),
      session: makeArea("session"),
      onChanged: makeEvent(),
    },
    scripting: {
      executeScript: rec("scripting.executeScript", async (injection) => {
        const isPageState = typeof injection.func === "function" && injection.func.name === "replacePageState";
        if (typeof injection.func === "function" && injection.func.name === "isRestorePage") {
          return [{ frameId: 0, result: fake.restorePageCheck }];
        }
        // readPageState returns its read as one JSON string. Unless the test
        // names another origin, the page shows the origin the reader expects.
        if (typeof injection.func === "function" && injection.func.name === "readPageState") {
          const read = Object.hasOwn(fake.pageRead, "origin") ? fake.pageRead : { origin: injection.args?.[1], ...fake.pageRead };
          return [{ frameId: 0, result: chromeResult(JSON.stringify(read)) }];
        }
        if (fake.autoNavigate && typeof injection.func === "function" && injection.func.name === "leaveRestorePage") {
          const { tabId } = injection.target;
          const url = injection.args?.[0];
          later(() => chrome.webNavigation.onCommitted.fire({ tabId, frameId: 0, url }));
        }
        return [{ frameId: 0, result: isPageState ? chromeResult(structuredClone(fake.pageResult)) : undefined }];
      }),
    },
    webRequest: {
      onBeforeRequest: makeEvent(),
      onErrorOccurred: makeEvent(),
    },
    webNavigation: {
      getAllFrames: rec("webNavigation.getAllFrames", async ({ tabId }) => {
        if (fake.frames_.has(tabId)) return structuredClone(fake.frames_.get(tabId));
        const t = fake.tabs_.find((x) => x.id === tabId);
        return t ? [{ frameId: 0, parentFrameId: -1, url: t.url ?? "", documentLifecycle: "active", frameType: "outermost_frame" }] : null;
      }),
      onErrorOccurred: makeEvent(),
      onCompleted: makeEvent(),
      onCommitted: makeEvent(),
      onBeforeNavigate: makeEvent(),
      onCreatedNavigationTarget: makeEvent(),
    },
  };
  fake.chrome = chrome;
  fake.setTabs = (tabs) => {
    fake.tabs_ = tabs;
  };
  fake.pauseRequest = (tabId, url) => {
    requestSeq += 1;
    const requestId = "rq" + requestSeq;
    fake.paused.set(requestId, { tabId, url });
    later(() =>
      chrome.debugger.onEvent.fire({ tabId }, "Fetch.requestPaused", {
        requestId,
        request: { url, method: "GET" },
        frameId: "F" + tabId,
        resourceType: "Document",
      }));
    return requestId;
  };
  // The off-the-record profile that lingers after its last incognito tab goes now.
  fake.dropOtr = () => {
    fake.otrLingering_ = null;
  };
  fake.callsTo = (path) => calls.filter(([p]) => p === path).map(([, a]) => a);
  // A tab of fake.tabs_ closes: it goes, with its targets, and tabs.onRemoved fires.
  fake.closeTab = (tabId) => {
    const t = fake.tabs_.find((x) => x.id === tabId) ?? (fake.created_.has(tabId) ? { id: tabId, windowId: fake.created_.get(tabId) } : null);
    if (!t) return;
    fake.tabs_ = fake.tabs_.filter((x) => x.id !== tabId);
    fake.created_.delete(tabId);
    fake.attached_.delete(tabId);
    fake.targets_ = fake.targets_.filter((x) => x.tabId !== tabId);
    if (t.incognito === true && !fake.tabs_.some((x) => x.incognito === true)) {
      fake.cookieStores_ = fake.cookieStores_.filter((x) => x.id === "0");
      // The off-the-record profile lives a moment longer (Chrome's ProfileDestroyer).
      const token = {};
      fake.otrLingering_ = token;
      const timer = setTimeout(() => {
        if (fake.otrLingering_ === token) fake.otrLingering_ = null;
      }, fake.otrLingerMs);
      if (timer && timer.unref) timer.unref();
    }
    chrome.tabs.onRemoved.fire(tabId, { windowId: t.windowId, isWindowClosing: false });
  };
  return fake;
}

// A DNR update as Chrome makes it: all or nothing, the removals first; an id
// that is still in use refuses the whole call.
function applyRules(rules, { removeRuleIds = [], addRules = [] } = {}) {
  const kept = rules.filter((r) => !removeRuleIds.includes(r.id));
  for (const r of addRules) {
    if (kept.some((k) => k.id === r.id)) throw new Error(`Rule with id ${r.id} does not have a unique ID.`);
    kept.push(structuredClone(r));
  }
  return kept;
}
