import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { book, instant, quoteLine } from "./fixtures/paper-books.mjs";
import { estimateTokens, parseArgs, planOnce, roundStart } from "../scripts/plan-once.mjs";

// plan-once's --dry only: no model is built and no source is asked (the tape gives the quotes).

const hashes = (dir) => new Map(readdirSync(dir).sort().map((name) => [name, createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")]));
const tapeLine = (at, books) => ({ v: 1, at: instant(at).toISOString(), ms: 40, symbols: books.map((b) => b.symbol), text: books.map(quoteLine).join("\n") });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "plan-once-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "workbench");
  const cache = join(root, "workbench-cache");
  mkdirSync(data);
  mkdirSync(cache);
  writeFileSync(join(data, "themes.json"), JSON.stringify({
    v: 1,
    themes: [{
      id: "travel", name: "旅游", description: "", universeNote: "", index: null,
      cores: [{ symbol: "sz000796", name: "凯撒旅业", role: "总龙" }], followers: [], reasonWords: ["旅游"],
    }],
  }));
  writeFileSync(join(data, "trades.jsonl"), "{\"owner\":\"real trades\"}\n");
  const tape = join(root, "tape.jsonl");
  const kaisa = (at, open) => book({ at, last: open, open, volume: 500_000, bids: [[open - 1, 10_000]], asks: [[open, 10_000]] });
  writeFileSync(tape, [tapeLine("09:25:03", [kaisa("09:25:03", 330)]), tapeLine("09:25:30", [kaisa("09:25:30", 330)]), tapeLine("09:40:00", [kaisa("09:40:00", 335)])]
    .map((line) => JSON.stringify(line)).join("\n"));
  return { root, data, cache, tape, work: join(root, "work") };
}

const argsOf = (f, extra = []) => parseArgs(["--data", f.data, "--cache", f.cache, "--date", "2026-12-21", "--round", "auction", "--work", f.work, "--tape", f.tape, ...extra]);

test("plan-once --dry builds the auction round's evidence on copies and says its size and tokens, with no model", async (t) => {
  const f = fixture(t);
  const before = { data: hashes(f.data), cache: hashes(f.cache) };
  const printed = [];
  const env = { LUNHUI_PLAN_MODEL: "on" }; // even switched on, --dry builds no model
  const out = await planOnce(argsOf(f, ["--dry"]), { print: (line) => printed.push(line), env });

  const evidence = JSON.parse(readFileSync(out.evidenceFile, "utf8"));
  assert.deepEqual([evidence.date, evidence.round, evidence.at], ["2026-12-21", "auction", "2026-12-21T09:25:35+08:00"]);
  assert.ok(out.sizing.bytes > 0 && out.sizing.ids > 0);
  assert.equal(out.sizing.readBytes.length, 2, "both tools' text");
  assert.ok(out.sizing.tokens.every((n) => n > 0));
  const said = printed.join("\n");
  assert.match(said, /证据 [\d.]+ KB（这一轮的预算 60\.0 KB）；编号 \d+ 个/);
  assert.match(said, /read_plan_evidence [\d.]+ KB、约 \d+ token；read_plan_rules [\d.]+ KB、约 \d+ token；合计/);
  assert.match(said, /交给副本账户的：2026-12-21 09:25:35 以前的 2 眼/);
  assert.match(said, /没调模型/);
  assert.match(said, /原目录里要读的文件跑前跑后一样/);

  // Copies only: the owner's trades are not copied, nothing is counted or run, the sources are as they were.
  const copied = readdirSync(join(f.work, "data"));
  assert.ok(copied.includes("themes.json"));
  assert.equal(copied.includes("trades.jsonl"), false, "the owner's real trades are never copied");
  assert.equal(existsSync(join(f.work, "data", "plan-model.json")), false);
  assert.equal(existsSync(join(f.work, "runs")), false);
  assert.deepEqual({ data: hashes(f.data), cache: hashes(f.cache) }, before);

  // A second round reuses the work directory as it is.
  const again = [];
  await planOnce(parseArgs(["--data", f.data, "--cache", f.cache, "--date", "2026-12-21", "--round", "midday", "--work", f.work, "--dry"]), { print: (line) => again.push(line), env });
  assert.match(again.join("\n"), /接着用上一次的工作目录/);
});

test("plan-once refuses what it cannot run on copies", async (t) => {
  const f = fixture(t);
  assert.throws(() => argsOf(f, ["--dry", "--yes"]), /只能选一个/);
  assert.throws(() => parseArgs(["--data", f.data, "--cache", f.cache, "--date", "2026-12-20", "--round", "pre", "--work", f.work]), /交易日/);
  assert.throws(() => parseArgs(["--data", f.data, "--cache", f.cache, "--date", "2026-12-21", "--round", "noon", "--work", f.work]), /--round/);
  await assert.rejects(planOnce(parseArgs(["--data", f.data, "--cache", f.cache, "--date", "2026-12-21", "--round", "pre", "--work", join(f.data, "w"), "--dry"]), { print: () => {} }), /重叠/);
  const underLive = join(homedir(), ".lunhui", "plan-once-test-never-made", "work");
  await assert.rejects(planOnce(parseArgs(["--data", f.data, "--cache", f.cache, "--date", "2026-12-21", "--round", "pre", "--work", underLive, "--dry"]), { print: () => {} }), /线上数据目录/);
  assert.equal(existsSync(dirname(underLive)), false, "nothing made under ~/.lunhui");
  writeFileSync(join(f.root, "other"), "x");
  await assert.rejects(planOnce(parseArgs(["--data", f.data, "--cache", f.cache, "--date", "2026-12-21", "--round", "pre", "--work", f.root, "--dry"]), { print: () => {} }), /重叠/);
});

test("the close round of Monday's plan starts Friday 20:30; tokens are estimated by script", () => {
  assert.deepEqual(roundStart("close", "2026-12-21"), { day: "2026-12-18", at: "2026-12-18T20:30:00+08:00" });
  assert.deepEqual(roundStart("auction", "2026-12-21"), { day: "2026-12-21", at: "2026-12-21T09:25:35+08:00" });
  assert.equal(estimateTokens("龙头"), 3);
  assert.equal(estimateTokens("abcdefg"), 2);
});
