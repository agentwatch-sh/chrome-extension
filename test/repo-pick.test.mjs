// The popup's repo pick (C9, POST /api/browser/send-repos): its dropdown, Send's state, and the drop of a late answer
// for another box, user or site. The page wiring needs a document; these parts run in Node.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ACCESS_OFF_TEXT, PICK_TEXT, PLACEHOLDER_TEXT, RepoPick, renderRepoPick, repoOptions, repoRowView, sendControl,
} from "../operator/popup.js";
import { REPOS_UNREAD_TEXT } from "../operator/send.js";

const BOX = "https://box.example.net";
const BOX2 = "https://other-box.example.net";
const PROG = "prog-0123456789abcdef";
const ROWS = [
  { key: "g1", label: "repo one", ticked: true, access: true },
  { key: "g2", label: "repo two", ticked: false, access: true },
  { key: "g3", label: "repo three", ticked: true, access: false },
  { key: PROG, label: "Program site-reader", ticked: false, access: true },
];
const list = (rows = ROWS) => ({ kind: "list", rows });
const tickedOnly = (...keys) => ROWS.map((r) => ({ ...r, ticked: keys.includes(r.key) }));

function deferred() {
  let resolve;
  const p = new Promise((r) => (resolve = r));
  return { p, resolve };
}

// A pick whose reads wait until the test answers them.
function harness(chosen = { box: BOX, user: "u", domain: "app.localhost" }) {
  const sel = { ...chosen };
  const reads = [];
  let renders = 0;
  const pick = new RepoPick({
    read: (box, user, domain) => {
      const d = deferred();
      reads.push({ box, user, domain, answer: d.resolve });
      return d.p;
    },
    chosen: () => ({ ...sel }),
    render: () => {
      renders += 1;
    },
  });
  const control = (ready = true) => sendControl(ready, pick.state, { ...sel });
  return { sel, reads, pick, control, renders: () => renders };
}

async function shown(rows = ROWS) {
  const h = harness();
  const loading = h.pick.load();
  h.reads[0].answer(list(rows));
  await loading;
  return h;
}

const texts = (pick) => pick.state.options.map((o) => o.text);

// Lets the awaits of a load run.
const settle = () => new Promise((r) => setImmediate(r));

test("the texts of the repo pick", () => {
  assert.equal(PICK_TEXT, "Pick a repo or program.");
  assert.equal(PLACEHOLDER_TEXT, "Pick a repo or program");
  assert.equal(ACCESS_OFF_TEXT, " (access off)");
  assert.equal(REPOS_UNREAD_TEXT, "The repos could not be read now.");
});

test("a row with its access off says so and is never ticked at first", () => {
  assert.deepEqual(repoRowView(ROWS[0]), { key: "g1", text: "repo one", ticked: true });
  assert.deepEqual(repoRowView(ROWS[1]), { key: "g2", text: "repo two", ticked: false });
  assert.deepEqual(repoRowView(ROWS[2]), { key: "g3", text: "repo three (access off)", ticked: false });
  assert.deepEqual(repoRowView({ ...ROWS[2], ticked: false }), { key: "g3", text: "repo three (access off)", ticked: false });
});

test("2 or more ticked rows: the first option is All N with their labels, selected, and sends their keys", async () => {
  const h = await shown(tickedOnly("g1", PROG, "g2"));
  assert.deepEqual(texts(h.pick), [
    "All 3: repo one, repo two, Program site-reader", "repo one", "repo two", "repo three (access off)",
    "Program site-reader",
  ]);
  assert.equal(h.pick.state.choice, 0);
  assert.deepEqual(h.pick.profiles(), ["g1", "g2", PROG]);
  assert.deepEqual(h.control(), { disabled: false, note: "" });
  // A row with its access off is no part of All, also when it comes ticked.
  const off = await shown(ROWS.map((r) => ({ ...r, ticked: r.key !== "g2" })));
  assert.equal(texts(off.pick)[0], "All 2: repo one, Program site-reader");
  assert.deepEqual(off.pick.profiles(), ["g1", PROG]);
});

