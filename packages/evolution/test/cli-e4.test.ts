// E4 Task 13: the daily runner with the LLM proposer, and human proposals, through the real CLI process. No test makes a
// model request or needs a login. Both the subscription preflight and the worker are offline stubs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { canonicalJson } from "#data/hash.ts";
import { buildSplit, splitHash } from "#data/split.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { buildR1Candidate, rulerV1Hash } from "#evaluation/ruler-v1.ts";
import { STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { LedgerWriter, readSegments } from "#ledger/ledger.ts";
import type { LedgerRecord, Notice } from "#ledger/types.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { addendumHash, e3AddendumInitial, e4AddendumInitial } from "#evolution/config.ts";
import type { E4Addendum } from "#evolution/config.ts";
import {
  LLM_BUDGET, LLM_NO_PRICE, PROPOSER_NO_CREDENTIAL, PROPOSER_NO_RECORDING, PROPOSER_PIN, PROPOSER_PRESET_CHANGED, PROPOSER_TRIGGERED, PROPOSER_WORKER_REFUSED,
} from "#evolution/proposer.ts";
import { HUMAN_PROPOSAL } from "#evolution/step-day.ts";
import { writeStoreDir } from "../../data/test/helpers.ts";
import { BATCH, CALENDAR, FORWARD, GENESIS, ROWS, SECS, SPLIT_DAYS } from "./runner-fixture.ts";
import { stubCalls, writeProposerStub } from "./proposer-stub.ts";
import { PRESET_FILE_PATHS, presetFiles, presetHashOf } from "../../../apps/research-worker/lib/preset-hash.mjs";
import type { StubMode } from "./proposer-stub.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const LOGIN_STUB = new URL("./codex-login-stub.mjs", import.meta.url).href;
const root = mkdtempSync(join(tmpdir(), "evo-cli-e4-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
let n = 0;

const FAKE_KEY = "test-not-a-real-key";
const HISTORICAL_PRICES: E4Addendum["llm"]["prices"] = { "deepseek-flash": { inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.5 } };
const FRIDAY = FORWARD[3]!; // 2027-01-22, the last trading day of its ISO week
const TO_FRIDAY = FORWARD.slice(0, 4);

interface Env { store: string; worker: string; env: NodeJS.ProcessEnv }

function writeDays(store: string, upTo: IsoDate): void {
  const days: Record<IsoDate, DailyBar[]> = {};
  for (const r of ROWS) if (r.date <= upTo) (days[r.date] ??= []).push(r);
  writeStoreDir(store, { calendar: CALENDAR, securities: SECS, days });
}

/** A store up to the genesis day, signed rulers (r1-e4's llm section as given), the frozen batch and a stub worker. */
function setup(i: { llm?: Partial<E4Addendum["llm"]>; mode?: StubMode; drafts?: unknown[]; loggedIn?: boolean; presetRoot?: string; root?: string } = {}): Env {
  const dir = join(i.root ?? root, `case-${n++}`);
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
  env["OPENAI_API_KEY"] = env["CODEX_API_KEY"] = env["DEEPSEEK_API_KEY"] = FAKE_KEY;
  env["CODEX_HOME"] = join(dir, "desktop");
  env["HOME"] = dir;
  env["TEST_CODEX_LOGIN"] = i.loggedIn ? "yes" : "no";
  if (i.presetRoot !== undefined) env["LUNHUI_PRESET_ROOT"] = i.presetRoot;
  return { store, worker, env };
}

/** Every CLI invocation in this file: the key's value must never appear in what it prints. */
function cli(e: Env, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ["--import", LOGIN_STUB, CLI, args[0]!, "--store", e.store, ...args.slice(1)], { env: e.env, encoding: "utf8" });
  assert.ok(!r.stdout.includes(FAKE_KEY) && !r.stderr.includes(FAKE_KEY), `the key was printed by ${args.join(" ")}`);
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
const runCalls = (e: Env) => stubCalls(e.worker);
const pins = (e: Env) => notices(readSegments(segDir(e)).records, PROPOSER_PIN).map((n) => JSON.parse(n.text) as { presetHash: string; requestedModel: string; by: string; effectiveFrom: string });
const recordingDirs = (e: Env): string[] => (existsSync(llmDir(e)) ? readdirSync(llmDir(e)).filter((f) => /^[0-9a-f]{64}$/.test(f)) : []);

test("Review Focus 4: without a login or a recording the runner completes and records a notice", () => {
  const e = setup();
  const segs = runDays(e, TO_FRIDAY);
  const friday = segs.get(FRIDAY)!;
  const trig = notices(friday, PROPOSER_TRIGGERED), none = notices(friday, PROPOSER_NO_RECORDING);
  assert.equal(trig.length, 1);
  assert.ok((JSON.parse(trig[0]!.text) as { triggers: string[] }).triggers.includes("WEEKLY"));
  assert.equal(none.length, 1);
  assert.match(none[0]!.text, /^[0-9a-f]{64}$/);
  // No refusal notice without --live-proposer, and no subprocess at all: the preset hash is computed in-process.
  for (const code of [PROPOSER_NO_CREDENTIAL, LLM_BUDGET, LLM_NO_PRICE, PROPOSER_WORKER_REFUSED]) assert.equal(notices([...segs.values()].flat(), code).length, 0);
  assert.deepEqual(stubCalls(e.worker), []);
  assert.deepEqual(recordingDirs(e), []);
  // The pin is on the ledger, written by the first daily (effective its day), with the worker's own preset hash.
  assert.deepEqual(pins(e), [{ presetHash: presetHashOf(), requestedModel: "gpt-6.3-astra", by: "daily", effectiveFrom: FORWARD[0]! }]);
  assert.equal(existsSync(join(llmDir(e), "pin.json")), false);
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
  // The pin binds the namespace's model: another --model is refused before anything is written.
  writeDays(e.store, FORWARD[4]!);
  const other = cli(e, "daily", "--date", FORWARD[4]!, "--model", "deepseek-v4-pro");
  assert.equal(other.status, 1);
  assert.match(other.stderr, /pinned to model gpt-6\.3-astra.*repin/);
  assert.equal(existsSync(join(segDir(e), `${FORWARD[4]!}.jsonl`)), false);
});

test("live proposer is refused without a login and over budget", () => {
  // No login: every trigger day records PROPOSER_NO_CREDENTIAL after PROPOSER_NO_RECORDING, and no run starts.
  const loggedOutCase = setup({ llm: { prices: HISTORICAL_PRICES } });
  const a = [...runDays(loggedOutCase, TO_FRIDAY, "--live-proposer").values()].flat();
  const refusedA = notices(a, PROPOSER_NO_CREDENTIAL);
  assert.ok(refusedA.length >= 1);
  assert.equal(notices(a, PROPOSER_TRIGGERED).length, refusedA.length);
  assert.deepEqual(refusedA.map((x) => x.text), notices(a, PROPOSER_NO_RECORDING).map((x) => x.text), "the refusal names the input hash");
  assert.deepEqual(runCalls(loggedOutCase), []);
  assert.equal(cli(loggedOutCase, "verify").stdout.trim(), "ok", "verify reads the refusal back from the segment");

  // A signed zero budget still disables the proposer, even on a subscription.
  const over = setup({ llm: { prices: HISTORICAL_PRICES, dailyBudgetCny: 0 }, loggedIn: true });
  const b = [...runDays(over, TO_FRIDAY, "--live-proposer").values()].flat();
  assert.ok(notices(b, LLM_BUDGET).length >= 1);
  assert.equal(notices(b, PROPOSER_NO_CREDENTIAL).length, 0);
  assert.deepEqual(runCalls(over), []);
  assert.deepEqual(recordingDirs(over), []);
  assert.equal(cli(over, "verify").stdout.trim(), "ok");

  // The subscription has zero incremental API spend even with an empty signed table.
  const subscription = setup({ loggedIn: true });
  const c = [...runDays(subscription, TO_FRIDAY, "--live-proposer").values()].flat();
  assert.equal(notices(c, LLM_NO_PRICE).length, 0);
  assert.ok(c.some((r) => r.type === "LlmRunRecorded" && r.payload.costCny === 0));
  assert.equal(cli(subscription, "verify").stdout.trim(), "ok");
  assert.equal(cli(subscription, "repin", "--model", "deepseek-flash", "--by", "test").status, 1);
});

test("live proposer: capture, run and record before the segment; verify re-reads the recording without a login", () => {
  const draft = {
    scope: "playbook:R05-D-a", operator: "playbook_activate", diff: { status: { from: "shadow", to: "active" } },
    hypothesis: { text: "activate R05", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: ["P0001"] },
  };
  const e = setup({ llm: { prices: HISTORICAL_PRICES }, loggedIn: true, drafts: [draft] });
  const segs = runDays(e, TO_FRIDAY, "--live-proposer");
  const all = [...segs.values()].flat();
  const runs = all.flatMap((r) => (r.type === "LlmRunRecorded" ? [r.payload] : []));
  assert.ok(runs.length >= 1);
  // One worker run per recorded run, with no desktop configuration or API credentials.
  const calls = runCalls(e);
  assert.equal(calls.length, runs.length);
  for (const c of calls) {
    assert.ok(c.env.includes("HOME"));
    // (macOS adds __CF_USER_TEXT_ENCODING to every process.)
    assert.deepEqual(c.env.filter((k) => !["PATH", "LANG", "HOME", "__CF_USER_TEXT_ENCODING"].includes(k)), [], c.env.join(","));
    assert.deepEqual(c.argv.filter((x) => x.startsWith("--")), ["--input", "--run-dir", "--model"]);
  }
  for (const run of runs) {
    // The three recording files include actual token counts and zero incremental API spend.
    assert.equal(run.recording, `llm/${run.inputHash}`);
    assert.deepEqual(readdirSync(join(llmDir(e), run.inputHash)).sort(), ["drafts.json", "input.json", "run.json"]);
    assert.equal(run.costCny, 0);
    assert.equal(run.usage.inputTokens, 1000);
    assert.deepEqual([run.presetHash, run.requestedModel], [presetHashOf(), "gpt-6.3-astra"]);
    const stored = JSON.parse(readFileSync(join(llmDir(e), run.inputHash, "run.json"), "utf8")) as { costCny: number };
    assert.equal(stored.costCny, run.costCny);
  }
  // The run's draft went through G0 the same day.
  const sub = all.find((r) => r.type === "ProposalSubmitted" && r.payload.proposal.source === "LLM");
  assert.ok(sub?.type === "ProposalSubmitted");
  assert.ok(all.some((r) => r.type === "GateVerdict" && r.payload.gate === "G0" && r.payload.proposalId === sub.payload.proposal.proposalId));
  // The run directory stays outside the recordings (no login files are copied).
  assert.ok(!JSON.stringify(readdirSync(llmDir(e), { recursive: true })).includes("auth.json"));

  // Same-date idempotency: no new run, no change.
  const again = cli(e, "daily", "--date", FRIDAY, "--live-proposer");
  assert.match(again.stdout, /already processed/);
  assert.equal(runCalls(e).length, calls.length);
  // Verify reproduces every segment from the recordings alone, with or without a login.
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
  const loggedOut = { ...e, env: { ...e.env } };
  loggedOut.env["TEST_CODEX_LOGIN"] = "no";
  assert.equal(cli(loggedOut, "verify").stdout.trim(), "ok");
  assert.equal(runCalls(e).length, calls.length, "verify never starts the worker");
  // A recording removed after the fact is a clear verify error.
  rmSync(join(llmDir(e), runs[0]!.inputHash), { recursive: true });
  const broken = cli(e, "verify");
  assert.equal(broken.status, 2);
  assert.match(broken.stderr, /LLM_RECORDING/);
});

test("a worker that refuses (exit 2) stores nothing and the day records PROPOSER_WORKER_REFUSED", () => {
  const e = setup({ llm: { prices: HISTORICAL_PRICES }, loggedIn: true, mode: "refuse" });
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

  // Final review I3: without a signed r1-e5 an agent-scope draft is refused up front (no manual segment is written).
  const agentDraft = join(dir, "agent.json");
  writeFileSync(agentDraft, JSON.stringify({
    scope: "agent", operator: "agent_patch", diff: { config: { model: "deepseek-flash" } },
    hypothesis: { text: "a reviewer helps", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] },
  }));
  const before = readSegments(segDir(e)).records.length;
  const a = cli(e, "propose", "--file", agentDraft, "--by", "tester");
  assert.equal(a.status, 1);
  assert.match(a.stderr, /agent-scope proposal needs the signed r1-e5/);
  assert.equal(readSegments(segDir(e)).records.length, before);
});

test("a worker that crashes with no files: the day is still written with PROPOSER_WORKER_REFUSED; a retry that day is LLM_BUDGET without a spawn", () => {
  const e = setup({ llm: { prices: HISTORICAL_PRICES }, loggedIn: true, mode: "crash" });
  const segs = runDays(e, TO_FRIDAY, "--live-proposer");
  const all = [...segs.values()].flat();
  const refused = notices(all, PROPOSER_WORKER_REFUSED);
  assert.ok(refused.length >= 1);
  assert.equal(runCalls(e).length, refused.length);
  assert.deepEqual(recordingDirs(e), []);
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
  // The daily process dies after the worker ran but before its segment: simulate by removing the last day's segment and
  // running the same day again. The earlier attempt's trace in llm-runs makes the retry refuse (spend unknown).
  const lastDay = [...segs.keys()].filter((d) => notices(segs.get(d)!, PROPOSER_WORKER_REFUSED).length > 0).at(-1)!;
  assert.equal(lastDay, FRIDAY, "the refused run was on the last day run");
  rmSync(join(segDir(e), `${FRIDAY}.jsonl`));
  const before = runCalls(e).length;
  const again = cli(e, "daily", "--date", FRIDAY, "--live-proposer");
  assert.equal(again.status, 0, again.stderr);
  assert.equal(runCalls(e).length, before, "no second spawn that day");
  const retry = bySegment(e).get(FRIDAY)!;
  assert.equal(notices(retry, LLM_BUDGET).length, 1);
  assert.equal(notices(retry, PROPOSER_WORKER_REFUSED).length, 0);
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
});

test("repin: a changed preset refuses live runs until re-pinned; later days use the new pin and earlier recordings still verify, without any pin file", () => {
  // A copy of the preset files, so the test can change one (the real ones are never touched).
  const presetRoot = join(root, `preset-${n++}`);
  for (const [, rel] of PRESET_FILE_PATHS) {
    mkdirSync(join(presetRoot, rel, ".."), { recursive: true });
    writeFileSync(join(presetRoot, rel), readFileSync(join(fileURLToPath(new URL("../../../", import.meta.url)), rel)));
  }
  const draft = {
    scope: "playbook:R05-D-a", operator: "playbook_activate", diff: { status: { from: "shadow", to: "active" } },
    hypothesis: { text: "activate R05", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: [] },
  };
  const e = setup({ llm: { prices: HISTORICAL_PRICES }, loggedIn: true, drafts: [draft], presetRoot });
  runDays(e, TO_FRIDAY, "--live-proposer");
  const first = presetHashOf(presetFiles(presetRoot));
  const runsBefore = readSegments(segDir(e)).records.filter((r) => r.type === "LlmRunRecorded").length;
  assert.ok(runsBefore >= 1);

  // Edit a preset file without re-pinning: the next trigger day (the weekly 2027-01-29) refuses with a clear code.
  const patch = join(presetRoot, PRESET_FILE_PATHS[0]![1]);
  writeFileSync(patch, `${readFileSync(patch, "utf8")}\n# edited\n`);
  const spawned = runCalls(e).length;
  for (const d of FORWARD.slice(4, 9)) {
    writeDays(e.store, d);
    assert.equal(cli(e, "daily", "--date", d, "--live-proposer").status, 0);
  }
  const mid = readSegments(segDir(e)).records;
  assert.ok(notices(mid, PROPOSER_PRESET_CHANGED).length >= 1);
  assert.equal(runCalls(e).length, spawned, "no worker started on a changed preset");

  // repin: effective the next trading day; later runs carry the new preset hash.
  assert.equal(cli(e, "repin").status, 1, "--by is required");
  const rp = cli(e, "repin", "--by", "tester");
  assert.equal(rp.status, 0, rp.stderr);
  const second = presetHashOf(presetFiles(presetRoot));
  assert.notEqual(second, first);
  assert.deepEqual(pins(e).map((p) => [p.presetHash, p.by, p.effectiveFrom]), [[first, "daily", FORWARD[0]!], [second, "tester", FORWARD[9]!]]);
  for (const d of FORWARD.slice(9, 14)) {
    writeDays(e.store, d);
    assert.equal(cli(e, "daily", "--date", d, "--live-proposer").status, 0);
  }
  const runs = readSegments(segDir(e)).records.flatMap((r) => (r.type === "LlmRunRecorded" ? [r.payload] : []));
  assert.ok(runs.length > runsBefore, "a run under the new pin");
  for (const r of runs) assert.equal(r.presetHash, r.date >= FORWARD[9]! ? second : first);
  // verify reads only the ledger's pins and the recordings: no pin file exists anywhere.
  assert.ok(!JSON.stringify(readdirSync(join(e.store, "evolution"), { recursive: true })).includes("pin.json"));
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
});

test("a legacy proposer pin can only be migrated by repin and continues to verify on its original days", () => {
  const e = setup({ llm: { prices: HISTORICAL_PRICES }, loggedIn: true });
  assert.equal(cli(e, "init", "--batch", BATCH.batchId, "--date", GENESIS).status, 0);
  const last = readSegments(segDir(e)).records.at(-1)!;
  const writer = LedgerWriter.create(join(segDir(e), `${GENESIS}.manual-1.jsonl`), { prevHash: last.hash, firstSeq: last.seq + 1 });
  const previous = { by: "legacy", presetHash: "a".repeat(64), requestedModel: "deepseek-flash", effectiveFrom: FORWARD[0]! };
  writer.append({ type: "Notice", payload: { date: GENESIS, level: "INFO", code: PROPOSER_PIN, text: canonicalJson(previous) } });
  writer.commit();
  for (const date of TO_FRIDAY) {
    writeDays(e.store, date);
    assert.equal(cli(e, "daily", "--date", date, "--live-proposer").status, 0);
  }
  assert.deepEqual(runCalls(e), []);
  assert.ok(notices(readSegments(segDir(e)).records, PROPOSER_PRESET_CHANGED).length > 0);
  assert.equal(cli(e, "repin", "--by", "tester").status, 0);
  assert.deepEqual(pins(e), [previous, { by: "tester", presetHash: presetHashOf(), requestedModel: "gpt-6.3-astra", effectiveFrom: FORWARD[4]! }]);
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
});

test("--live-proposer refuses a store inside a git work tree (llm-runs keeps model prose); a plain daily runs there", () => {
  const repo = join(root, `repo-${n++}`);
  mkdirSync(join(repo, ".git"), { recursive: true });
  const e = setup({ llm: { prices: HISTORICAL_PRICES }, loggedIn: true, root: repo });
  const init = cli(e, "init", "--batch", BATCH.batchId, "--date", GENESIS);
  assert.equal(init.status, 0, init.stderr);
  writeDays(e.store, FORWARD[0]!);
  const live = cli(e, "daily", "--date", FORWARD[0]!, "--live-proposer");
  assert.equal(live.status, 1);
  assert.match(live.stderr, /git work tree/);
  assert.equal(existsSync(join(segDir(e), `${FORWARD[0]!}.jsonl`)), false);
  assert.equal(cli(e, "daily", "--date", FORWARD[0]!).status, 0);
  assert.deepEqual(runCalls(e), []);
});

test("verify rejects a forged PROPOSER_PIN manual segment whose effectiveFrom is not after its date", () => {
  const e = setup();
  runDays(e, FORWARD.slice(0, 2));
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
  const { records } = readSegments(segDir(e));
  const last = records.at(-1)!, day = FORWARD[1]!;
  for (const effectiveFrom of [day, FORWARD[0]!]) {
    const forged = join(segDir(e), `${day}.manual-1.jsonl`);
    const w = LedgerWriter.create(forged, { prevHash: last.hash, firstSeq: last.seq + 1 });
    w.append({ type: "Notice", payload: { date: day, level: "INFO", code: PROPOSER_PIN, text: canonicalJson({ by: "forger", effectiveFrom, presetHash: "a".repeat(64), requestedModel: "gpt-6.3-astra" }) } });
    w.commit();
    const v = cli(e, "verify");
    assert.equal(v.status, 2, `effectiveFrom ${effectiveFrom}`);
    assert.match(v.stderr, new RegExp(`mismatch ${day} \\(CHAIN\\)`));
    rmSync(forged);
  }
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
});
