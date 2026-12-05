// The watchlist editor: the owner's main-board codes, at most 16, kept on the
// server at /api/watchlist. It reads the list once, moves a list the old page
// kept in this browser up to the server once, and edits the list in a dialog.
// Only codes go out; the dialog shows each code with the name the page gives.
import { esc, readJson, writeJson } from "./page-io.js";

const WATCHLIST = "/api/watchlist";
const LEGACY_KEY = "lunhui.watch.v1";
const MAX = 16;
const MAIN_BOARD = /^(sh60\d{4}|sz00\d{4})$/;
const NOT_SAVED = "没保存上，稍后再试。";

const isText = (value) => typeof value === "string" && value.trim() !== "";
const codes = (value) => value.filter((symbol) => typeof symbol === "string");

export function createWatchEditor({
  openModal, closeModal, toast, getToken,
  storage = globalThis.localStorage,
  nameOf = () => "",
  onChanged = () => {},
}) {
  let symbols = [];
  let loaded = false, loading = null, saving = false;

  const put = (list) => writeJson("PUT", WATCHLIST, { symbols: list }, { getToken });
  const kept = (data, sent) => (Array.isArray(data?.symbols) ? codes(data.symbols) : sent);

  // Reads the list once; a read already out is shared. Never rejects: a failed
  // read is tried again the next time it is asked for.
  function load() {
    if (loaded) return Promise.resolve();
    loading ??= (async () => {
      try {
        const data = await readJson(WATCHLIST);
        if (!Array.isArray(data?.symbols)) return;
        symbols = codes(data.symbols);
        loaded = true;
        if (data.isDefault === true) await moveBrowserList();
      } catch { /* not read; asked again later */ }
    })().finally(() => { loading = null; });
    return loading;
  }
  // While the server still has its defaults, a list the old page wrote moves
  // up once. Anything else in that slot is left alone.
  async function moveBrowserList() {
    let saved;
    try { saved = JSON.parse(storage?.getItem(LEGACY_KEY) ?? "null"); } catch { return; }
    if (!Array.isArray(saved) || !saved.every((symbol) => typeof symbol === "string" && MAIN_BOARD.test(symbol))) return;
    const list = [...new Set(saved)].slice(0, MAX);
    // A refusal or no answer leaves the list in the browser, tried again on the next load.
    const result = await put(list).catch(() => null);
    if (!result?.ok) return;
    symbols = kept(result.data, list);
    try { storage.removeItem(LEGACY_KEY); } catch { /* the server's copy is the one read from now on */ }
    onChanged();
  }

  function open() {
    if (!loaded) {
      toast("自选还没读出来，稍后再试。");
      load();
      return;
    }
    const boxes = symbols.map((symbol) =>
      `<label><input type="checkbox" data-watch-editor-keep value="${esc(symbol)}" checked> ${esc([nameOf(symbol), symbol.slice(2)].filter(isText).join(" "))}</label>`).join("");
    openModal("编辑自选",
      `<p>只放沪深主板股票：沪市 60 开头，深市 00 开头，最多 ${MAX} 只。去掉勾就是删掉。</p>` +
      `<div class="wb-form">${boxes}<label for="watch-add">再加几只：输 6 位代码，用空格隔开<input id="watch-add" class="wb-in" autocomplete="off" placeholder="600519 000001"></label></div>` +
      `<p id="watch-error" class="wb-warn" role="alert" hidden></p>`,
      `<button type="button" class="wb-btn plain" data-action="close-modal">取消</button><button type="button" class="wb-btn" data-watch-editor="save">保存</button>`);
  }
  async function save() {
    if (saving) return;
    const error = document.querySelector("#watch-error");
    const say = (text) => { if (error) { error.textContent = text; error.hidden = false; } };
    const keep = [...document.querySelectorAll("[data-watch-editor-keep]")].filter((box) => box.checked).map((box) => box.value);
    const added = [];
    for (const token of String(document.querySelector("#watch-add")?.value ?? "").split(/[\s,，、]+/).filter(Boolean)) {
      const code = /^\d{6}$/.test(token) ? (token.startsWith("6") ? "sh" : "sz") + token : token.toLowerCase();
      if (!MAIN_BOARD.test(code)) { say(`${token} 不是沪深主板代码：沪市 60 开头，深市 00 开头。`); return; }
      added.push(code);
    }
    const list = [...new Set([...keep, ...added])];
    if (list.length > MAX) { say(`自选最多 ${MAX} 只，现在是 ${list.length} 只。`); return; }
    saving = true;
    const result = await put(list).catch(() => null);
    saving = false;
    if (!result?.ok) { say(result?.message ?? NOT_SAVED); return; }
    symbols = kept(result.data, list);
    closeModal();
    toast("自选已保存。");
    onChanged();
  }

  document.addEventListener("click", (event) => {
    const el = event.target?.closest?.("[data-watch-editor]");
    if (el && !el.disabled && el.dataset.watchEditor === "save") save();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.target?.id !== "watch-add") return;
    event.preventDefault();
    save();
  });

  return { symbols: () => [...symbols], load, open };
}