test("1 ticked row: no All option, and that row is selected", async () => {
  const h = await shown(tickedOnly("g2"));
  assert.deepEqual(texts(h.pick), ["repo one", "repo two", "repo three (access off)", "Program site-reader"]);
  assert.equal(h.pick.state.choice, 1);
  assert.deepEqual(h.pick.profiles(), ["g2"]);
  assert.deepEqual(h.control(), { disabled: false, note: "" });
  // g3 comes ticked with its access off: g1 is the one ticked row.
  const d = await shown();
  assert.equal(texts(d.pick)[0], "repo one");
  assert.equal(d.pick.state.choice, 0);
  assert.deepEqual(d.pick.profiles(), ["g1"]);
});

test("no ticked row: the placeholder is selected, is no choice, and Send is off with the note", async () => {
  const h = await shown(tickedOnly());
  assert.deepEqual(texts(h.pick), [
    "Pick a repo or program", "repo one", "repo two", "repo three (access off)", "Program site-reader",
  ]);
  assert.equal(h.pick.state.choice, 0);
  assert.equal(h.pick.state.options[0].keys, null);
  assert.deepEqual(h.control(), { disabled: true, note: "Pick a repo or program." });
  // An empty pick, never "no list": the worker refuses it instead of sending to the default receivers.
  assert.deepEqual(h.pick.profiles(), []);
  h.pick.choose(4);
  assert.deepEqual(h.control(), { disabled: false, note: "" });
  h.pick.choose(0);
  assert.deepEqual(h.control(), { disabled: true, note: "Pick a repo or program." });
});

test("Send is off while the read runs; a program, a repo or All can be chosen", async () => {
  const h = harness();
  const loading = h.pick.load();
  assert.equal(h.reads.length, 1);
  const { box, user, domain } = h.reads[0];
  assert.deepEqual({ box, user, domain }, { box: BOX, user: "u", domain: "app.localhost" });
  assert.equal(h.pick.state.kind, "reading");
  assert.deepEqual(h.control(), { disabled: true, note: "" });
  h.reads[0].answer(list(tickedOnly("g1", "g2")));
  await loading;
  assert.equal(h.pick.state.kind, "list");
  const before = h.renders();
  h.pick.choose(4);
  assert.equal(h.renders(), before + 1);
  assert.deepEqual(h.pick.profiles(), [PROG]);
  assert.deepEqual(h.control(), { disabled: false, note: "" });
  h.pick.choose(2);
  assert.deepEqual(h.pick.profiles(), ["g2"]);
  h.pick.choose(0);
  assert.deepEqual(h.pick.profiles(), ["g1", "g2"]);
  // A row with its access off can be chosen, and a send then goes there.
  h.pick.choose(3);
  assert.equal(texts(h.pick)[3], "repo three (access off)");
  assert.deepEqual(h.pick.profiles(), ["g3"]);
  assert.deepEqual(h.control(), { disabled: false, note: "" });
  // An index that is no option changes nothing.
  for (const bad of [-1, 5, 1.5, Number.NaN, "1"]) h.pick.choose(bad);
  assert.deepEqual(h.pick.profiles(), ["g3"]);
  // The popup's other checks still count.
  assert.equal(h.control(false).disabled, true);
  // profiles() hands out a copy.
  h.pick.profiles().push("x");
  assert.deepEqual(h.pick.profiles(), ["g3"]);
});

test("repoOptions keeps the rows' order and maps each option to its keys", () => {
  const { options, first } = repoOptions(tickedOnly(PROG, "g1"));
  assert.equal(first, 0);
  assert.deepEqual(options, [
    { text: "All 2: repo one, Program site-reader", keys: ["g1", PROG] },
    { text: "repo one", keys: ["g1"] },
    { text: "repo two", keys: ["g2"] },
    { text: "repo three (access off)", keys: ["g3"] },
    { text: "Program site-reader", keys: [PROG] },
  ]);
});

