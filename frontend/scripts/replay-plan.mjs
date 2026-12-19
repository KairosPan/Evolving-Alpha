// Replays plans on a recorded day of quotes (the paper watch's tape), offline:
// the real paper account and plan executor run in a temporary directory on a
// clock that follows the tape, each version is recorded and taken over when
// the clock reaches its `at`, and every look of the tape is handed to the
// account as the watch hands it. Every plan is checked (validatePlan, against
// its own evidence read back from the file) before anything is replayed.
// Reads only the files given; writes only --out and its temporary directory.
// Usage:
//   node scripts/replay-plan.mjs --tape <file.jsonl|.jsonl.gz> --plans <plans.json> [--stage 修复] [--book <paragraphs.json>] [--out <file.json>]
// plans.json: [{ at: ISO, round: close|pre|auction|midday, plan, evidence }], in the order of `at`
// (plan-once.mjs --yes writes one entry of it). LUNHUI_PLAN_AUCTION=off checks as the server does then.
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beijing } from "../exchange-rules.mjs";
import { createPaperAccount } from "../paper-account.mjs";
import { ACCOUNT_FILE } from "../paper-ledger.mjs";
import { ROUNDS, validatePlan } from "../plan-contract.mjs";
import { createPlanExecutor } from "../plan-executor.mjs";
import { createPlanBook } from "../plan-ledger.mjs";
import { ROUND_TIMES } from "../plan-rounds.mjs";
import { STAGE_TO_MODE } from "../mode-words.js";
import { lookOf } from "../quote-watcher.mjs";
import { createStore } from "../workbench-store.mjs";
import { readTapeFile } from "./replay-tape.mjs";

const BOOK_FILE = fileURLToPath(new URL("../../references/lunhui/paragraphs.json", import.meta.url));
const DAY_START = "09:00:00"; // the account opens and the earlier versions are taken over at the target day's 09:00

const isoOf = (at) => {
  const { date, clock } = beijing(at);
  return `${date}T${clock}+08:00`;
};
const refuse = (i, why) => new RangeError(`第 ${i + 1} 版：${why}`);

// One entry of --plans, checked: { atMs, at, round, date, plan (cleaned) }; RangeError when it cannot be used.
function checkEntry(entry, i, { bookIds, auctionOn }) {
  if (!entry || typeof entry !== "object") throw refuse(i, "不是 { at, round, plan, evidence }");
  const atMs = typeof entry.at === "string" ? Date.parse(entry.at) : NaN;
  if (!Number.isFinite(atMs)) throw refuse(i, `at 要是带时区的时刻：${entry.at}`);
  if (!ROUNDS.includes(entry.round)) throw refuse(i, `round 要是 ${ROUNDS.join("、")} 之一：${entry.round}`);
  // As the server: a version in at or after its round's deadline (on the day it came in) is not taken.
  const deadline = ROUND_TIMES[entry.round].deadline;
  if (atMs >= Date.parse(`${beijing(new Date(atMs)).date}T${deadline}+08:00`)) throw refuse(i, `${beijing(new Date(atMs)).clock} 才交上来，过了 ${entry.round} 那一轮的 ${deadline}，线上不收`);
  const { evidence } = entry;
  // Required (preflight S17): a plan is checked only against the evidence it was written on.
  if (!evidence || typeof evidence !== "object") throw refuse(i, "没带证据（evidence），校验不了");
  if (typeof evidence.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(evidence.date)) throw refuse(i, "证据里没有目标交易日（date）");
  if (evidence.round !== entry.round) throw refuse(i, `证据是 ${evidence.round} 那一轮的，这一版写的是 ${entry.round}`);
  let plan;
  try {
    plan = validatePlan(entry.plan, evidence, { round: entry.round, auctionOn, bookIds });
  } catch (error) {
    throw refuse(i, `没过校验${error?.category ? `（${error.category}）` : ""}：${error?.message ?? error}`);
  }
  return { atMs, at: isoOf(new Date(atMs)), round: entry.round, date: evidence.date, plan };
}

