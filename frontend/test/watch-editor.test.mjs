import test from "node:test";
import assert from "node:assert/strict";
import { createWatchEditor } from "../watch-editor.js";

const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve)); };
const HTTP = Symbol("http");
const httpError = (status, body) => ({ [HTTP]: { ok: false, status, json: async () => body } });
const LEGACY = "lunhui.watch.v1";
const OWNERS = { symbols: ["sz002050", "sh600000"], isDefault: false };
// A GET answers `list`; a PUT echoes what a good server keeps, unless `put` says otherwise.
const server = ({ list = OWNERS, put } = {}) => (url, o = {}) => {
  if (url !== "/api/watchlist") throw new Error(`unexpected ${url}`);
  if (o.method === "PUT") return put ?? { symbols: JSON.parse(o.body).symbols, isDefault: false };
  return list;
};
const memory = (entries = []) => {
  const map = new Map(entries);
  return { map, storage: { getItem: (k) => map.get(k) ?? null, removeItem: (k) => map.delete(k) } };
};

const saved = new WeakSet();
function fixture(t, handler, options = {}) {
  const listeners = new Map(), calls = [], toasts = [], modals = [], fields = {};
  let closed = 0, changed = 0;
  const on = (type) => listeners.get(type) ?? [];
  const globals = {
    document: {
      addEventListener: (type, fn) => listeners.set(type, [...on(type), fn]),
      querySelector: (selector) => fields[selector] ?? null,
      querySelectorAll: (selector) => fields[selector] ?? [],
    },
    fetch: async (url, o) => {
      calls.push({ url, o });
      const value = await handler(url, o);
      return value?.[HTTP] ?? { ok: true, status: 200, json: async () => structuredClone(value) };
    },
  };
  // Some tests build several editors; the real globals are saved once per test
  // (after-hooks run first in, first out).
  if (!saved.has(t)) {
    saved.add(t);
    for (const name of Object.keys(globals)) {
      const original = Object.getOwnPropertyDescriptor(globalThis, name);
      t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
    }
  }
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  const editor = createWatchEditor({
    openModal: (...args) => modals.push(args), closeModal: () => closed++, toast: (text) => toasts.push(text),
    getToken: () => "tok", storage: memory().storage, onChanged: () => changed++, ...options,
  });
  const error = { textContent: "", hidden: true };
  fields["#watch-error"] = error;
  return {
    editor, calls, toasts, modals, fields, error,
    get closed() { return closed; },
    get changed() { return changed; },
    puts: () => calls.filter((c) => c.o?.method === "PUT"),
    save() {
      const el = { dataset: { watchEditor: "save" } };
      for (const fn of on("click")) fn({ target: { closest: (selector) => (selector === "[data-watch-editor]" ? el : null) } });
    },
    enter(id) {
      let prevented = false;
      for (const fn of on("keydown")) fn({ key: "Enter", target: { id }, preventDefault: () => { prevented = true; } });
      return prevented;
    },
    form(keep, add) {
      fields["[data-watch-editor-keep]"] = keep.map(([value, checked]) => ({ value, checked }));
      fields["#watch-add"] = { value: add };
    },
  };
}

test("the list is read once, a read already out is shared, and reads carry no method or token", async (t) => {
  const { map, storage } = memory([[LEGACY, JSON.stringify(["sz002242"])]]);
  const f = fixture(t, server(), { storage });
  assert.deepEqual(f.editor.symbols(), []);
  await Promise.all([f.editor.load(), f.editor.load()]);
  await f.editor.load();
  assert.deepEqual(f.editor.symbols(), ["sz002050", "sh600000"]);
  assert.equal(f.calls.length, 1);
  assert.ok(!f.calls[0].o.method && !f.calls[0].o.headers);
  // The server's list is the owner's own: the browser's old list is left alone.
  assert.equal(map.has(LEGACY), true);
  assert.equal(f.changed, 0);
});

test("a failed read is tried again the next time", async (t) => {
  let fail = true;
  const f = fixture(t, (url, o) => (fail ? httpError(503, { error: { message: "服务暂不可用" } }) : server()(url, o)));
  await f.editor.load();
  assert.deepEqual(f.editor.symbols(), []);
  fail = false;
  await f.editor.load();
  assert.deepEqual(f.editor.symbols(), ["sz002050", "sh600000"]);
});

