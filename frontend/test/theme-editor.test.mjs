import test from "node:test";
import assert from "node:assert/strict";
import { createThemeEditor } from "../theme-editor.js";

const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve)); };
const HTTP = Symbol("http");
// An answer with this status; no body means an empty answer, as a 204 is.
const answer = (status, body) => ({ [HTTP]: { ok: status >= 200 && status < 300, status, json: async () => {
  if (body === undefined) throw new SyntaxError("Unexpected end of JSON input");
  return body;
} } });
const refusal = (message) => answer(400, { error: { code: "INVALID_REQUEST", message } });
const offline = () => { throw new TypeError("Failed to fetch"); };
// A PUT echoes what a good server keeps; a DELETE answers 204.
const server = (url, o) => {
  if (o.method === "PUT") return { theme: { id: url.slice("/api/themes/".length), ...JSON.parse(o.body) } };
  if (o.method === "DELETE") return answer(204);
  throw new Error(`unexpected ${o.method ?? "GET"} ${url}`);
};

// A theme as GET /api/themes gives it.
const ROBOTICS = {
  id: "robotics", name: "机器人", description: "人形机器人链",
  index: { symbol: "BK1090", name: "机器人概念", source: "eastmoney" },
  cores: [{ symbol: "sh603278", name: "大业股份", role: "龙头" }],
  followers: [{ symbol: "sz002896", name: "中大力德", role: "同题材观察" }, { symbol: "sz002050", name: "三花智控", role: "同题材观察" }],
  universeNote: "",
};
const IDS = ["theme-name", "theme-index", "theme-cores", "theme-followers"];
const DELETE_BUTTON = '[data-theme-editor="delete"]';
const SAVE_BUTTON = '[data-theme-editor="save"]';
const unescape = (text) => text.replace(/&(lt|gt|quot|#39|amp);/g, (_, name) => ({ lt: "<", gt: ">", quot: '"', "#39": "'", amp: "&" })[name]);

function fixture(t, handler = server, options = {}) {
  const listeners = new Map(), calls = [], toasts = [], modals = [], fields = {};
  let closed = 0, saved = 0;
  const on = (type) => listeners.get(type) ?? [];
  // The dialog as a browser would build it from the markup handed to openModal:
  // each input holds the value written into it, the error line starts hidden.
  function build(body, footer) {
    for (const key of Object.keys(fields)) delete fields[key];
    for (const id of IDS) {
      const found = new RegExp(`<input id="${id}"[^>]*? value="([^"]*)"`).exec(body) ?? new RegExp(`<textarea id="${id}"[^>]*>([^<]*)</textarea>`).exec(body);
      if (found) fields[`#${id}`] = { id, value: unescape(found[1]) };
    }
    if (/<p id="theme-error"[^>]* hidden>/.test(body)) fields["#theme-error"] = { textContent: "", hidden: true };
    const saving = /<p id="theme-saving"[^>]* hidden>([^<]*)<\/p>/.exec(body);
    if (saving) fields["#theme-saving"] = { textContent: saving[1], hidden: true };
    const remove = /<button [^>]*data-theme-editor="delete"[^>]*>([^<]*)<\/button>/.exec(footer);
    if (remove) fields[DELETE_BUTTON] = { dataset: { themeEditor: "delete" }, textContent: remove[1] };
    const save = /<button [^>]*data-theme-editor="save"[^>]*>([^<]*)<\/button>/.exec(footer);
    if (save) fields[SAVE_BUTTON] = { dataset: { themeEditor: "save" }, textContent: save[1], disabled: false };
  }
  const globals = {
    document: {
      addEventListener: (type, fn) => listeners.set(type, [...on(type), fn]),
      querySelector: (selector) => fields[selector] ?? null,
    },
    fetch: async (url, o) => {
      calls.push({ url, o });
      const value = await handler(url, o);
      return value?.[HTTP] ?? { ok: true, status: 200, json: async () => structuredClone(value) };
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
  }
  const editor = createThemeEditor({
    openModal: (...args) => { modals.push(args); build(args[1], args[2] ?? ""); },
    closeModal: () => closed++, toast: (text) => toasts.push(text),
    getToken: () => "tok", onSaved: () => saved++, ...options,
  });
  return {
    editor, calls, toasts, modals, fields,
    get closed() { return closed; },
    get saved() { return saved; },
    get error() { return fields["#theme-error"]; },
    get saving() { return fields["#theme-saving"]; },
    get deleteButton() { return fields[DELETE_BUTTON]; },
    get saveButton() { return fields[SAVE_BUTTON]; },
    value: (id) => fields[`#${id}`]?.value,
    writes: (method) => calls.filter((c) => c.o?.method === method),
    // A click on 保存, on 删掉这个题材, or on anything else ("elsewhere");
    // `detail` 2 is a double-click's second click.
    click(action, detail = 1) {
      const el = action === "save" ? fields[SAVE_BUTTON] : action === "delete" ? fields[DELETE_BUTTON] : null;
      for (const fn of on("click")) fn({ detail, target: { closest: (selector) => (selector === "[data-theme-editor]" ? el : null) } });
    },
    // Typing into a field: its value changes and an input event bubbles up.
    type(id, value) {
      const field = fields[`#${id}`];
      field.value = value;
      for (const fn of on("input")) fn({ target: field });
    },
    fill(values) { for (const [id, value] of Object.entries(values)) this.type(id, value); },
  };
}

// ---- the brief's cases ----

test("加一个题材: four labelled inputs, all empty, and no delete button", (t) => {
  const f = fixture(t);
  const { open } = f.editor; // the market page is handed editor.open on its own
  open(null);
  assert.equal(f.modals.length, 1);
  const [title, body, footer] = f.modals[0];
  assert.equal(title, "加一个题材");
  for (const id of IDS) assert.match(body, new RegExp(`<label for="${id}">[^<]+<(input|textarea) id="${id}"`), id);
  assert.match(body, /<label for="theme-name">名字</);
  assert.match(body, /<label for="theme-index">板块指数代码（可以留空，例如 BK1090）</);
  assert.match(body, /<label for="theme-cores">龙头（1 到 4 个代码）</);
  assert.match(body, /<label for="theme-followers">跟着走的（最多 20 个代码）</);
  for (const id of IDS) assert.equal(f.value(id), "", id);
  assert.match(footer, /data-theme-editor="save"[^>]*>保存</);
  assert.doesNotMatch(footer, /删掉这个题材|data-theme-editor="delete"/);
  assert.equal(f.error.hidden, true);
});

test("改题材: the theme's codes are filled in, and the footer offers 删掉这个题材", (t) => {
  const f = fixture(t);
  f.editor.open(ROBOTICS);
  const [title, , footer] = f.modals[0];
  assert.equal(title, "改题材");
  assert.equal(f.value("theme-name"), "机器人");
  assert.equal(f.value("theme-index"), "BK1090");
  assert.equal(f.value("theme-cores"), "sh603278");
  assert.equal(f.value("theme-followers"), "sz002896 sz002050");
  assert.match(footer, /data-theme-editor="delete"[^>]*>删掉这个题材</);
  assert.match(footer, /data-theme-editor="save"[^>]*>保存</);
});

test("保存 sends PUT /api/themes/<id> with the token; six-digit codes get their prefix", async (t) => {
  const f = fixture(t);
  f.editor.open(ROBOTICS);
  f.type("theme-followers", "002896 300750");
  f.click("save"); await settle();
  const [put] = f.writes("PUT");
  assert.equal(put.url, "/api/themes/robotics");
  assert.equal(put.o.headers["X-Workbench-Token"], "tok");
  assert.equal(put.o.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(put.o.body).followers, [{ symbol: "sz002896" }, { symbol: "sz300750" }]);
  assert.equal(f.closed, 1);
  assert.equal(f.saved, 1);
  assert.deepEqual(f.toasts, ["题材已保存。"]);
});

test("a new theme is saved under t-<milliseconds in base 36>", async (t) => {
  const f = fixture(t);
  const before = Date.now();
  f.editor.open(null);
  const after = Date.now();
  f.fill({ "theme-name": "固态电池", "theme-cores": "300750" });
  f.click("save"); await settle();
  const [put] = f.writes("PUT");
  const [, stamp] = /^\/api\/themes\/t-([0-9a-z]+)$/.exec(put.url);
  assert.ok(parseInt(stamp, 36) >= before && parseInt(stamp, 36) <= after);
  assert.deepEqual(JSON.parse(put.o.body), { name: "固态电池", index: null, cores: [{ symbol: "sz300750" }], followers: [] });
  assert.equal(f.closed, 1);
  assert.equal(f.saved, 1);
});

test("a 400 keeps the dialog open and shows the server's reason in the form", async (t) => {
  const reason = "股票代码要是沪市 sh60、sh688 或深市 sz00、sz30 开头的 8 位代码，例如 sz002242。";
  const f = fixture(t, (url, o) => (o.method === "PUT" ? refusal(reason) : server(url, o)));
  f.editor.open(ROBOTICS);
  f.type("theme-cores", "689009");
  f.click("save"); await settle();
  assert.equal(f.writes("PUT").length, 1);
  assert.equal(f.closed, 0);
  assert.equal(f.saved, 0);
  assert.equal(f.error.textContent, reason);
  assert.equal(f.error.hidden, false);
  // The same dialog stays, with what was typed.
  assert.equal(f.modals.length, 1);
  assert.equal(f.value("theme-cores"), "689009");
  // A refusal without a reason gets the plain line.
  const g = fixture(t, (url, o) => (o.method === "PUT" ? answer(500) : server(url, o)));
  g.editor.open(ROBOTICS);
  g.click("save"); await settle();
  assert.equal(g.error.textContent, "没保存上，稍后再试。");
  assert.equal(g.closed, 0);
});

test("删掉这个题材 asks once more, then sends DELETE with no body; then onSaved", async (t) => {
  const f = fixture(t);
  f.editor.open(ROBOTICS);
  f.click("delete"); await settle();
  assert.equal(f.writes("DELETE").length, 0);
  assert.equal(f.deleteButton.textContent, "确定删掉？再点一次");
  assert.equal(f.saved, 0);
  f.click("delete"); await settle();
  const [del] = f.writes("DELETE");
  assert.equal(del.url, "/api/themes/robotics");
  assert.deepEqual(del.o.headers, { "X-Workbench-Token": "tok" });
  assert.ok(!("body" in del.o));
  assert.equal(f.closed, 1);
  assert.equal(f.saved, 1);
  assert.deepEqual(f.toasts, ["题材已删掉。"]);
});

// ---- the addendum's rulings ----

test("ruling 1: only codes go out; names, roles, description and the index name stay on the server", async (t) => {
  const f = fixture(t);
  f.editor.open(ROBOTICS);
  f.click("save"); await settle();
  assert.deepEqual(JSON.parse(f.writes("PUT")[0].o.body), {
    name: "机器人",
    index: { symbol: "BK1090" },
    cores: [{ symbol: "sh603278" }],
    followers: [{ symbol: "sz002896" }, { symbol: "sz002050" }],
  });
  // A blank index box means no sector index; the name is sent without its edges.
  const g = fixture(t);
  g.editor.open(ROBOTICS);
  g.fill({ "theme-name": "  机器人  ", "theme-index": "   " });
  g.click("save"); await settle();
  const body = JSON.parse(g.writes("PUT")[0].o.body);
  assert.equal(body.name, "机器人");
  assert.equal(body.index, null);
});

test("ruling 2: codes split on spaces, commas, semicolons and newlines; six digits get sh or sz", async (t) => {
  const f = fixture(t);
  f.editor.open(null);
  f.fill({
    "theme-name": "机器人",
    "theme-cores": " SH603278\n",
    "theme-followers": "002896,300750，600519;000001；sz002050\n\n  SZ000002 , ,688017",
  });
  f.click("save"); await settle();
  const body = JSON.parse(f.writes("PUT")[0].o.body);
  assert.deepEqual(body.cores, [{ symbol: "sh603278" }]);
  assert.deepEqual(body.followers.map((m) => m.symbol), ["sz002896", "sz300750", "sh600519", "sz000001", "sz002050", "sz000002", "sh688017"]);
});

test("final fix S11: 、 separates codes too", async (t) => {
  const f = fixture(t);
  f.editor.open(null);
  f.fill({ "theme-name": "机器人", "theme-cores": "603278、002896", "theme-followers": "600519、000001、 300750" });
  f.click("save"); await settle();
  const body = JSON.parse(f.writes("PUT")[0].o.body);
  assert.deepEqual(body.cores, [{ symbol: "sh603278" }, { symbol: "sz002896" }]);
  assert.deepEqual(body.followers.map((m) => m.symbol), ["sh600519", "sz000001", "sz300750"]);
});

test("ruling 2: an unreadable code, a repeat, or a limit broken is said in the form and nothing is sent", async (t) => {
  const f = fixture(t);
  f.editor.open(ROBOTICS);
  const cases = [
    [{ "theme-followers": "abc" }, "这个代码看不懂：abc"],
    [{ "theme-followers": "60051" }, "这个代码看不懂：60051"],
    [{ "theme-followers": "6005190" }, "这个代码看不懂：6005190"],
    [{ "theme-followers": "830799" }, "这个代码看不懂：830799"],
    [{ "theme-followers": "200002" }, "这个代码看不懂：200002"],
    [{ "theme-cores": "BK1090" }, "这个代码看不懂：BK1090"],
    [{ "theme-followers": "600519/000001" }, "这个代码看不懂：600519/000001"],
    [{ "theme-followers": "002896 sz002896" }, "重复了：sz002896"],
    [{ "theme-cores": "603278", "theme-followers": "sh603278" }, "重复了：sh603278"],
    [{ "theme-cores": "sh603278", "theme-followers": "002896 SZ002896" }, "重复了：sz002896"],
    [{ "theme-name": "" }, "题材名字要有 1 到 12 个字。"],
    [{ "theme-name": "   " }, "题材名字要有 1 到 12 个字。"],
    [{ "theme-name": "一二三四五六七八九十一二三" }, "题材名字要有 1 到 12 个字。"],
    [{ "theme-cores": " " }, "龙头要有 1 到 4 只。"],
    [{ "theme-cores": "600001 600002 600003 600004 600005" }, "龙头要有 1 到 4 只。"],
    [{ "theme-followers": Array.from({ length: 21 }, (_, i) => `6011${String(i).padStart(2, "0")}`).join(" ") }, "跟着走的最多 20 只。"],
  ];
  for (const [values, said] of cases) {
    f.fill({ "theme-name": "机器人", "theme-index": "BK1090", "theme-cores": "sh603278", "theme-followers": "sz002896", ...values });
    f.click("save"); await settle();
    assert.equal(f.error.textContent, said, JSON.stringify(values));
    assert.equal(f.error.hidden, false);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.closed, 0);
  // The limits themselves are allowed: a 12-character name, 4 leaders, 12 followers.
  f.fill({
    "theme-name": "一二三四五六七八九十一二",
    "theme-cores": "600001 600002 600003 600004",
    "theme-followers": Array.from({ length: 12 }, (_, i) => `6011${String(i).padStart(2, "0")}`).join(" "),
  });
  f.click("save"); await settle();
  assert.equal(f.writes("PUT").length, 1);
  assert.equal(f.closed, 1);
});

test("ruling 3: any other action resets the armed delete; a fresh dialog starts unarmed", async (t) => {
  const f = fixture(t);
  f.editor.open(ROBOTICS);
  const armed = "确定删掉？再点一次", plain = "删掉这个题材";
  f.click("delete");
  assert.equal(f.deleteButton.textContent, armed);
  f.type("theme-name", "机器人链");
  assert.equal(f.deleteButton.textContent, plain);
  f.click("delete");
  f.click("elsewhere");
  assert.equal(f.deleteButton.textContent, plain);
  // 保存 is another action too, even one the form refuses.
  f.click("delete");
  f.type("theme-name", "");
  f.click("delete");
  f.click("save"); await settle();
  assert.equal(f.deleteButton.textContent, plain);
  assert.equal(f.error.textContent, "题材名字要有 1 到 12 个字。");
  // Opening the dialog again starts over.
  f.click("delete");
  f.editor.open(ROBOTICS);
  assert.equal(f.deleteButton.textContent, plain);
  f.click("delete"); await settle();
  assert.equal(f.calls.length, 0);
  f.click("delete"); await settle();
  assert.equal(f.writes("DELETE").length, 1);
});

test("ruling 3: a 404 counts as deleted; another refusal is said in the form", async (t) => {
  const f = fixture(t, (url, o) => (o.method === "DELETE" ? answer(404, { error: { code: "NOT_FOUND", message: "没有这个题材，刷新页面后再试。" } }) : server(url, o)));
  f.editor.open(ROBOTICS);
  f.click("delete"); f.click("delete"); await settle();
  assert.equal(f.closed, 1);
  assert.equal(f.saved, 1);
  const g = fixture(t, (url, o) => (o.method === "DELETE" ? refusal("题材编号不对，刷新页面后再试。") : server(url, o)));
  g.editor.open(ROBOTICS);
  g.click("delete"); g.click("delete"); await settle();
  assert.equal(g.closed, 0);
  assert.equal(g.saved, 0);
  assert.equal(g.error.textContent, "题材编号不对，刷新页面后再试。");
  assert.equal(g.error.hidden, false);
  // A refusal ends the confirmation: deleting asks again.
  assert.equal(g.deleteButton.textContent, "删掉这个题材");
  const h = fixture(t, (url, o) => (o.method === "DELETE" ? answer(500) : server(url, o)));
  h.editor.open(ROBOTICS);
  h.click("delete"); h.click("delete"); await settle();
  assert.equal(h.error.textContent, "没删掉，稍后再试。");
});

test("ruling 4: while a save or a delete is out, further clicks do nothing", async (t) => {
  const pending = [];
  const f = fixture(t, (url, o) => new Promise((resolve) => pending.push(() => resolve(server(url, o)))));
  f.editor.open(ROBOTICS);
  f.click("save"); f.click("save"); f.click("delete"); f.click("delete"); f.click("save");
  await settle();
  assert.equal(f.calls.length, 1);
  assert.equal(f.deleteButton.textContent, "删掉这个题材");
  pending[0](); await settle();
  assert.equal(f.closed, 1);
  assert.equal(f.saved, 1);
  f.editor.open(ROBOTICS);
  f.click("delete"); f.click("delete");
  f.click("save"); f.click("delete"); f.click("delete");
  await settle();
  assert.equal(f.calls.length, 2);
  assert.equal(f.writes("DELETE").length, 1);
  pending[1](); await settle();
  assert.equal(f.closed, 2);
  assert.equal(f.saved, 2);
});

test("final fix M2: a double-click's second click neither confirms a delete nor saves again", async (t) => {
  const f = fixture(t);
  f.editor.open(ROBOTICS);
  f.click("delete", 1); await settle();
  assert.equal(f.deleteButton.textContent, "确定删掉？再点一次");
  f.click("delete", 2); await settle();
  assert.equal(f.writes("DELETE").length, 0, "the second click of a double-click is not the confirmation");
  assert.equal(f.deleteButton.textContent, "确定删掉？再点一次", "the delete still waits for its confirming click");
  assert.equal(f.closed, 0);
  f.click("delete", 1); await settle();
  assert.equal(f.writes("DELETE").length, 1);
  assert.equal(f.closed, 1);
  // 保存: the answer to the first click lands before the second click of the double-click.
  const g = fixture(t);
  g.editor.open(ROBOTICS);
  g.click("save", 1); await settle();
  assert.equal(g.writes("PUT").length, 1);
  g.click("save", 2); await settle();
  assert.equal(g.writes("PUT").length, 1, "a double-click saves once");
  assert.deepEqual([g.closed, g.saved, g.toasts], [1, 1, ["题材已保存。"]]);
  // A refused save stays open; a double-click on it still sends once.
  const h = fixture(t, (url, o) => (o.method === "PUT" ? refusal("原因") : server(url, o)));
  h.editor.open(ROBOTICS);
  h.click("save", 1); await settle();
  h.click("save", 2); await settle();
  assert.equal(h.writes("PUT").length, 1);
  h.click("save", 1); await settle();
  assert.equal(h.writes("PUT").length, 2, "a later single click saves again");
});

test("final fix S7: while a save or a delete is out, the old error goes, 保存 is disabled and a quiet 正在保存… shows instead", async (t) => {
  const pending = [];
  let answer = () => refusal("第一次的原因");
  const f = fixture(t, (url, o) => new Promise((resolve) => pending.push(() => resolve(answer(url, o)))));
  f.editor.open(ROBOTICS);
  const [, body] = f.modals[0];
  // In the error line's place, as a quiet line rather than a warning.
  assert.match(body, /<p id="theme-saving" class="wb-cap" role="status" hidden>正在保存…<\/p><p id="theme-error" class="wb-warn" role="alert" hidden><\/p>/);
  assert.deepEqual([f.saving.hidden, f.saveButton.disabled], [true, false]);
  f.click("save"); await settle();
  assert.deepEqual([f.saving.hidden, f.saveButton.disabled], [false, true]);
  pending.shift()(); await settle();
  assert.deepEqual([f.error.textContent, f.error.hidden, f.saving.hidden, f.saveButton.disabled], ["第一次的原因", false, true, false]);
  // The next attempt clears that reason while it is out.
  answer = () => refusal("第二次的原因");
  f.click("save"); await settle();
  assert.deepEqual([f.error.textContent, f.error.hidden, f.saving.hidden, f.saveButton.disabled], ["", true, false, true]);
  pending.shift()(); await settle();
  assert.deepEqual([f.error.textContent, f.error.hidden, f.saving.hidden, f.saveButton.disabled], ["第二次的原因", false, true, false]);
  // A delete that is out does the same, and a success closes the dialog.
  answer = server;
  f.click("delete"); f.click("delete"); await settle();
  assert.deepEqual([f.error.textContent, f.error.hidden, f.saving.hidden, f.saveButton.disabled], ["", true, false, true]);
  pending.shift()(); await settle();
  assert.deepEqual([f.closed, f.saving.hidden, f.saveButton.disabled], [1, true, false]);
  // A form the page refuses sends nothing and shows no 正在保存….
  f.editor.open(null);
  f.click("save"); await settle();
  assert.deepEqual([f.calls.length, f.saving.hidden, f.error.textContent], [3, true, "题材名字要有 1 到 12 个字。"]);
});

test("ruling 5: no answer keeps the dialog open with the network line; trying again reuses the theme's id", async (t) => {
  let down = true;
  const f = fixture(t, (url, o) => (down ? offline() : server(url, o)));
  f.editor.open(null);
  f.fill({ "theme-name": "固态电池", "theme-cores": "300750" });
  f.click("save"); await settle();
  assert.equal(f.error.textContent, "没存上，网络不通。再点一次保存。");
  assert.equal(f.error.hidden, false);
  assert.equal(f.closed, 0);
  assert.equal(f.saved, 0);
  down = false;
  f.click("save"); await settle();
  const [first, second] = f.writes("PUT");
  assert.equal(second.url, first.url, "a second try writes the same theme, not a new one");
  assert.equal(f.closed, 1);
  assert.equal(f.saved, 1);
  // A delete that got no answer keeps the dialog open too.
  down = true;
  f.editor.open(ROBOTICS);
  f.click("delete"); f.click("delete"); await settle();
  assert.equal(f.error.textContent, "没删掉，网络不通。稍后再试。");
  assert.equal(f.closed, 1);
  assert.equal(f.deleteButton.textContent, "删掉这个题材");
});

test("ruling 5: a token that cannot be read counts as no answer, and the next click still works", async (t) => {
  let broken = true;
  const f = fixture(t, server, { getToken: () => { if (broken) throw new Error("no token yet"); return "tok"; } });
  f.editor.open(ROBOTICS);
  f.click("save"); await settle();
  assert.equal(f.calls.length, 0);
  assert.equal(f.error.textContent, "没存上，网络不通。再点一次保存。");
  broken = false;
  f.click("save"); await settle();
  assert.equal(f.writes("PUT").length, 1);
  assert.equal(f.closed, 1);
});

test("ruling 6: whatever is typed or received is escaped in the markup, and errors are text", async (t) => {
  const hostile = {
    ...ROBOTICS,
    name: `<i>"'&`,
    index: { symbol: `"><b>x`, name: "x", source: "eastmoney" },
    cores: [{ symbol: "</textarea><script>1</script>", name: "x", role: "龙头" }],
  };
  const reason = "<b>板块指数</b>代码不对";
  const f = fixture(t, (url, o) => (o.method === "PUT" ? refusal(reason) : server(url, o)));
  f.editor.open(hostile);
  const [, body] = f.modals[0];
  assert.doesNotMatch(body, /<i>|<b>|<script>|"'&/);
  // What was received comes back out of the inputs as it was.
  assert.equal(f.value("theme-name"), `<i>"'&`);
  assert.equal(f.value("theme-index"), `"><b>x`);
  assert.equal(f.value("theme-cores"), "</textarea><script>1</script>");
  f.click("save"); await settle();
  assert.equal(f.error.textContent, "这个代码看不懂：</textarea><script>1</script>");
  f.type("theme-cores", "sh603278");
  f.click("save"); await settle();
  assert.deepEqual(JSON.parse(f.writes("PUT")[0].o.body).index, { symbol: `"><b>x` });
  assert.equal(f.error.textContent, reason);
});

// ---- identities ----

test("改题材 has a box per stock for its identity; only a retyped one is sent, with its code", async (t) => {
  const f = fixture(t);
  const quantum = { ...ROBOTICS, cores: [{ symbol: "sh603278", name: "大业股份", role: "总龙" }],
    followers: [{ symbol: "sz002896", name: "中大力德", role: "补涨龙，分歧日首板" }, { symbol: "sz002050", name: "三花智控", role: "同题材观察" }] };
  f.editor.open(quantum);
  const body = f.modals[0][1];
  assert.match(body, /身份：第一个逗号前面那段是标签/);
  assert.match(body, /<label for="theme-role-0">大业股份 sh603278<input id="theme-role-0" class="wb-in" autocomplete="off" value="总龙"><\/label>/);
  assert.match(body, /<label for="theme-role-1">中大力德 sz002896<input id="theme-role-1"[^>]* value="补涨龙，分歧日首板">/);
  // The dialog's role boxes, as a browser would hold them.
  for (const [, id, value] of body.matchAll(/<input id="(theme-role-\d+)"[^>]* value="([^"]*)"/g)) f.fields[`#${id}`] = { id, value: unescape(value) };
  f.type("theme-role-1", "前补涨龙，12-14 断板");
  f.type("theme-role-2", "  ");
  f.click("save"); await settle();
  const sent = JSON.parse(f.writes("PUT")[0].o.body);
  assert.deepEqual(sent.cores, [{ symbol: "sh603278" }]);
  assert.deepEqual(sent.followers, [{ symbol: "sz002896", role: "前补涨龙，12-14 断板" }, { symbol: "sz002050" }]);
});

test("a new theme has no identity boxes; an identity over 40 characters is refused before sending", async (t) => {
  const f = fixture(t);
  f.editor.open(null);
  assert.doesNotMatch(f.modals[0][1], /theme-role-/);
  f.editor.open(ROBOTICS);
  for (const [, id, value] of f.modals[1][1].matchAll(/<input id="(theme-role-\d+)"[^>]* value="([^"]*)"/g)) f.fields[`#${id}`] = { id, value };
  f.type("theme-role-0", "龙".repeat(41));
  f.click("save"); await settle();
  assert.equal(f.writes("PUT").length, 0);
  assert.equal(f.error.textContent, "身份最多 40 个字：sh603278");
});
