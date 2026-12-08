// agent/sw.js itself, evaluated on the fake chrome as Chrome evaluates it: the listeners that it
// registers while the file is evaluated (the Manifest V3 rule). A module that imports it reads the
// listeners in the same evaluation, before any promise of the worker's start runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeFakeChrome } from "./fake-chrome.mjs";

const SW = new URL("../agent/sw.js", import.meta.url).href;

test("agent/sw.js registers a runtime.onStartup listener while it is evaluated, so a Chrome with no window (--no-startup-window) starts the worker at a profile's start", async () => {
  const f = makeFakeChrome();
  globalThis.chrome = f.chrome;
  globalThis.fakeCalls = f.calls;
  const probe = `import ${JSON.stringify(SW)};
const c = globalThis.chrome;
export const atEvaluation = {
  onStartup: c.runtime.onStartup.listeners.length,
  onCreated: c.tabs.onCreated.listeners.length,
  connects: globalThis.fakeCalls.filter(([p]) => p === "runtime.connectNative").length,
};`;
  try {
    const { atEvaluation } = await import("data:text/javascript," + encodeURIComponent(probe));
    assert.equal(atEvaluation.onStartup, 1, "one runtime.onStartup listener, registered at the evaluation");
    assert.ok(atEvaluation.onCreated >= 1, "next to the tabs.* listeners of the evaluation");
    assert.equal(atEvaluation.connects, 0, "the native port connects only after the worker's start");
    // The listener does nothing itself: the worker's start does the work (the cleanup, the restore, the hello).
    const [listener] = f.chrome.runtime.onStartup.listeners;
    const mark = f.calls.length;
    assert.equal(listener(), undefined);
    assert.equal(f.calls.length, mark, "no chrome call");
    for (let i = 0; i < 50 && f.callsTo("runtime.connectNative").length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(f.callsTo("runtime.connectNative").length, 1, "the worker's start connects the native port");
  } finally {
    delete globalThis.fakeCalls;
  }
});