test("an old browser list moves up once while the server has its defaults, then the page is told", async (t) => {
  const { map, storage } = memory([[LEGACY, JSON.stringify(["sz002242", "sh600261", "sz002242"])]]);
  const f = fixture(t, server({ list: { symbols: ["sz002685"], isDefault: true } }), { storage });
  await f.editor.load();
  const [put] = f.puts();
  assert.equal(put.o.headers["X-Workbench-Token"], "tok");
  assert.equal(put.o.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(put.o.body), { symbols: ["sz002242", "sh600261"] });
  assert.equal(map.has(LEGACY), false);
  assert.deepEqual(f.editor.symbols(), ["sz002242", "sh600261"]);
  assert.equal(f.changed, 1);
  await f.editor.load();
  assert.equal(f.puts().length, 1);
});

test("a browser list that is not main-board codes, or a move the server refuses, stays where it is", async (t) => {
  for (const legacy of [["sz300750"], "sz002242", { symbols: ["sz002242"] }, "not json"]) {
    const { map, storage } = memory([[LEGACY, legacy === "not json" ? "{" : JSON.stringify(legacy)]]);
    const f = fixture(t, server({ list: { symbols: ["sz002685"], isDefault: true } }), { storage });
    await f.editor.load();
    assert.equal(f.puts().length, 0, JSON.stringify(legacy));
    assert.equal(map.has(LEGACY), true);
    assert.deepEqual(f.editor.symbols(), ["sz002685"]);
  }
  const { map, storage } = memory([[LEGACY, JSON.stringify(["sz002242"])]]);
  const f = fixture(t, server({ list: { symbols: ["sz002685"], isDefault: true }, put: httpError(503, {}) }), { storage });
  await f.editor.load();
  assert.equal(map.has(LEGACY), true);
  assert.deepEqual(f.editor.symbols(), ["sz002685"]);
  assert.equal(f.changed, 0);
});

test("before the list is read the dialog does not open", async (t) => {
  const f = fixture(t, server());
  f.editor.open();
  assert.deepEqual(f.toasts, ["自选还没读出来，稍后再试。"]);
  assert.equal(f.modals.length, 0);
  await settle();
  f.editor.open();
  assert.equal(f.modals.length, 1);
});

test("the dialog: names the page gives, escaped; main board only, at most 16; saved with the token", async (t) => {
  const names = { sz002050: "三花智控", sh600000: '<img src=x onerror=1>"' };
  const f = fixture(t, server(), { nameOf: (symbol) => names[symbol] ?? "" });
  await f.editor.load();
  f.editor.open();
  const [title, body, footer] = f.modals.at(-1);
  assert.equal(title, "编辑自选");
  assert.match(body, /value="sz002050" checked>\s*三花智控 002050[\s\S]*value="sh600000" checked>\s*&lt;img src=x onerror=1&gt;&quot; 600000/);
  assert.doesNotMatch(body, /<img/);
  assert.match(body, /<label for="watch-add">[\s\S]*id="watch-add"/);
  assert.match(footer, /data-watch-editor="save"/);
  f.form([["sz002050", true], ["sh600000", false]], "600519 300750");
  f.save(); await settle();
  assert.match(f.error.textContent, /300750 不是沪深主板代码/);
  assert.equal(f.error.hidden, false);
  f.form([["sz002050", true]], Array.from({ length: 16 }, (_, i) => `6011${String(i).padStart(2, "0")}`).join(" "));
  f.save(); await settle();
  assert.match(f.error.textContent, /自选最多 16 只/);
  assert.equal(f.puts().length, 0);
  f.form([["sz002050", true], ["sh600000", false]], "600519，sz000002 000002");
  assert.equal(f.enter("watch-add"), true);
  await settle();
  const [put] = f.puts();
  assert.equal(put.url, "/api/watchlist");
  assert.equal(put.o.headers["X-Workbench-Token"], "tok");
  assert.deepEqual(JSON.parse(put.o.body), { symbols: ["sz002050", "sh600519", "sz000002"] });
  assert.equal(f.closed, 1);
  assert.deepEqual(f.toasts, ["自选已保存。"]);
  assert.deepEqual(f.editor.symbols(), ["sz002050", "sh600519", "sz000002"]);
  assert.equal(f.changed, 1);
});

test("a refused save shows the server's reason in the dialog and keeps it open", async (t) => {
  const f = fixture(t, server({ put: httpError(400, { error: { code: "INVALID_REQUEST", message: "自选最多 16 只。" } }) }));
  await f.editor.load();
  f.editor.open();
  f.form([], "");
  f.save(); await settle();
  assert.equal(f.error.textContent, "自选最多 16 只。");
  assert.equal(f.closed, 0);
  assert.equal(f.changed, 0);
  assert.deepEqual(f.editor.symbols(), ["sz002050", "sh600000"]);
  // A refusal without a reason gets the plain line.
  const g = fixture(t, server({ put: httpError(500, null) }));
  await g.editor.load();
  g.form([], "");
  g.save(); await settle();
  assert.equal(g.error.textContent, "没保存上，稍后再试。");
});
