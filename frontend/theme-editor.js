// The theme editor: a dialog that adds a theme (题材), or changes or deletes
// one, through PUT and DELETE /api/themes/:id. Codes go out, and the
// identity (身份, the member's role) of each stock the owner retyped: the
// server keeps or looks up each stock's name, every role not sent, and the
// sector index's name.
// One request at a time; deleting takes a second click.
import { esc, writeJson } from "./page-io.js";

const MAX_NAME = 12;
const MAX_CORES = 4;
const MAX_FOLLOWERS = 20;
const SEPARATORS = /[\s,，;；、]+/;
const FIELDS = ["theme-name", "theme-index", "theme-cores", "theme-followers"];
const DELETE_LABEL = "删掉这个题材";
const CONFIRM_LABEL = "确定删掉？再点一次";
const SAVE_NO_ANSWER = "没存上，网络不通。再点一次保存。";
const DELETE_NO_ANSWER = "没删掉，网络不通。稍后再试。";
const NOT_SAVED = "没保存上，稍后再试。";
const NOT_DELETED = "没删掉，稍后再试。";
const SAVING = "正在保存…";
const MAX_ROLE = 40;
const ROLE_ID = "theme-role-";

const list = (value) => (Array.isArray(value) ? value : []);
const codesOf = (members) => list(members).map((member) => member?.symbol).filter((symbol) => typeof symbol === "string").join(" ");
const fieldValue = (id) => String(document.querySelector(`#${id}`)?.value ?? "");

// A typed piece as a code: six digits get sh (6…) or sz (0…, 3…); a piece
// that already starts sh or sz is lower-cased. Anything else is null.
function codeOf(piece) {
  if (/^\d{6}$/.test(piece)) return piece[0] === "6" ? `sh${piece}` : piece[0] === "0" || piece[0] === "3" ? `sz${piece}` : null;
  return /^s[hz]/i.test(piece) ? piece.toLowerCase() : null;
}

// The members typed into one box, or the first problem with them. `seen` holds
// the codes already taken in either box.
function membersIn(text, seen) {
  const members = [];
  for (const piece of text.split(SEPARATORS)) {
    if (!piece) continue;
    const symbol = codeOf(piece);
    if (!symbol) return { problem: `这个代码看不懂：${piece}` };
    if (seen.has(symbol)) return { problem: `重复了：${symbol}` };
    seen.add(symbol);
    members.push({ symbol });
  }
  return { members };
}

// The request body the form describes, or the first problem with it, checked
// top to bottom with the server's own limits.
function readForm(roles = []) {
  const name = fieldValue("theme-name").trim();
  if (!name || [...name].length > MAX_NAME) return { problem: `题材名字要有 1 到 ${MAX_NAME} 个字。` };
  const seen = new Set();
  const cores = membersIn(fieldValue("theme-cores"), seen);
  if (cores.problem) return cores;
  if (cores.members.length < 1 || cores.members.length > MAX_CORES) return { problem: `龙头要有 1 到 ${MAX_CORES} 只。` };
  const followers = membersIn(fieldValue("theme-followers"), seen);
  if (followers.problem) return followers;
  if (followers.members.length > MAX_FOLLOWERS) return { problem: `跟着走的最多 ${MAX_FOLLOWERS} 只。` };
  // A retyped identity goes with its code, if the code is still listed.
  const retyped = new Map();
  for (const [i, { symbol, role }] of roles.entries()) {
    const typed = fieldValue(`${ROLE_ID}${i}`).trim();
    if (!typed || typed === role) continue;
    if ([...typed].length > MAX_ROLE) return { problem: `身份最多 ${MAX_ROLE} 个字：${symbol}` };
    retyped.set(symbol, typed);
  }
  const withRole = (member) => (retyped.has(member.symbol) ? { ...member, role: retyped.get(member.symbol) } : member);
  const index = fieldValue("theme-index").trim();
  return { body: { name, index: index ? { symbol: index } : null, cores: cores.members.map(withRole), followers: followers.members.map(withRole) } };
}