/**
 * Replays `plans` ([{ at, round, plan, evidence }], by `at`) on the tape
 * `lines` (one trading day) through the real paper account and plan executor,
 * in `store` (a directory, made when missing; a temporary one, removed after,
 * when not given). `stage(date)` is the mode the account's gate 4 reads.
 * Each version is recorded and handed to adopt() when the clock reaches its
 * `at` (the midday round's in force from 13:00:00); versions before the day's
 * 09:00 are taken over then. Every plan is checked first: RangeError, with
 * nothing written, when one fails or is for another day than the tape.
 * → { date, versions: [{ version, round, at, effectiveAt, kept, dropped, recalled }],
 *     orders, fills, notPlaced, cancels (the account's records of the day),
 *     entries: the executor's entries of the version in force at the end }
 */
export function replayPlan(lines, plans, { stage = () => "修复", store, bookIds = [], auctionOn = true } = {}) {
  if (!Array.isArray(plans) || plans.length === 0) throw new RangeError("没有预案可回放");
  const checked = plans.map((entry, i) => checkEntry(entry, i, { bookIds, auctionOn }));
  const date = checked[0].date;
  checked.forEach((entry, i) => {
    if (entry.date !== date) throw refuse(i, `证据是 ${entry.date} 的，第 1 版是 ${date} 的；一次只回放一天`);
    if (i > 0 && entry.atMs < checked[i - 1].atMs) throw refuse(i, "要按 at 的先后排");
  });
  const tapeDay = lines.length > 0 ? beijing(new Date(lines[0].at)).date : date;
  if (tapeDay !== date) throw new RangeError(`带子是 ${tapeDay} 的，预案是 ${date} 的`);

  const dir = store ?? mkdtempSync(join(tmpdir(), "replay-plan-"));
  try {
    mkdirSync(dir, { recursive: true });
    return run(lines, checked, { date, stage, dir });
  } finally {
    if (store === undefined) rmSync(dir, { recursive: true, force: true });
  }
}

function run(lines, checked, { date, stage, dir }) {
  const files = createStore({ dir, fs });
  // The tape is in time order: its first line is its earliest.
  const startMs = Math.min(Date.parse(`${date}T${DAY_START}+08:00`), lines.length ? Date.parse(lines[0].at) : Infinity);
  let clock = new Date(startMs);
  const now = () => new Date(clock);
  const planBook = createPlanBook({ store: files, now });
  planBook.start();
  let account = null;
  const executor = createPlanExecutor({ book: planBook, account: () => account, now });
  account = createPaperAccount({
    store: files, now, stageNow: stage,
    triggers: executor.triggers, planCancel: executor.planCancel, entryHolds: executor.entryHolds,
  });
  account.start();

  const versions = [];
  let next = 0;
  // Records and takes over each version whose `at` has come by `upToMs`.
  function adoptDue(upToMs) {
    while (next < checked.length && checked[next].atMs <= upToMs) {
      const entry = checked[next];
      next += 1;
      clock = new Date(Math.max(entry.atMs, startMs));
      const version = versions.length + 1;
      const effective = ROUND_TIMES[entry.round].effective;
      const record = {
        v: 1, kind: "version", id: `${date}:v${version}`, at: entry.at, date, version, round: entry.round, run: null,
        effectiveAt: effective ? `${beijing(new Date(entry.atMs)).date}T${effective}+08:00` : entry.at,
        plan: entry.plan,
      };
      planBook.append(record);
      const taken = executor.adopt(record);
      versions.push({ version, round: entry.round, at: record.at, effectiveAt: record.effectiveAt, ...taken });
    }
  }

  adoptDue(startMs);
  for (const line of lines) {
    const look = lookOf(line);
    adoptDue(look.at.getTime());
    clock = look.at;
    account.onLook(look);
  }
  adoptDue(Infinity);

  const today = files.readLines(ACCOUNT_FILE).records.filter((r) => r?.date === date);
  const of = (kind) => today.filter((r) => r.kind === kind);
  return {
    date,
    versions,
    orders: of("order"),
    fills: of("fill"),
    notPlaced: of("notPlaced"),
    cancels: of("cancel"),
    entries: executor.state(date).entries,
  };
}

