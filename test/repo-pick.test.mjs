// The popup's repo pick (C9, POST /api/browser/send-repos): its rows, Send's state, and the drop of a late answer for
// another box, user or site. The page wiring needs a document; these parts run in Node.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ACCESS_OFF_TEXT, PICK_TEXT, RepoPick, renderRepoRows, repoRowView, sendControl } from "../operator/popup.js";
import { REPOS_UNREAD_TEXT } from "../operator/send.js";

const BOX = "https://box.example.net";
const BOX2 = "https://other-box.example.net";
const ROWS = [
  { key: "g1", label: "repo one", ticked: true, access: true },
  { key: "g2", label: "repo two", ticked: false, access: true },
  { key: "g3", label: "repo three", ticked: true, access: false },
];
const list = (rows = ROWS) => ({ kind: "list", rows });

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

// Lets the awaits of a load run.
const settle = () => new Promise((r) => setImmediate(r));

test("the texts of the repo pick", () => {
  assert.equal(PICK_TEXT, "Pick at least one repo.");
  assert.equal(ACCESS_OFF_TEXT, " (access off)");
  assert.equal(REPOS_UNREAD_TEXT, "The repos could not be read now.");
});

test("a row with its access off starts unticked and says so; a ticked row starts ticked", () => {
  assert.deepEqual(repoRowView(ROWS[0]), { key: "g1", text: "repo one", checked: true });
  assert.deepEqual(repoRowView(ROWS[1]), { key: "g2", text: "repo two", checked: false });
  assert.deepEqual(repoRowView(ROWS[2]), { key: "g3", text: "repo three (access off)", checked: false });
  assert.deepEqual(repoRowView({ ...ROWS[2], ticked: false }), { key: "g3", text: "repo three (access off)", checked: false });
});

test("Send is off while the read runs, on with a tick, off with no tick and asks for one", async () => {
  const h = harness();
  const loading = h.pick.load();
  assert.equal(h.reads.length, 1);
  const { box, user, domain } = h.reads[0];
  assert.deepEqual({ box, user, domain }, { box: BOX, user: "u", domain: "app.localhost" });
  assert.equal(h.pick.state.kind, "reading");
  assert.deepEqual(h.control(), { disabled: true, note: "" });
  h.reads[0].answer(list());
  await loading;
  assert.equal(h.pick.state.kind, "list");
  assert.deepEqual(h.control(), { disabled: false, note: "" });
  // The default ticks: g1 only (g3's access is off).
  assert.deepEqual(h.pick.profiles(), ["g1"]);
  h.pick.tick("g1", false);
  assert.deepEqual(h.control(), { disabled: true, note: "Pick at least one repo." });
  // No tick is an empty pick, never "no list": the worker refuses it instead of sending to the default receivers.
  assert.deepEqual(h.pick.profiles(), []);
  // A row with its access off can be ticked, and a send then goes there.
  h.pick.tick("g3", true);
  assert.deepEqual(h.control(), { disabled: false, note: "" });
  assert.deepEqual(h.pick.profiles(), ["g3"]);
  h.pick.tick("g1", true);
  assert.deepEqual(h.pick.profiles(), ["g1", "g3"]);
  // A key that is no row changes nothing.
  h.pick.tick("nope", true);
  assert.deepEqual(h.pick.profiles(), ["g1", "g3"]);
  // The popup's other checks still count.
  assert.equal(h.control(false).disabled, true);
});

test("a list with no default tick starts with Send off", async () => {
  const h = harness();
  const loading = h.pick.load();
  h.reads[0].answer(list(ROWS.map((r) => ({ ...r, ticked: false }))));
  await loading;
  assert.deepEqual(h.control(), { disabled: true, note: "Pick at least one repo." });
  assert.deepEqual(h.pick.profiles(), []);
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

// A minimal document: no innerHTML, so a row's text can only be set as text.
function fakeDocument() {
  const make = (tag) => {
    const el = {
      tag, children: [], listeners: {}, textContent: "", type: "", checked: false,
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

test("the rows show each label as text, with a checkbox that ticks the pick", async () => {
  const h = harness();
  const markup = '<img src=x onerror="alert(1)"><b>repo</b> & co';
  const rows = [{ ...ROWS[0], label: markup }, { ...ROWS[2], label: "<i>off</i>" }];
  const loading = h.pick.load();
  h.reads[0].answer(list(rows));
  await loading;
  const doc = fakeDocument();
  const ul = doc.createElement("ul");
  renderRepoRows(doc, ul, h.pick);
  assert.equal(ul.children.length, 2);
  const parts = ul.children.map((li) => {
    assert.equal(li.tag, "li");
    const [label] = li.children;
    assert.equal(label.tag, "label");
    const [input, span] = label.children;
    assert.equal(input.tag, "input");
    assert.equal(input.type, "checkbox");
    return { input, span };
  });
  assert.equal(parts[0].span.textContent, markup);
  assert.equal(parts[0].input.checked, true);
  assert.equal(parts[1].span.textContent, "<i>off</i> (access off)");
  assert.equal(parts[1].input.checked, false);
  parts[1].input.checked = true;
  parts[1].input.listeners.change();
  assert.deepEqual(h.pick.profiles(), ["g1", "g3"]);
  parts[0].input.checked = false;
  parts[0].input.listeners.change();
  assert.deepEqual(h.pick.profiles(), ["g3"]);
  // Without a list the rows are empty.
  h.sel.box = "";
  await h.pick.load();
  renderRepoRows(doc, ul, h.pick);
  assert.equal(ul.children.length, 0);
});

test("the popup page has the Repos group under User, and sets no row through markup", () => {
  const html = readFileSync(new URL("../operator/popup.html", import.meta.url), "utf8");
  const user = html.indexOf('id="user"');
  const group = html.indexOf('id="repos"');
  assert.ok(user >= 0 && group > user, "the Repos group comes after User");
  assert.ok(group < html.indexOf('id="send"'), "the Repos group comes before Send");
  assert.match(html, /<legend>Repos<\/legend>/);
  assert.match(html, /id="repo-rows"/);
  assert.match(html, /id="repos-note"/);
  const src = readFileSync(new URL("../operator/popup.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});
