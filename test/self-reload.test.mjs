// reloadIfStale (agent/self-reload.js): a worker whose program is older than its manifest reloads
// the extension once per manifest version.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { makeFakeChrome } from "./fake-chrome.mjs";
import { reloadIfStale } from "../agent/self-reload.js";

const withWarnings = async (fn) => {
  const warnings = [];
  const orig = console.warn;
  console.warn = (...a) => warnings.push(a.join(" "));
  try {
    return [await fn(), warnings];
  } finally {
    console.warn = orig;
  }
};

test("a program that equals the manifest version: false, no storage read, no reload", async () => {
  const f = makeFakeChrome();
  f.manifest.version = "0.3.27";
  assert.equal(await reloadIfStale(f.chrome, "0.3.27"), false);
  assert.equal(f.callsTo("storage.local.get").length, 0);
  assert.equal(f.callsTo("runtime.reload").length, 0);
});

test("an older program with no mark: the mark gets the manifest version, the extension reloads once, true", async () => {
  const f = makeFakeChrome();
  f.manifest.version = "0.3.27";
  assert.equal(await reloadIfStale(f.chrome, "0.3.26"), true);
  assert.deepEqual(f.storage_.local, { self_reload: "0.3.27" });
  assert.equal(f.callsTo("runtime.reload").length, 1);
  const order = f.calls.map(([p]) => p);
  assert.ok(order.indexOf("storage.local.set") < order.indexOf("runtime.reload"), "the mark is written before the reload");
});

test("an older program whose mark already holds the manifest version: false, no reload, one warning with both versions", async () => {
  const f = makeFakeChrome();
  f.manifest.version = "0.3.27";
  f.storage_.local.self_reload = "0.3.27";
  const [r, warnings] = await withWarnings(() => reloadIfStale(f.chrome, "0.3.26"));
  assert.equal(r, false);
  assert.equal(f.callsTo("runtime.reload").length, 0);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes("0.3.26") && warnings[0].includes("0.3.27"));
});

test("a mark of an older manifest version does not stop the reload", async () => {
  const f = makeFakeChrome();
  f.manifest.version = "0.3.27";
  f.storage_.local.self_reload = "0.3.26";
  assert.equal(await reloadIfStale(f.chrome, "0.3.25"), true);
  assert.equal(f.storage_.local.self_reload, "0.3.27");
});

test("a storage read that rejects: false, no reload, no throw", async () => {
  const f = makeFakeChrome();
  f.manifest.version = "0.3.27";
  f.chrome.storage.local.get = async () => { throw new Error("storage gone"); };
  assert.equal(await reloadIfStale(f.chrome, "0.3.26"), false);
  assert.equal(f.callsTo("runtime.reload").length, 0);
});

test("a storage write that rejects: false, no reload, no throw", async () => {
  const f = makeFakeChrome();
  f.manifest.version = "0.3.27";
  f.chrome.storage.local.set = async () => { throw new Error("quota"); };
  assert.equal(await reloadIfStale(f.chrome, "0.3.26"), false);
  assert.equal(f.callsTo("runtime.reload").length, 0);
});

test("PROGRAM_VERSION in agent/sw.js equals the version of agent/manifest.json", () => {
  const sw = readFileSync(new URL("../agent/sw.js", import.meta.url), "utf8");
  const m = /^const PROGRAM_VERSION = "([^"]+)";$/m.exec(sw);
  assert.ok(m, "sw.js holds the literal");
  const manifest = JSON.parse(readFileSync(new URL("../agent/manifest.json", import.meta.url), "utf8"));
  assert.equal(m[1], manifest.version);
});