test("a new read resets the choice to the new rows' first selection", async () => {
  const h = harness();
  const first = h.pick.load();
  h.reads[0].answer(list(tickedOnly("g1", "g2")));
  await first;
  h.pick.choose(4);
  assert.deepEqual(h.pick.profiles(), [PROG]);
  h.sel.box = BOX2;
  const second = h.pick.load();
  assert.equal(h.pick.profiles(), null);
  h.reads[1].answer(list(tickedOnly("g2")));
  await second;
  assert.equal(h.pick.state.choice, 1);
  assert.deepEqual(h.pick.profiles(), ["g2"]);
  // Back to the first box: its list starts again at All.
  h.pick.choose(3);
  assert.deepEqual(h.pick.profiles(), [PROG]);
  h.sel.box = BOX;
  const third = h.pick.load();
  h.reads[2].answer(list(tickedOnly("g1", "g2")));
  await third;
  assert.equal(h.pick.state.choice, 0);
  assert.deepEqual(h.pick.profiles(), ["g1", "g2"]);
});

test("without a list Send is as before: one profile, no rows, an older box, a line or a login", async () => {
  for (const [answer, note, link] of [
    [{ kind: "none" }, "", undefined],
    [{ kind: "unread", text: REPOS_UNREAD_TEXT }, REPOS_UNREAD_TEXT, undefined],
    [{ kind: "login", text: "Log in to box.example.net first.", link: BOX + "/login?next=/browser" },
      "Log in to box.example.net first.", BOX + "/login?next=/browser"],
  ]) {
    const h = harness();
    const loading = h.pick.load();
    h.reads[0].answer(answer);
    await loading;
    const want = { disabled: false, note };
    if (link) want.link = link;
    assert.deepEqual(h.control(), want, answer.kind);
    assert.equal(h.control(false).disabled, true, answer.kind);
    assert.equal(h.pick.profiles(), null, answer.kind);
  }
});

test("a read that fails is the line, and Send is as before", async () => {
  const pick = new RepoPick({
    read: async () => { throw new Error("x"); },
    chosen: () => ({ box: BOX, user: "u", domain: "app.localhost" }),
    render: () => {},
  });
  await pick.load();
  assert.deepEqual(sendControl(true, pick.state, { box: BOX, user: "u", domain: "app.localhost" }),
    { disabled: false, note: REPOS_UNREAD_TEXT });
});

test("no read without a box, a user or a site", async () => {
  for (const missing of ["box", "user", "domain"]) {
    const h = harness();
    h.sel[missing] = "";
    await h.pick.load();
    assert.equal(h.reads.length, 0, missing);
    assert.equal(h.pick.state.kind, "none", missing);
    assert.equal(h.pick.profiles(), null, missing);
  }
});

test("an answer for another box, user or site does not fill the list", async () => {
  for (const [field, value] of [["box", BOX2], ["user", "v"], ["domain", "www.app.localhost"]]) {
    const h = harness();
    const first = h.pick.load();
    h.sel[field] = value;
    const second = h.pick.load();
    assert.equal(h.reads[1][field], value);
    // The late answer for the earlier choice.
    h.reads[0].answer(list());
    await first;
    assert.equal(h.pick.state.kind, "reading", field);
    assert.equal(h.pick.state[field], value, field);
    assert.equal(h.control().disabled, true, field);
    assert.equal(h.pick.profiles(), null, field);
    h.reads[1].answer(list([ROWS[1]]));
    await second;
    assert.equal(h.pick.state.kind, "list", field);
    assert.deepEqual(h.pick.state.rows, [ROWS[1]], field);
  }
});

test("an answer that comes after the choice changed, before its next read, is dropped", async () => {
  const h = harness();
  const loading = h.pick.load();
  h.sel.user = "v";
  h.reads[0].answer(list());
  await loading;
  assert.notEqual(h.pick.state.kind, "list");
  assert.equal(h.control().disabled, true);
  assert.equal(h.pick.profiles(), null);
});

test("only the last read for the same choice counts", async () => {
  const h = harness();
  const first = h.pick.load();
  h.sel.user = "v";
  h.pick.load();
  h.sel.user = "u";
  const third = h.pick.load();
  h.reads[0].answer(list([ROWS[1]]));
  await first;
  assert.equal(h.pick.state.kind, "reading");
  h.reads[2].answer(list());
  await third;
  assert.deepEqual(h.pick.state.rows, ROWS);
  // The second read's answer, for user v, is late.
  h.reads[1].answer(list([ROWS[2]]));
  await settle();
  assert.deepEqual(h.pick.state.rows, ROWS);
});