// ---- command line ----

function argsOf(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!key?.startsWith("--") || argv[i + 1] === undefined) throw new Error(`看不懂的参数：${key ?? ""}`);
    out[key.slice(2)] = argv[i + 1];
  }
  for (const need of ["tape", "plans"]) if (!out[need]) throw new Error("要 --tape <带子文件> 和 --plans <预案文件>");
  for (const key of Object.keys(out)) if (!["tape", "plans", "stage", "book", "out"].includes(key)) throw new Error(`看不懂的参数：--${key}`);
  return out;
}

const yuan = (cents) => (Number.isFinite(cents) ? (cents / 100).toFixed(2) : "-");
const clockOf = (iso) => beijing(new Date(iso)).clock;

function main(argv) {
  const args = argsOf(argv);
  const { lines, damaged } = readTapeFile(args.tape);
  const plans = JSON.parse(readFileSync(args.plans, "utf8"));
  if (!Array.isArray(plans)) throw new Error("--plans 要是一个数组：[{ at, round, plan, evidence }]");
  const paragraphs = JSON.parse(readFileSync(args.book ?? BOOK_FILE, "utf8"));
  const bookIds = Array.isArray(paragraphs) ? paragraphs.map((p) => p?.id).filter((id) => typeof id === "string") : [];
  const stageName = args.stage ?? "修复";
  if (!Object.hasOwn(STAGE_TO_MODE, stageName)) throw new Error(`--stage 要是 ${Object.keys(STAGE_TO_MODE).join("、")} 之一：${stageName}`);
  const out = replayPlan(lines, plans, { stage: () => stageName, bookIds, auctionOn: process.env.LUNHUI_PLAN_AUCTION !== "off" });

  console.log(`带子 ${lines.length} 行${damaged ? `，坏行 ${damaged}` : ""}；${out.date}，模式一直按“${stageName}”算`);
  for (const v of out.versions) {
    const moved = [v.kept.length && `归到新版 ${v.kept.length} 张`, v.dropped.length && `要撤 ${v.dropped.length} 张`, v.recalled.length && `收回 ${v.recalled.length} 张`].filter(Boolean);
    console.log(`第 ${v.version} 版（${v.round}）${clockOf(v.at)} 交上来，${clockOf(v.effectiveAt)} 生效${moved.length ? `：${moved.join("，")}` : ""}`);
  }
  for (const o of out.orders) console.log(`下单 ${clockOf(o.at)} ${o.side === "buy" ? "买" : "卖"} ${o.symbol} ${o.name ?? ""} ${o.how ?? ""} ${o.qty} 股 @ ${yuan(o.priceCents)}（${o.venue}）`);
  for (const f of out.fills) console.log(`成交 ${clockOf(f.at)} ${f.orderId} ${f.qty} 股 @ ${yuan(f.priceCents)}（${f.how}）`);
  for (const c of out.cancels) console.log(`撤单 ${clockOf(c.at)} ${c.orderId}：${c.why}`);
  for (const n of out.notPlaced) console.log(`没下单 ${clockOf(n.at)} ${n.symbol}：${n.why}`);
  for (const e of out.entries) console.log(`条目 ${e.entryId}${e.symbol ? ` ${e.symbol}` : ""}：${e.state ?? "-"}${e.why ? `（${e.why}）` : ""}`);
  if (args.out) {
    writeFileSync(args.out, `${JSON.stringify(out, null, 2)}\n`);
    console.log(`写到 ${args.out}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
