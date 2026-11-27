// E4 Task 13: the daily runner with the LLM proposer, and human proposals, through the real CLI process. No test makes a
// model request or needs a key: the worker is a stub script (proposer-stub.ts) and DEEPSEEK_API_KEY is absent or fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { buildSplit, splitHash } from "#data/split.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { buildR1Candidate, rulerV1Hash } from "#evaluation/ruler-v1.ts";
import { STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { readSegments } from "#ledger/ledger.ts";
import type { LedgerRecord, Notice } from "#ledger/types.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { addendumHash, e3AddendumInitial, e4AddendumInitial } from "#evolution/config.ts";
import type { E4Addendum } from "#evolution/config.ts";
import { costOf } from "#evolution/llm-budget.ts";
import { LLM_BUDGET, LLM_NO_PRICE, PROPOSER_NO_CREDENTIAL, PROPOSER_NO_RECORDING, PROPOSER_TRIGGERED, PROPOSER_WORKER_REFUSED } from "#evolution/proposer.ts";
import { HUMAN_PROPOSAL } from "#evolution/step-day.ts";
import { writeStoreDir } from "../../data/test/helpers.ts";
import { BATCH, CALENDAR, FORWARD, GENESIS, ROWS, SECS, SPLIT_DAYS } from "./runner-fixture.ts";
import { STUB_PRESET, stubCalls, writeProposerStub } from "./proposer-stub.ts";
import type { StubMode } from "./proposer-stub.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "evo-cli-e4-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
let n = 0;

const FAKE_KEY = "test-not-a-real-key";
const PRICED: E4Addendum["llm"]["prices"] = { "deepseek-flash": { inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.5 } };
const FRIDAY = FORWARD[3]!; // 2027-01-22, the last trading day of its ISO week
const TO_FRIDAY = FORWARD.slice(0, 4);

interface Env { store: string; worker: string; env: NodeJS.ProcessEnv }

function writeDays(store: string, upTo: IsoDate): void {
  const days: Record<IsoDate, DailyBar[]> = {};
  for (const r of ROWS) if (r.date <= upTo) (days[r.date] ??= []).push(r);
  writeStoreDir(store, { calendar: CALENDAR, securities: SECS, days });
}

/** A store up to the genesis day, signed rulers (r1-e4's llm section as given), the frozen batch and a stub worker. */
function setup(i: { llm?: Partial<E4Addendum["llm"]>; mode?: StubMode; drafts?: unknown[]; key?: string } = {}): Env {
  const dir = join(root, `case-${n++}`);
  const store = join(dir, "store"), rulers = join(dir, "rulers"), pb = join(dir, "playbooks"), worker = join(dir, "worker");
  mkdirSync(rulers, { recursive: true });
  mkdirSync(pb, { recursive: true });
  writeDays(store, GENESIS);
  const r1 = buildR1Candidate({
    base: RULER_R0_DRAFT, stats: STATS_R1_INITIAL, certification: { certified: true, split_hash: splitHash(RULER_R0_DRAFT.split) }, calibrationReport: "test",
  });
  const h = rulerV1Hash(r1), add = e3AddendumInitial(h), base4 = e4AddendumInitial(addendumHash(add));
  const add4: E4Addendum = { ...base4, llm: { ...base4.llm, ...i.llm } };
  const w = (d: string, name: string, v: unknown) => writeFileSync(join(d, name), JSON.stringify(v));
  w(rulers, "r1.json", r1);
  w(rulers, "r1.signature.json", { ruler: "r1", rulerHash: h, signedBy: "test-signer", signedOn: "2027-01-01" });
  w(rulers, "r1-e3.json", add);
  w(rulers, "r1-e3.signature.json", { addendum: "r1-e3", addendumHash: addendumHash(add), parentRulerHash: h, signedBy: "test-signer", signedOn: "2027-01-01" });
  w(rulers, "r1-e4.json", add4);
  w(rulers, "r1-e4.signature.json", { addendum: "r1-e4", addendumHash: addendumHash(add4), parentAddendumHash: addendumHash(add), signedBy: "test-signer", signedOn: "2027-01-01" });
  w(pb, `${BATCH.batchId}.json`, BATCH);
  w(pb, `${BATCH.batchId}.lock.json`, makeLock(buildRegistry(BATCH), stateRulesVersion(STATE_RULES_V1), "tester", GENESIS));
  const env: NodeJS.ProcessEnv = { ...process.env, LUNHUI_RULERS_DIR: rulers, LUNHUI_PLAYBOOK_DIR: pb, LUNHUI_PROPOSER_CLI: writeProposerStub(worker, i.mode ?? "ok", i.drafts) };
  delete env["DEEPSEEK_API_KEY"];
  if (i.key !== undefined) env["DEEPSEEK_API_KEY"] = i.key;
  return { store, worker, env };
}

function cli(e: Env, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [CLI, args[0]!, "--store", e.store, ...args.slice(1)], { env: e.env, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const segDir = (e: Env) => join(e.store, "evolution", "main", "segments");
const llmDir = (e: Env) => join(e.store, "evolution", "main", "llm");

/** init, then daily on each day of `days` (each must exit 0); returns the records of every segment by date. */
function runDays(e: Env, days: readonly IsoDate[], ...dailyArgs: string[]): Map<IsoDate, LedgerRecord[]> {
  const init = cli(e, "init", "--batch", BATCH.batchId, "--date", GENESIS);
  assert.equal(init.status, 0, init.stderr);
  for (const d of days) {
    writeDays(e.store, d);
    const r = cli(e, "daily", "--date", d, ...dailyArgs);
    assert.equal(r.status, 0, `${d}: ${r.stderr}`);
  }
  return bySegment(e);
}

function bySegment(e: Env): Map<IsoDate, LedgerRecord[]> {
  const { records } = readSegments(segDir(e));
  const out = new Map<IsoDate, LedgerRecord[]>();
  let day: IsoDate | null = null;
  for (const r of records) {
    if (r.type === "SegmentStarted") day = r.payload.date;
    if (day !== null) (out.get(day) ?? out.set(day, []).get(day)!).push(r);
  }
  return out;
}

const notices = (recs: readonly LedgerRecord[], code: string): Notice[] => recs.flatMap((r) => (r.type === "Notice" && r.payload.code === code ? [r.payload] : []));
const runCalls = (e: Env) => stubCalls(e.worker).filter((c) => c.argv[0] !== "--preset-hash");
const recordingDirs = (e: Env): string[] => (existsSync(llmDir(e)) ? readdirSync(llmDir(e)).filter((f) => /^[0-9a-f]{64}$/.test(f)) : []);

test("Review Focus 4: without a key or a recording the runner completes and records a notice", () => {
  const e = setup();
  const segs = runDays(e, TO_FRIDAY);
  const friday = segs.get(FRIDAY)!;
  const trig = notices(friday, PROPOSER_TRIGGERED), none = notices(friday, PROPOSER_NO_RECORDING);
  assert.equal(trig.length, 1);
  assert.ok((JSON.parse(trig[0]!.text) as { triggers: string[] }).triggers.includes("WEEKLY"));
  assert.equal(none.length, 1);
  assert.match(none[0]!.text, /^[0-9a-f]{64}$/);
  // No refusal notice without --live-proposer, and no worker run: the stub was only asked for the preset hash, once.
  for (const code of [PROPOSER_NO_CREDENTIAL, LLM_BUDGET, LLM_NO_PRICE, PROPOSER_WORKER_REFUSED]) assert.equal(notices([...segs.values()].flat(), code).length, 0);
  assert.deepEqual(stubCalls(e.worker).map((c) => c.argv), [["--preset-hash"]]);
  assert.deepEqual(recordingDirs(e), []);
  assert.deepEqual(JSON.parse(readFileSync(join(llmDir(e), "pin.json"), "utf8")), { presetHash: STUB_PRESET, requestedModel: "deepseek-flash" });
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
  // The pin binds the namespace's model: another --model is refused before anything is written.
  writeDays(e.store, FORWARD[4]!);
  const other = cli(e, "daily", "--date", FORWARD[4]!, "--model", "deepseek-v4-pro");
  assert.equal(other.status, 1);
  assert.match(other.stderr, /pinned to model deepseek-flash/);
  assert.equal(existsSync(join(segDir(e), `${FORWARD[4]!}.jsonl`)), false);
});

test("live proposer is refused without a key and over budget", () => {
  // No key: every trigger day records PROPOSER_NO_CREDENTIAL after PROPOSER_NO_RECORDING, and no run starts.
  const noKey = setup({ llm: { prices: PRICED } });
  const a = [...runDays(noKey, TO_FRIDAY, "--live-proposer").values()].flat();
  const refusedA = notices(a, PROPOSER_NO_CREDENTIAL);
  assert.ok(refusedA.length >= 1);
  assert.equal(notices(a, PROPOSER_TRIGGERED).length, refusedA.length);
  assert.deepEqual(refusedA.map((x) => x.text), notices(a, PROPOSER_NO_RECORDING).map((x) => x.text), "the refusal names the input hash");
  assert.deepEqual(runCalls(noKey), []);
  assert.equal(cli(noKey, "verify").stdout.trim(), "ok", "verify reads the refusal back from the segment");

  // Over budget: a key, a price, and a daily budget the run's ceiling exceeds.
  const over = setup({ llm: { prices: PRICED, dailyBudgetCny: 0 }, key: FAKE_KEY });
  const b = [...runDays(over, TO_FRIDAY, "--live-proposer").values()].flat();
  assert.ok(notices(b, LLM_BUDGET).length >= 1);
  assert.equal(notices(b, PROPOSER_NO_CREDENTIAL).length, 0);
  assert.deepEqual(runCalls(over), []);
  assert.deepEqual(recordingDirs(over), []);
  assert.equal(cli(over, "verify").stdout.trim(), "ok");

  // An empty price table (the signed default until prices are filled in) refuses explicitly.
  const unpriced = setup({ key: FAKE_KEY });
  const c = [...runDays(unpriced, TO_FRIDAY, "--live-proposer").values()].flat();
  assert.ok(notices(c, LLM_NO_PRICE).length >= 1);
  assert.deepEqual(runCalls(unpriced), []);
  assert.equal(cli(unpriced, "verify").stdout.trim(), "ok");
});

test("live proposer: capture, run and record before the segment; verify re-reads the recording without a key", () => {
  const draft = {
    scope: "playbook:R05-D-a", operator: "playbook_activate", diff: { status: { from: "shadow", to: "active" } },
    hypothesis: { text: "activate R05", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: ["P0001"] },
  };
  const e = setup({ llm: { prices: PRICED }, key: FAKE_KEY, drafts: [draft] });
  const segs = runDays(e, TO_FRIDAY, "--live-proposer");
  const all = [...segs.values()].flat();
  const runs = all.flatMap((r) => (r.type === "LlmRunRecorded" ? [r.payload] : []));
  assert.ok(runs.length >= 1);
  // One worker run per recorded run, each with the key and nothing but PATH/LANG besides.
  const calls = runCalls(e);
  assert.equal(calls.length, runs.length);
  for (const c of calls) {
    assert.equal(c.key, FAKE_KEY);
    // (macOS adds __CF_USER_TEXT_ENCODING to every process.)
    assert.deepEqual(c.env.filter((k) => !["PATH", "LANG", "DEEPSEEK_API_KEY", "__CF_USER_TEXT_ENCODING"].includes(k)), [], c.env.join(","));
    assert.deepEqual(c.argv.filter((x) => x.startsWith("--")), ["--input", "--run-dir", "--model"]);
  }
  for (const run of runs) {
    // The recording holds exactly the three files; costCny is filled from the signed price because the usage is complete.
    assert.equal(run.recording, `llm/${run.inputHash}`);
    assert.deepEqual(readdirSync(join(llmDir(e), run.inputHash)).sort(), ["drafts.json", "input.json", "run.json"]);
    assert.equal(run.costCny, costOf({ inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, reasoningTokens: 0 }, "deepseek-flash", PRICED));
    assert.deepEqual([run.presetHash, run.requestedModel], [STUB_PRESET, "deepseek-flash"]);
    const stored = JSON.parse(readFileSync(join(llmDir(e), run.inputHash, "run.json"), "utf8")) as { costCny: number };
    assert.equal(stored.costCny, run.costCny);
  }
  // The run's draft went through G0 the same day.
  const sub = all.find((r) => r.type === "ProposalSubmitted" && r.payload.proposal.source === "LLM");
  assert.ok(sub?.type === "ProposalSubmitted");
  assert.ok(all.some((r) => r.type === "GateVerdict" && r.payload.gate === "G0" && r.payload.proposalId === sub.payload.proposal.proposalId));
  // The run directory stays outside the recordings (its dsh-home is never copied).
  assert.ok(!JSON.stringify(readdirSync(llmDir(e), { recursive: true })).includes("dsh-home"));

  // Same-date idempotency: no new run, no change.
  const again = cli(e, "daily", "--date", FRIDAY, "--live-proposer");
  assert.match(again.stdout, /already processed/);
  assert.equal(runCalls(e).length, calls.length);
  // Verify reproduces every segment from the recordings alone, with or without a key.
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
  const keyless = { ...e, env: { ...e.env } };
  delete keyless.env["DEEPSEEK_API_KEY"];
  assert.equal(cli(keyless, "verify").stdout.trim(), "ok");
  assert.equal(runCalls(e).length, calls.length, "verify never starts the worker");
  // A recording removed after the fact is a clear verify error.
  rmSync(join(llmDir(e), runs[0]!.inputHash), { recursive: true });
  const broken = cli(e, "verify");
  assert.equal(broken.status, 2);
  assert.match(broken.stderr, /LLM_RECORDING/);
});

test("a worker that refuses (exit 2) stores nothing and the day records PROPOSER_WORKER_REFUSED", () => {
  const e = setup({ llm: { prices: PRICED }, key: FAKE_KEY, mode: "refuse" });
  const all = [...runDays(e, TO_FRIDAY, "--live-proposer").values()].flat();
  const refused = notices(all, PROPOSER_WORKER_REFUSED);
  assert.ok(refused.length >= 1);
  assert.equal(runCalls(e).length, refused.length);
  assert.deepEqual(recordingDirs(e), []);
  assert.ok(!all.some((r) => r.type === "LlmRunRecorded"));
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
});

test("propose: a human draft becomes a manual segment before the next day's segment, which judges it at G0; verify accepts it", () => {
  const e = setup();
  runDays(e, FORWARD.slice(0, 2));
  const dir = join(root, `drafts-${n++}`);
  mkdirSync(dir, { recursive: true });
  const draftPath = join(dir, "draft.json");
  writeFileSync(draftPath, JSON.stringify({
    scope: "playbook:R05-D-a", operator: "exit_policy_patch", diff: { exit: { maxHoldDays: 1 } },
    hypothesis: { text: "a one-day hold is better", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] },
  }));
  assert.equal(cli(e, "propose", "--file", draftPath).status, 1, "--by is required");
  const r = cli(e, "propose", "--file", draftPath, "--by", "tester");
  assert.equal(r.status, 0, r.stderr);
  const res = JSON.parse(r.stdout) as { segment: string; proposalId: string; submittedOn: string; channel: string };
  assert.ok(res.segment.endsWith(`${FORWARD[1]!}.manual-1.jsonl`));
  assert.deepEqual([res.submittedOn, res.channel], [FORWARD[2]!, "NO_REPLAY"]);
  assert.equal(cli(e, "propose", "--file", draftPath, "--by", "tester").status, 1, "the same proposal twice is refused");
  const { records } = readSegments(segDir(e));
  const human = records.slice(-2);
  assert.ok(human[0]!.type === "Notice" && human[0]!.payload.code === HUMAN_PROPOSAL);
  assert.deepEqual(JSON.parse(human[0]!.type === "Notice" ? human[0]!.payload.text : "{}"), { by: "tester", proposalId: res.proposalId });
  assert.ok(human[1]!.type === "ProposalSubmitted" && human[1]!.payload.proposal.source === "HUMAN");

  writeDays(e.store, FORWARD[2]!);
  const d = cli(e, "daily", "--date", FORWARD[2]!);
  assert.equal(d.status, 0, d.stderr);
  const g0 = (JSON.parse(d.stdout) as { verdicts: { proposalId: string; gate: string; outcome: string }[] }).verdicts.find((v) => v.proposalId === res.proposalId);
  assert.ok(g0 !== undefined && g0.gate === "G0", d.stdout);
  assert.equal(cli(e, "verify").stdout.trim(), "ok");

  // A draft naming a hidden-role date is refused (it would make every later proposer view refuse to run).
  const hidden = join(dir, "hidden.json");
  const split = buildSplit(SPLIT_DAYS, RULER_R0_DRAFT.split);
  const valDay = SPLIT_DAYS.find((x) => split.roleOf(x) === "VAL")!;
  writeFileSync(hidden, JSON.stringify({
    scope: "playbook:R06-D-b", operator: "exit_policy_patch", diff: { exit: { maxHoldDays: 2 } },
    hypothesis: { text: `it worked around ${valDay}`, direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] },
  }));
  const h = cli(e, "propose", "--file", hidden, "--by", "tester");
  assert.equal(h.status, 1);
  assert.match(h.stderr, /HIDDEN_DATE/);
});