test("a list shown for an earlier choice is not the pick of the send", async () => {
  const h = harness();
  const loading = h.pick.load();
  h.reads[0].answer(list());
  await loading;
  assert.deepEqual(h.pick.profiles(), ["g1"]);
  h.sel.domain = "www.app.localhost";
  assert.equal(h.pick.profiles(), null);
  assert.equal(h.control().disabled, true);
});

// A minimal document: no innerHTML, so an option's text can only be set as text.
function fakeDocument() {
  const make = (tag) => {
    const el = {
      tag, children: [], listeners: {}, textContent: "", value: "", disabled: false, selected: false, onchange: null,
      append(...c) { this.children.push(...c); },
      replaceChildren(...c) { this.children = c; },
      addEventListener(type, fn) { this.listeners[type] = fn; },
    };
    for (const p of ["innerHTML", "outerHTML"]) {
      Object.defineProperty(el, p, { get() { throw new Error(p); }, set() { throw new Error(p); } });
    }
    el.insertAdjacentHTML = () => { throw new Error("insertAdjacentHTML"); };
    return el;
  };
  return { createElement: make };
}

test("the dropdown shows each label as text, and its value maps back to the keys, never to a key", async () => {
  const markup = '<img src=x onerror="alert(1)"><b>repo</b> & co';
  // Keys that look like option values: a value is an index, so "0" must not pick the row whose key is "0".
  const rows = [
    { key: "1", label: markup, ticked: true, access: true },
    { key: "0", label: "<i>off</i>", ticked: false, access: false },
    { key: PROG, label: "<b>Program</b> site-reader", ticked: true, access: true },
  ];
  const h = await shown(rows);
  const doc = fakeDocument();
  const select = doc.createElement("select");
  renderRepoPick(doc, select, h.pick);
  assert.deepEqual(select.children.map((o) => [o.tag, o.value, o.textContent, o.selected, o.disabled]), [
    ["option", "0", `All 2: ${markup}, <b>Program</b> site-reader`, true, false],
    ["option", "1", markup, false, false],
    ["option", "2", "<i>off</i> (access off)", false, false],
    ["option", "3", "<b>Program</b> site-reader", false, false],
  ]);
  assert.equal(select.value, "0");
  assert.deepEqual(h.pick.profiles(), ["1", PROG]);
  select.value = "3";
  select.onchange();
  assert.deepEqual(h.pick.profiles(), [PROG]);
  select.value = "2";
  select.onchange();
  assert.deepEqual(h.pick.profiles(), ["0"]);
  select.value = "1";
  select.onchange();
  assert.deepEqual(h.pick.profiles(), ["1"]);
  // Without a list the dropdown is empty.
  h.sel.box = "";
  await h.pick.load();
  renderRepoPick(doc, select, h.pick);
  assert.equal(select.children.length, 0);
});

test("the placeholder option is shown selected and disabled", async () => {
  const h = await shown(tickedOnly());
  const doc = fakeDocument();
  const select = doc.createElement("select");
  renderRepoPick(doc, select, h.pick);
  const [first] = select.children;
  assert.deepEqual([first.value, first.textContent, first.selected, first.disabled],
    ["0", "Pick a repo or program", true, true]);
  assert.equal(select.value, "0");
  assert.equal(select.children.filter((o) => o.disabled).length, 1);
});

test("the popup page has the Repo or program dropdown under User, and sets no option through markup", () => {
  const html = readFileSync(new URL("../operator/popup.html", import.meta.url), "utf8");
  const user = html.indexOf('id="user"');
  const group = html.indexOf('id="repos"');
  assert.ok(user >= 0 && group > user, "the dropdown comes after User");
  assert.ok(group < html.indexOf('id="send"'), "the dropdown comes before Send");
  assert.match(html, /<label id="repos" hidden>Repo or program <select id="repo-pick"><\/select><\/label>/);
  assert.match(html, /id="repos-note"/);
  assert.doesNotMatch(html, /checkbox|<fieldset|id="repo-rows"/);
  const src = readFileSync(new URL("../operator/popup.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});
