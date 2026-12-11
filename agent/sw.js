// The agent package's service worker. Every chrome event listener is
// registered synchronously while this file is evaluated (the Manifest V3 rule),
// before the first await.
import { ReceiverLink } from "./link.js";
import { mainOps } from "./allowlist.js";
import { Bridge } from "./bridge.js";
import { receiver } from "./receiver.js";
import { reloadIfStale } from "./self-reload.js";

// The version of this file's program; a test holds it equal to the manifest version.
const PROGRAM_VERSION = "0.3.27";

const link = new ReceiverLink(chrome, {
  main: mainOps(chrome),
  bridge: (req) => bridge.handle(req),
}, {
  // C10: the cleanup at each disconnect and each new daemon connection.
  onLinkChange: () => bridge.reset(),
});
const bridge = new Bridge(chrome, link);

// The blocked notices (C4): the guard, DNR's blocks, and a popup's retry,
// which decides the notice of its first request (guard.js, popups.js).
receiver(chrome).notify = (msg) => link.send(msg);
// Chrome starts a stopped worker only for an event that it has a listener
// for. A Chrome started with --no-startup-window has no tab, so no tabs.*
// event comes; without this listener the worker stays asleep at a profile's
// start, and no native port connects.
chrome.runtime.onStartup.addListener(() => {});
// C10: the cleanup at the worker's start (a worker that started again knows no bridge tabs).
void bridge.reset();
// C5 and C10 at the worker's start: every session rule goes and the map comes
// back from its copy; only then does the native port connect (its hello).
// A stale program reloads the extension first and never connects (self-reload.js).
void reloadIfStale(chrome, PROGRAM_VERSION).then((reloading) => {
  if (reloading) return;
  return receiver(chrome).startup().finally(() => link.start());
});