export function createThemeEditor({ openModal, closeModal, toast, getToken, onSaved = () => {} }) {
  let id = null; // the theme the open dialog writes; a new one gets its id when the dialog opens
  let existing = false; // whether that theme is already saved, so it can be deleted
  let armed = false; // 删掉这个题材 was clicked once and waits for the second click
  let busy = false; // a save or a delete is out
  let roles = []; // the saved theme's members and their identities, in the order of their boxes

  function say(text) {
    const error = document.querySelector("#theme-error");
    if (!error) return;
    error.textContent = text;
    error.hidden = false;
  }
  // While a save or a delete is out: the last attempt's error goes, 保存 is
  // disabled, and a quiet 正在保存… stands where the error line was.
  function showSending(sending) {
    const error = document.querySelector("#theme-error");
    if (sending && error) {
      error.textContent = "";
      error.hidden = true;
    }
    const line = document.querySelector("#theme-saving");
    if (line) line.hidden = !sending;
    const button = document.querySelector('[data-theme-editor="save"]');
    if (button) button.disabled = sending;
  }
  function disarm() {
    if (!armed) return;
    armed = false;
    const button = document.querySelector('[data-theme-editor="delete"]');
    if (button) button.textContent = DELETE_LABEL;
  }

  function open(theme) {
    existing = Boolean(theme);
    id = theme ? theme.id : `t-${Date.now().toString(36)}`;
    armed = false;
    roles = theme ? [...list(theme.cores), ...list(theme.followers)].filter((member) => typeof member?.symbol === "string")
      .map((member) => ({ symbol: member.symbol, name: typeof member.name === "string" ? member.name : "", role: typeof member.role === "string" ? member.role : "" })) : [];
    // One box per stock already in the theme: its identity, as the label in front of it shows.
    const roleBoxes = roles.length
      ? `<p class="wb-cap">身份：第一个逗号前面那段是标签，例如“总龙”“补涨龙”“前龙头，被卡位”“助攻”“跟风”。带日期的备注不当标签。新加的代码保存后再来写。</p>${roles.map(({ symbol, name, role }, i) =>
        `<label for="${ROLE_ID}${i}">${esc(name && name !== symbol ? `${name} ${symbol}` : symbol)}<input id="${ROLE_ID}${i}" class="wb-in" autocomplete="off" value="${esc(role)}"></label>`).join("")}` : "";
    const codes = (fieldId, label, members, rows) =>
      `<label for="${fieldId}">${label}<textarea id="${fieldId}" class="wb-in" rows="${rows}" autocomplete="off" spellcheck="false">${esc(codesOf(members))}</textarea></label>`;
    openModal(theme ? "改题材" : "加一个题材",
      '<div class="wb-form">' +
      `<label for="theme-name">名字<input id="theme-name" class="wb-in" autocomplete="off" value="${esc(theme?.name)}"></label>` +
      `<label for="theme-index">板块指数代码（可以留空，例如 BK1090）<input id="theme-index" class="wb-in" autocomplete="off" spellcheck="false" value="${esc(theme?.index?.symbol)}"></label>` +
      codes("theme-cores", `龙头（1 到 ${MAX_CORES} 个代码）`, theme?.cores, 2) +
      codes("theme-followers", `跟着走的（最多 ${MAX_FOLLOWERS} 个代码）`, theme?.followers, 3) +
      roleBoxes +
      "</div>" +
      '<p class="wb-cap">代码之间用空格、逗号或换行隔开，6 位数字会自动补上 sh 或 sz。</p>' +
      `<p id="theme-saving" class="wb-cap" role="status" hidden>${SAVING}</p><p id="theme-error" class="wb-warn" role="alert" hidden></p>`,
      (existing ? `<button type="button" class="wb-btn plain" data-theme-editor="delete">${DELETE_LABEL}</button>` : "") +
      '<button type="button" class="wb-btn plain" data-action="close-modal">取消</button><button type="button" class="wb-btn" data-theme-editor="save">保存</button>');
  }

  // The answer, or null when none came (including a token that could not be read).
  async function send(method, body) {
    busy = true;
    try {
      showSending(true);
      return await writeJson(method, `/api/themes/${encodeURIComponent(id)}`, body, { getToken });
    } catch {
      return null;
    } finally {
      busy = false;
      showSending(false);
    }
  }
  function done(text) {
    closeModal();
    toast(text);
    onSaved();
  }

  async function save() {
    const form = readForm(roles);
    if (form.problem) {
      say(form.problem);
      return;
    }
    const result = await send("PUT", form.body);
    if (!result) say(SAVE_NO_ANSWER);
    else if (result.ok) done("题材已保存。");
    else say(result.message ?? NOT_SAVED);
  }
  // The first click only asks; the next single click sends: the second click
  // of a double-click is not a confirmation. A theme already gone counts as deleted.
  async function remove(button, again) {
    if (!existing) return;
    if (!armed) {
      armed = true;
      button.textContent = CONFIRM_LABEL;
      return;
    }
    if (again) return;
    disarm();
    const result = await send("DELETE");
    if (!result) say(DELETE_NO_ANSWER);
    else if (result.ok || result.status === 404) done("题材已删掉。");
    else say(result.message ?? NOT_DELETED);
  }

  // Any click other than on 删掉这个题材, or typing in the form, resets the
  // armed delete. While a request is out, clicks do nothing.
  document.addEventListener("click", (event) => {
    if (busy) return;
    const el = event.target?.closest?.("[data-theme-editor]");
    const action = el && !el.disabled ? el.dataset.themeEditor : null;
    // A double-click's second click is not a second entry: on this machine the
    // answer to the first can land in between.
    const again = event.detail > 1;
    if (action === "delete") {
      remove(el, again);
      return;
    }
    disarm();
    if (action === "save" && !again) save();
  });
  document.addEventListener("input", (event) => {
    const id = event.target?.id;
    if (FIELDS.includes(id) || (typeof id === "string" && id.startsWith(ROLE_ID))) disarm();
  });

  return { open };
}
