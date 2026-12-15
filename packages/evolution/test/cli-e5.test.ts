// E5 Task 7: `daily [--live-agent]` with the agent phase, through the real CLI process. No test makes a model request or
// needs a login. The reviewer and the subscription preflight are offline stubs. Tests switch the agent layer on by
// rewriting the genesis segment. The separate agent-gates.test.ts covers promotion through the gates.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { splitHash } from "#data/split.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { buildR1Candidate, rulerV1Hash } from "#evaluation/ruler-v1.ts";
import { STATS_R1_INITIAL } from "#evaluation/stats-config.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import { LedgerWriter, readLedger, readSegments } from "#ledger/ledger.ts";
import type { AgentConfig, LedgerEvent, LedgerRecord, Notice } from "#ledger/types.ts";
import { makeLock } from "#playbooks/freeze.ts";
import { buildRegistry } from "#playbooks/registry.ts";
import { REVIEWER_TOOLS, agentConfigHash } from "#evolution/agent-config.ts";
import { AGENT_UNAVAILABLE } from "#evolution/agent-phase.ts";
import { addendumHash, e3AddendumInitial, e4AddendumInitial, e5AddendumInitial } from "#evolution/config.ts";
import type { E4Addendum } from "#evolution/config.ts";
import { PROPOSER_PIN } from "#evolution/proposer.ts";
import { AGENT_ARCHIVE_REVIEWS, AWAITING_RECORDINGS } from "#evolution/agent-gates.ts";
import { writeProposerStub } from "./proposer-stub.ts";
import { genesisVersion } from "#evolution/versions.ts";
import { writeStoreDir } from "../../data/test/helpers.ts";
import { BATCH, CALENDAR, FORWARD, GENESIS, ROWS, SECS } from "./runner-fixture.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const LOGIN_STUB = new URL("./codex-login-stub.mjs", import.meta.url).href;
const HASH_TS = pathToFileURL(fileURLToPath(new URL("../../data/src/hash.ts", import.meta.url))).href;
const PRESET_MJS = pathToFileURL(fileURLToPath(new URL("../../../apps/research-worker/lib/preset-hash.mjs", import.meta.url))).href;
const root = mkdtempSync(join(tmpdir(), "evo-cli-e5-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
let n = 0;

const FAKE_KEY = "test-not-a-real-key";
const HISTORICAL_PRICES: E4Addendum["llm"]["prices"] = { "deepseek-flash": { inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.5 } };
const CFG_A: AgentConfig = {
  schema: "agent-config/1", systemPrompt: "Review the given signals only.", sections: [{ id: "role", text: "Confirm or veto each signal." }],
  tools: [...REVIEWER_TOOLS], requestedModel: "gpt-6.3-astra", modelCutoff: null, reasoningEffort: "ultra", maxSteps: 4, maxToolCalls: 6,
};
const A = agentConfigHash(CFG_A);
const T = FORWARD[10]!; // the first day of this world whose review batch is not empty
const TO_T = FORWARD.slice(0, 11);

type ReviewerMode = "ok" | "crash" | "refuse" | "wrong-preset" | "diagnostic" | "veto-echo";

/**
 * A stand-in for apps/research-worker/reviewer/cli.mjs (same arguments, files and exit codes; no Codex, no model, no
 * network). `ok`: confirms every signal, run.json with the reviewer preset hash of the config (lib/preset-hash.mjs),
 * usage 1,000 / 100 tokens (0 for an empty batch), costCny null, worker.json usageComplete. `crash`: exits 1 leaving no file.
 * `refuse`: exits 2 (refused before any run). `diagnostic`: like ok, but writes a diagnostic to stderr.
 * `wrong-preset`: like ok with another presetHash. `veto-echo`: like diagnostic but vetoes every signal (a rerun that drifts). Every call is logged with the model the config names and the child env.
 */
function writeReviewerStub(dir: string, mode: ReviewerMode): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `reviewer-${mode}.mjs`), log = join(dir, "calls.log");
  writeFileSync(path, `
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, sha256Hex } from ${JSON.stringify(HASH_TS)};
import { reviewerPresetHashOf } from ${JSON.stringify(PRESET_MJS)};
const argv = process.argv.slice(2);
const arg = (k) => argv[argv.indexOf(k) + 1];
const config = JSON.parse(readFileSync(arg("--config"), "utf8"));
const snapshot = JSON.parse(readFileSync(arg("--snapshot"), "utf8"));
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, requestedModel: config.requestedModel,
  env: Object.keys(process.env).sort(), items: snapshot.items.length }) + "\\n");
if (${JSON.stringify(mode)} === "crash") process.exit(1);
if (${JSON.stringify(mode)} === "refuse") process.exit(2);
if (${JSON.stringify(mode)} === "diagnostic" || ${JSON.stringify(mode)} === "veto-echo") process.stderr.write("reviewer debug" + "\\n");
const runDir = arg("--run-dir");
mkdirSync(runDir, { mode: 0o700 });
const reviews = snapshot.items.map((i) => ({ signalId: i.signalId, action: ${JSON.stringify(mode === "veto-echo" ? "VETO" : "CONFIRM")}, reason: "stub" }));
const text = JSON.stringify(reviews);
writeFileSync(join(runDir, "input.json"), JSON.stringify(snapshot));
writeFileSync(join(runDir, "config.json"), JSON.stringify(config));
writeFileSync(join(runDir, "reviews.json"), text);
const empty = snapshot.items.length === 0;
writeFileSync(join(runDir, "run.json"), JSON.stringify({
  runId: "stub-" + sha256Hex(canonicalJson(snapshot)).slice(0, 12), role: "AGENT", inputHash: sha256Hex(canonicalJson(snapshot)),
  presetHash: ${JSON.stringify(mode)} === "wrong-preset" ? "0".repeat(64) : reviewerPresetHashOf(sha256Hex(canonicalJson(config))), harnessVersion: "0.177.4",
  requestedModel: config.requestedModel, responseModels: null,
  usage: empty ? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 } : { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, reasoningTokens: 0 },
  costCny: null, outcome: "SUBMITTED", outputHash: sha256Hex(text),
}));
writeFileSync(join(runDir, "worker.json"), JSON.stringify({ usageComplete: true, harness: empty ? "NOT_STARTED" : "Codex CLI", reasoningEffort: config.reasoningEffort }));
process.exit(0);
`);
  return path;
}

function reviewerCalls(dir: string): { argv: string[]; requestedModel: string; env: string[]; items: number }[] {
  try {
    return readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as { argv: string[]; requestedModel: string; env: string[]; items: number });
  } catch {
    return [];
  }
}

interface Env { store: string; rulers: string; worker: string; env: NodeJS.ProcessEnv; add4: E4Addendum }

function writeDays(store: string, upTo: IsoDate): void {
  const days: Record<IsoDate, DailyBar[]> = {};
  for (const r of ROWS) if (r.date <= upTo) (days[r.date] ??= []).push(r);
  writeStoreDir(store, { calendar: CALENDAR, securities: SECS, days });
}

const w = (d: string, name: string, v: unknown): void => writeFileSync(join(d, name), JSON.stringify(v));

/** Signs r1-e5 (the initial E5 addendum) over the r1-e4 of `e`. */
function signE5(e: Env): void {
  const add5 = e5AddendumInitial(addendumHash(e.add4));
  w(e.rulers, "r1-e5.json", add5);
  w(e.rulers, "r1-e5.signature.json", { addendum: "r1-e5", addendumHash: addendumHash(add5), parentAddendumHash: addendumHash(e.add4), signedBy: "test-signer", signedOn: "2027-01-01" });
}

/** A store up to the genesis day, signed r1 / r1-e3 / r1-e4 (llm as given) and, unless `e5: false`, r1-e5; a stub reviewer. */
function setup(i: { llm?: Partial<E4Addendum["llm"]>; mode?: ReviewerMode; loggedIn?: boolean; e5?: boolean; root?: string } = {}): Env {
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
  w(rulers, "r1.json", r1);
  w(rulers, "r1.signature.json", { ruler: "r1", rulerHash: h, signedBy: "test-signer", signedOn: "2027-01-01" });
  w(rulers, "r1-e3.json", add);
  w(rulers, "r1-e3.signature.json", { addendum: "r1-e3", addendumHash: addendumHash(add), parentRulerHash: h, signedBy: "test-signer", signedOn: "2027-01-01" });
  w(rulers, "r1-e4.json", add4);
  w(rulers, "r1-e4.signature.json", { addendum: "r1-e4", addendumHash: addendumHash(add4), parentAddendumHash: addendumHash(add), signedBy: "test-signer", signedOn: "2027-01-01" });
  w(pb, `${BATCH.batchId}.json`, BATCH);
  w(pb, `${BATCH.batchId}.lock.json`, makeLock(buildRegistry(BATCH), stateRulesVersion(STATE_RULES_V1), "tester", GENESIS));
  const env: NodeJS.ProcessEnv = {
    ...process.env, LUNHUI_RULERS_DIR: rulers, LUNHUI_PLAYBOOK_DIR: pb, LUNHUI_REVIEWER_CLI: writeReviewerStub(worker, i.mode ?? "ok"),
    LUNHUI_PROPOSER_CLI: join(worker, "no-proposer-expected.mjs"),
  };
  env["OPENAI_API_KEY"] = env["CODEX_API_KEY"] = env["DEEPSEEK_API_KEY"] = FAKE_KEY;
  env["CODEX_HOME"] = join(dir, "desktop");
  env["HOME"] = dir;
  delete env["LUNHUI_MODEL"];
  env["TEST_CODEX_LOGIN"] = i.loggedIn ? "yes" : "no";
  const e: Env = { store, rulers, worker, env, add4 };
  if (i.e5 !== false) signE5(e);
  return e;
}

/** Every CLI invocation in this file: the key's value must never appear in what it prints. */
function cli(e: Env, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ["--import", LOGIN_STUB, CLI, args[0]!, "--store", e.store, ...args.slice(1)], { env: e.env, encoding: "utf8" });
  assert.ok(!r.stdout.includes(FAKE_KEY) && !r.stderr.includes(FAKE_KEY), `the key was printed by ${args.join(" ")}`);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const nsDir = (e: Env) => join(e.store, "evolution", "main");
const segDir = (e: Env) => join(nsDir(e), "segments");

/** init, then the genesis rewritten with both playbooks active and the agent layer on with `cfg` (CFG_A). */
function initWithAgent(e: Env, cfg: AgentConfig = CFG_A): void {
  const hash = agentConfigHash(cfg);
  const r = cli(e, "init", "--batch", BATCH.batchId, "--date", GENESIS);
  assert.equal(r.status, 0, r.stderr);
  const path = join(segDir(e), `${GENESIS}.jsonl`);
  const events = readLedger(path).flatMap((rec): LedgerEvent[] => {
    const ev = { type: rec.type, payload: rec.payload } as LedgerEvent;
    if (ev.type !== "VersionRegistered") return [ev];
    const scopes = structuredClone(ev.payload.scopes);
    for (const [k, s] of Object.entries(scopes)) if (s.kind === "playbook") scopes[k] = { ...s, status: "active" };
    scopes.agent = { kind: "agent", configHash: hash };
    return [
      { type: "DefinitionStored", payload: { defHash: hash, kind: "agent", body: structuredClone(cfg) } },
      { type: "VersionRegistered", payload: genesisVersion({ scopes, rulerHash: ev.payload.rulerHash, riskPolicyVersion: ev.payload.riskPolicyVersion, effectiveDate: ev.payload.effectiveDate }) },
    ];
  });
  rmSync(path);
  const writer = LedgerWriter.create(path);
  for (const ev of events) writer.append(ev);
  writer.commit();
}

function daily(e: Env, d: IsoDate, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  writeDays(e.store, d);
  return cli(e, "daily", "--date", d, ...args);
}

function runDays(e: Env, days: readonly IsoDate[], ...args: string[]): void {
  for (const d of days) {
    const r = daily(e, d, ...args);
    assert.equal(r.status, 0, `${d}: ${r.stderr}`);
  }
}

/** Records of each date: the main segment and the agent segment. */
function segmentsOf(e: Env, date: IsoDate): { main: LedgerRecord[]; agent: LedgerRecord[] | null } {
  const { records, segments } = readSegments(segDir(e));
  const byPath = new Map<string, LedgerRecord[]>();
  let from = 0;
  for (const s of segments) {
    const to = records.findIndex((r) => r.hash === s.head) + 1;
    byPath.set(s.path, records.slice(from, to));
    from = to;
  }
  return { main: byPath.get(join(segDir(e), `${date}.jsonl`)) ?? [], agent: byPath.get(join(segDir(e), `${date}.agent.jsonl`)) ?? null };
}
const notices = (recs: readonly LedgerRecord[], code: string): Notice[] => recs.flatMap((r) => (r.type === "Notice" && r.payload.code === code ? [r.payload] : []));
const unavailable = (recs: readonly LedgerRecord[]) => recs.flatMap((r) => (r.type === "AgentUnavailable" ? [r.payload] : []));
const detailOf = (recs: readonly LedgerRecord[]) => (JSON.parse(notices(recs, AGENT_UNAVAILABLE)[0]!.text) as { detail: string | null }).detail;
const recordingDirs = (e: Env): string[] => (existsSync(join(nsDir(e), "llm", "agent", A)) ? readdirSync(join(nsDir(e), "llm", "agent", A)).filter((f) => /^[0-9a-f]{64}$/.test(f)) : []);

test("Review Focus 2: --model never overrides the incumbent model", () => {
  // Even when the worker emits an untrusted diagnostic, no model text reaches the parent CLI.
  const e = setup({ llm: { prices: HISTORICAL_PRICES }, loggedIn: true, mode: "diagnostic" });
  e.env["LUNHUI_MODEL"] = "deepseek-v4-pro";
  initWithAgent(e);
  runDays(e, TO_T.slice(0, -1), "--live-agent", "--model", "gpt-6.3-astra");
  const onT = daily(e, T, "--live-agent", "--model", "gpt-6.3-astra");
  assert.equal(onT.status, 0, onT.stderr);
  assert.doesNotMatch(onT.stderr, /reviewer debug/);
  const calls = reviewerCalls(e.worker);
  assert.equal(calls.length, TO_T.length); // the incumbent, once a day
  for (const c of calls) {
    assert.equal(c.requestedModel, "gpt-6.3-astra");
    assert.ok(!c.argv.includes("--model") && !c.argv.includes("deepseek-v4-pro"));
    assert.ok(!c.env.includes("LUNHUI_MODEL"), "the reviewer's environment is a whitelist");
    assert.deepEqual(c.env.filter((k) => k !== "PATH" && k !== "LANG" && k !== "HOME" && k !== "__CF_USER_TEXT_ENCODING"), []);
    assert.ok(c.env.includes("HOME"));
  }
  // --model went to the proposer's pin only.
  const pins = notices(readSegments(segDir(e)).records, PROPOSER_PIN).map((x) => JSON.parse(x.text) as { requestedModel: string });
  assert.deepEqual(pins.map((p) => p.requestedModel), ["gpt-6.3-astra"]);
  // Two segments a day; the ExecutionRef moved to the agent segment, which records the reviews of the configuration's model.
  for (const d of TO_T) {
    const s = segmentsOf(e, d);
    assert.equal(s.main.some((r) => r.type === "ExecutionRef"), false);
    assert.ok(s.agent !== null && s.agent.at(-1)!.type === "ExecutionRef");
    assert.deepEqual(unavailable(s.agent), []);
  }
  const t = segmentsOf(e, T).agent!;
  const reviewed = t.flatMap((r) => (r.type === "AgentReviewed" ? [r.payload] : []));
  assert.ok(reviewed.length > 0 && reviewed.every((r) => r.requestedModel === "gpt-6.3-astra" && r.agentConfigHash === A));
  const runs = TO_T.map((d) => segmentsOf(e, d).agent!.flatMap((r) => (r.type === "LlmRunRecorded" ? [r.payload] : []))[0]!);
  assert.ok(runs.every((r) => r.requestedModel === "gpt-6.3-astra" && r.role === "AGENT"));
  // Empty batches and subscription reviews add no API cost. Usage is still recorded.
  assert.deepEqual(runs.slice(0, -1).map((r) => r.costCny), Array<number>(TO_T.length - 1).fill(0));
  assert.equal(runs.at(-1)!.costCny, 0);
  assert.equal(runs.at(-1)!.usage.inputTokens, 1000);
  assert.equal(recordingDirs(e).length, TO_T.length);
  const snap = t.find((r) => r.type === "AgentSnapshotArchived");
  assert.ok(snap?.type === "AgentSnapshotArchived" && existsSync(join(nsDir(e), snap.payload.path)));
  // verify replays both segments from the recordings without a login and never starts the reviewer; a repeat is a no-op.
  e.env["TEST_CODEX_LOGIN"] = "no";
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
  const again = cli(e, "daily", "--date", T, "--live-agent");
  assert.equal(again.status, 0);
  assert.match(again.stdout, /already processed/);
  assert.equal(reviewerCalls(e.worker).length, TO_T.length);
});

test("an existing DeepSeek config stays replayable but cannot launch a subscription run under its old hash", () => {
  const e = setup({ loggedIn: true });
  initWithAgent(e, { ...CFG_A, requestedModel: "deepseek-flash", reasoningEffort: "low" });
  runDays(e, TO_T, "--live-agent");
  assert.equal(detailOf(segmentsOf(e, T).agent!), "UNSUPPORTED_CONFIG");
  assert.deepEqual(reviewerCalls(e.worker), []);
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
});

test("the real reviewer records an empty batch without starting Codex or creating a login directory", () => {
  const e = setup();
  delete e.env["LUNHUI_REVIEWER_CLI"];
  initWithAgent(e);
  const date = FORWARD[0]!;
  runDays(e, [date], "--live-agent");
  const runs = segmentsOf(e, date).agent!.flatMap((r) => (r.type === "LlmRunRecorded" ? [r.payload] : []));
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.outcome, "SUBMITTED");
  assert.equal(runs[0]!.costCny, 0);
  assert.equal(runs[0]!.usage.inputTokens, 0);
  assert.equal(existsSync(join(e.env["HOME"]!, ".local", "share", "evolving-alpha", "codex")), false);
  assert.equal(existsSync(e.env["CODEX_HOME"]!), false);
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
});

test("a day that needs an agent phase is refused without r1-e5; a plain daily starts no reviewer and vetoes the day", () => {
  const e = setup({ llm: { prices: HISTORICAL_PRICES }, loggedIn: true, e5: false });
  initWithAgent(e);
  const D = FORWARD[0]!;
  const refused = daily(e, D);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /needs an agent phase, which needs the signed r1-e5/);
  assert.equal(existsSync(join(segDir(e), `${D}.jsonl`)), false);
  // r1-e5 written but not signed: still null (Task 12 writes it before the user signs).
  w(e.rulers, "r1-e5.json", e5AddendumInitial(addendumHash(e.add4)));
  assert.equal(daily(e, D).status, 1);
  // A signature that does not cover the addendum is an error for every command, never a silent null.
  w(e.rulers, "r1-e5.signature.json", { addendum: "r1-e5", addendumHash: "0".repeat(64), parentAddendumHash: addendumHash(e.add4), signedBy: "x", signedOn: "2027-01-01" });
  const tampered = cli(e, "verify");
  assert.equal(tampered.status, 1);
  assert.match(tampered.stderr, /r1-e5 changed after signing/);
  // A signed order that does not start with the incumbent is refused (decision 4).
  const bad = { ...e5AddendumInitial(addendumHash(e.add4)), budgetOrder: ["CHALLENGER_FORWARD", "INCUMBENT", "CHALLENGER_ARCHIVE", "PROPOSER"] };
  w(e.rulers, "r1-e5.json", bad);
  w(e.rulers, "r1-e5.signature.json", { addendum: "r1-e5", addendumHash: addendumHash(bad as never), parentAddendumHash: addendumHash(e.add4), signedBy: "x", signedOn: "2027-01-01" });
  const misordered = cli(e, "verify");
  assert.equal(misordered.status, 1);
  assert.match(misordered.stderr, /budgetOrder must start with INCUMBENT/);
  signE5(e);
  runDays(e, TO_T); // no --live-agent
  assert.deepEqual(reviewerCalls(e.worker), []); // no process at all
  for (const d of TO_T) {
    const a = segmentsOf(e, d).agent!;
    assert.deepEqual(unavailable(a).map((u) => [u.role, u.reason]), [["INCUMBENT", "NO_RECORDING"]]);
    assert.equal(notices(a, AGENT_UNAVAILABLE).length, 1);
    assert.ok(a.at(-1)!.type === "ExecutionRef");
  }
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
});

test("--live-agent only requires login for a nonempty batch and resumes without a price table", () => {
  const e = setup({ llm: { prices: {} } });
  initWithAgent(e);
  runDays(e, TO_T, "--live-agent");
  const calls = reviewerCalls(e.worker);
  assert.equal(calls.length, TO_T.length - 1); // every empty batch; T (one signal) has no login
  assert.ok(calls.every((c) => c.items === 0));
  const t = segmentsOf(e, T).agent!;
  assert.deepEqual(unavailable(t).map((u) => u.reason), ["NO_CREDENTIAL"]);
  assert.ok(segmentsOf(e, FORWARD[0]!).agent!.some((r) => r.type === "LlmRunRecorded" && r.payload.costCny === 0));
  // A rerun after login can resume the day using the subscription, with no token price table.
  rmSync(join(segDir(e), `${T}.agent.jsonl`));
  const next = daily(e, FORWARD[11]!, "--live-agent");
  assert.equal(next.status, 5);
  assert.match(next.stderr, new RegExp(`agent phase of ${T} has not been written`));
  assert.equal(cli(e, "repin", "--by", "tester").status, 5); // no manual segment while the agent phase is pending
  e.env["TEST_CODEX_LOGIN"] = "yes";
  const resumed = cli(e, "daily", "--date", T, "--live-agent");
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /"resumed":"agent"/);
  const t2 = segmentsOf(e, T).agent!;
  assert.deepEqual(unavailable(t2), []);
  assert.ok(t2.some((r) => r.type === "LlmRunRecorded" && r.payload.costCny === 0));
  assert.equal(reviewerCalls(e.worker).length, TO_T.length);
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
});

test("a worker that crashes or leaves an unusable recording: AgentUnavailable ERROR, nothing stored, the day is written; no second attempt that day", () => {
  const e = setup({ llm: { prices: HISTORICAL_PRICES }, loggedIn: true });
  initWithAgent(e);
  runDays(e, TO_T.slice(0, -1), "--live-agent");
  const before = recordingDirs(e).length;
  // The recording names another preset: not stored (presetHash = reviewerPresetHashOf(configHash), computed in-process).
  e.env["LUNHUI_REVIEWER_CLI"] = writeReviewerStub(e.worker, "wrong-preset");
  runDays(e, [T], "--live-agent");
  let t = segmentsOf(e, T).agent!;
  assert.deepEqual(unavailable(t).map((u) => [u.role, u.reason]), [["INCUMBENT", "ERROR"]]);
  assert.equal(detailOf(t), "UNUSABLE_RECORDING");
  assert.equal(recordingDirs(e).length, before);
  assert.ok(!t.some((r) => r.type === "AgentReviewed" || r.type === "LlmRunRecorded"));
  // Its trace under llm-runs marks the day tried: a resumed agent phase does not run the reviewer again.
  const callsSoFar = reviewerCalls(e.worker).length;
  rmSync(join(segDir(e), `${T}.agent.jsonl`));
  e.env["LUNHUI_REVIEWER_CLI"] = writeReviewerStub(e.worker, "ok");
  assert.equal(cli(e, "daily", "--date", T, "--live-agent").status, 0);
  t = segmentsOf(e, T).agent!;
  assert.deepEqual([unavailable(t)[0]!.reason, detailOf(t)], ["ERROR", "ALREADY_TRIED"]);
  assert.equal(reviewerCalls(e.worker).length, callsSoFar);
  // A crash with no files at all (exit 1, nothing written): the next day is still written, with ERROR.
  e.env["LUNHUI_REVIEWER_CLI"] = writeReviewerStub(e.worker, "crash");
  const D = FORWARD[11]!;
  runDays(e, [D], "--live-agent");
  const d = segmentsOf(e, D).agent!;
  assert.deepEqual([unavailable(d)[0]!.reason, detailOf(d)], ["ERROR", "UNUSABLE_RECORDING"]);
  assert.ok(d.at(-1)!.type === "ExecutionRef");
  // A worker that refuses before any run (exit 2): WORKER_REFUSED.
  e.env["LUNHUI_REVIEWER_CLI"] = writeReviewerStub(e.worker, "refuse");
  const D2 = FORWARD[12]!;
  runDays(e, [D2], "--live-agent");
  const d2 = segmentsOf(e, D2).agent!;
  assert.deepEqual([unavailable(d2)[0]!.reason, detailOf(d2)], ["ERROR", "WORKER_REFUSED"]);
  // Run directories stay under the store's namespace, never in a git tree.
  assert.ok(readdirSync(join(nsDir(e), "llm-runs")).some((f) => f.startsWith(`${T}-agent-incumbent-`)));
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
});

test("--live-agent refuses a store inside a git work tree; a plain daily runs there", () => {
  const repo = join(root, `repo-${n++}`);
  mkdirSync(join(repo, ".git"), { recursive: true });
  const e = setup({ llm: { prices: HISTORICAL_PRICES }, loggedIn: true, root: repo });
  initWithAgent(e);
  const r = daily(e, FORWARD[0]!, "--live-agent");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--live-agent refused: the store .* is inside a git work tree/);
  assert.equal(existsSync(join(segDir(e), `${FORWARD[0]!}.jsonl`)), false);
  assert.equal(daily(e, FORWARD[0]!).status, 0);
  assert.deepEqual(reviewerCalls(e.worker), []);
});

/** Signs an r1-e5 whose archive minimums this small world can meet (1 clean sealed week, 1 reviewed signal). */
function signSmallE5(e: Env): void {
  const add5 = { ...e5AddendumInitial(addendumHash(e.add4)), archive: { minCleanSealedWeeks: 1, minReviewedSignals: 1 } };
  w(e.rulers, "r1-e5.json", add5);
  w(e.rulers, "r1-e5.signature.json", { addendum: "r1-e5", addendumHash: addendumHash(add5), parentAddendumHash: addendumHash(e.add4), signedBy: "test-signer", signedOn: "2027-01-01" });
}

test("carry (Task 9): the end-to-end challenger path — an LLM agent_patch waits in G1, agent-g1 --live records its archive reviews, G1 judges, verify passes", () => {
  // The proposer stub drafts an agent_patch on the weekly day 2027-02-12, after the forward-sealed decision week
  // 2027-02-01..05 has been archived (agent layer on from the genesis): its lane is WITH_REPLAY. The incumbent has no
  // prompt section, so the month-end subtraction scan proposes no agent ablate that would hold the agent scope in flight.
  const draft = {
    scope: "agent", operator: "agent_patch", diff: { config: { maxSteps: 3 } },
    hypothesis: { text: "a shorter reviewer run is enough", direction: "UP", magnitude: null, states: [] }, basis: { ledgerRefs: [], tags: [], passages: ["P0001"] },
  };
  const e = setup({ llm: { prices: HISTORICAL_PRICES }, loggedIn: true });
  signSmallE5(e);
  e.env["LUNHUI_PROPOSER_CLI"] = writeProposerStub(join(e.worker, "proposer"), "ok", [draft]);
  initWithAgent(e, { ...CFG_A, sections: [] });
  const FRI = "2027-02-12";
  const upToFri = FORWARD.filter((d) => d <= FRI);
  runDays(e, upToFri.slice(0, -1), "--live-agent");
  assert.equal(daily(e, FRI, "--live-agent", "--live-proposer").status, 0);
  const all = () => readSegments(segDir(e)).records;
  const sub = all().find((r) => r.type === "ProposalSubmitted" && r.payload.proposal.scope === "agent");
  assert.ok(sub?.type === "ProposalSubmitted", "the proposer's agent_patch was submitted");
  const p = sub.payload.proposal;
  assert.equal(p.channel, "WITH_REPLAY");
  const verdicts = () => all().flatMap((r) => (r.type === "GateVerdict" && r.payload.proposalId === p.proposalId ? [r.payload] : []));
  assert.deepEqual(verdicts().map((v) => [v.gate, v.outcome]), [["G0", "PASS"]], JSON.stringify(verdicts()));

  // The next day: G1 waits for the archive reviews (no trial, nothing sealed read).
  const [M1, M2] = FORWARD.filter((d) => d > FRI) as [IsoDate, IsoDate];
  assert.equal(daily(e, M1, "--live-agent").status, 0);
  const waiting = verdicts().at(-1)!;
  assert.deepEqual([waiting.gate, waiting.outcome, waiting.reasons, waiting.trialIndex], ["G1", "CONTINUE", [AWAITING_RECORDINGS], null]);
  const planned = waiting.stats.waiting!;
  assert.ok(planned >= 1);
  const callsBefore = reviewerCalls(e.worker).length;
  // Status only: no reviewer, nothing written.
  const status = cli(e, "agent-g1", "--proposal", p.proposalId);
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout), { proposalId: p.proposalId, planned, ledgered: 0, stored: 0, missing: planned });
  // No login: refused before any call.
  const loggedOut = { ...e, env: { ...e.env } };
  loggedOut.env["TEST_CODEX_LOGIN"] = "no";
  const noLogin = JSON.parse(cli(loggedOut, "agent-g1", "--proposal", p.proposalId, "--live").stdout) as { stopped: string; segment: string | null };
  assert.deepEqual([noLogin.stopped, noLogin.segment], ["NO_CREDENTIAL", null]);
  // An llm-runs trace of the day without a stored recording is spend of unknown size: no run.
  const runs = join(nsDir(e), "llm-runs"), fake = join(runs, `${M1}-agent-crashed.input.json`);
  mkdirSync(runs, { recursive: true });
  writeFileSync(fake, JSON.stringify({ schema: "agent-run/1", agentConfigHash: "f".repeat(64), snapshotHash: "f".repeat(64), role: "CHALLENGER", proposalId: null }));
  const over = JSON.parse(cli(e, "agent-g1", "--proposal", p.proposalId, "--live").stdout) as { stopped: string; segment: string | null };
  assert.deepEqual([over.stopped, over.segment], ["LLM_BUDGET", null]);
  rmSync(fake);
  assert.equal(reviewerCalls(e.worker).length, callsBefore);
  // Live: capture → call → record, as a manual segment of the last runner day.
  const live = cli(e, "agent-g1", "--proposal", p.proposalId, "--live");
  assert.equal(live.status, 0, live.stderr);
  const done = JSON.parse(live.stdout) as { recorded: number; unavailable: number; missing: number; stopped: string | null; segment: string };
  assert.deepEqual([done.recorded, done.unavailable, done.missing, done.stopped], [planned, 0, 0, null]);
  const calls = reviewerCalls(e.worker).slice(callsBefore);
  assert.equal(calls.length, planned);
  assert.ok(calls.every((c) => c.requestedModel === "gpt-6.3-astra" && c.items > 0));
  const seg = readFileSync(done.segment, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LedgerRecord);
  assert.equal(seg[0]!.type === "Notice" && seg[0]!.payload.code, AGENT_ARCHIVE_REVIEWS);
  const ledgered = seg.flatMap((r) => (r.type === "LlmRunRecorded" ? [r.payload] : []));
  assert.equal(ledgered.length, planned);
  assert.ok(ledgered.every((r) => r.role === "AGENT" && r.date === M1 && r.costCny !== null && r.recording.startsWith(`llm/agent/${(p.newDef as { configHash: string }).configHash}/`)));
  // Nothing left to do: a second --live starts no reviewer and writes no segment.
  const again = JSON.parse(cli(e, "agent-g1", "--proposal", p.proposalId, "--live").stdout) as { recorded: number; segment: string | null };
  assert.deepEqual([again.recorded, again.segment], [0, null]);
  assert.equal(reviewerCalls(e.worker).length, callsBefore + planned);

  // The next daily judges G1: one sealed read, a trial, archived evidence.
  assert.equal(daily(e, M2, "--live-agent").status, 0);
  const g1 = verdicts().at(-1)!;
  assert.equal(g1.gate, "G1");
  assert.ok(g1.outcome === "PASS" || g1.outcome === "VETO");
  assert.equal(g1.trialIndex, 1);
  assert.equal(all().filter((r) => r.type === "SealedAccessed" && r.payload.proposalId === p.proposalId).length, 1);
  assert.ok(existsSync(join(nsDir(e), "g1", p.proposalId, "evidence.json")));
  // Same-date idempotency, then verify (with and without a login) from the ledger, the recordings and the archive alone.
  const callsAfter = reviewerCalls(e.worker).length;
  assert.match(daily(e, M2, "--live-agent").stdout, /already processed/);
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
  assert.equal(cli(loggedOut, "verify").stdout.trim(), "ok");
  assert.equal(reviewerCalls(e.worker).length, callsAfter, "verify never starts the reviewer");
  // agent-g1 refuses a proposal no longer in G1.
  const late = cli(e, "agent-g1", "--proposal", p.proposalId, "--live");
  assert.equal(late.status, 1);
  assert.match(late.stderr, /not G1/);
});

test("carry (Task 9): agent-g1 --live refuses a store inside a git work tree before reading anything", () => {
  const repo = join(root, `repo-${n++}`);
  mkdirSync(join(repo, ".git"), { recursive: true });
  const e = setup({ llm: { prices: HISTORICAL_PRICES }, loggedIn: true, root: repo });
  const r = cli(e, "agent-g1", "--proposal", "x", "--live");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /agent-g1 --live refused: the store .* is inside a git work tree/);
  assert.match(cli(e, "agent-g1", "--proposal", "x").stderr, /no evolution ledger/);
  assert.deepEqual(reviewerCalls(e.worker), []);
});

// ---- E5 Task 10: agent-rerun ----

/** Every file under `dir` (relative path → bytes), for "nothing changed" comparisons. */
function treeOf(dir: string, base = dir): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, f.name);
    if (f.isDirectory()) Object.assign(out, treeOf(p, base));
    else out[p.slice(base.length)] = readFileSync(p, "utf8");
  }
  return out;
}

/** A world whose incumbent A reviewed the one signal of T (stub: CONFIRM), live, with a subscription login. */
function rerunWorld(i: Parameters<typeof setup>[0] = {}): Env {
  const e = setup({ llm: { prices: HISTORICAL_PRICES }, loggedIn: true, ...i });
  initWithAgent(e);
  runDays(e, TO_T, "--live-agent");
  return e;
}
const rerun = (e: Env, ...args: string[]) => cli(e, "agent-rerun", "--config", A, "--from", FORWARD[0]!, "--to", T, ...args);
const reruns = (e: Env): string => join(nsDir(e), "llm", "agent-rerun");

test("agent-rerun: a live rerun lands under llm/agent-rerun/<date>/, reports the drift, and touches neither the ledger nor the original recordings; verify is unaffected", () => {
  const e = rerunWorld();
  const calls0 = reviewerCalls(e.worker).length;
  const ledger0 = treeOf(segDir(e)), originals0 = treeOf(join(nsDir(e), "llm")), snapshots0 = treeOf(join(nsDir(e), "agent-snapshots"));
  assert.equal(cli(e, "verify").stdout.trim(), "ok");

  // Without --live: the plan and nothing else (no process, nothing written).
  const plan = JSON.parse(rerun(e).stdout) as { planned: number; stored: number; missing: number; drift: unknown };
  assert.deepEqual([plan.planned, plan.stored, plan.missing, plan.drift], [1, 0, 1, null]);
  assert.equal(reviewerCalls(e.worker).length, calls0);
  assert.equal(existsSync(reruns(e)), false);

  // Live, with a reviewer that vetoes what the original confirmed and emits an untrusted diagnostic.
  e.env["LUNHUI_REVIEWER_CLI"] = writeReviewerStub(e.worker, "veto-echo");
  const live = rerun(e, "--live");
  assert.equal(live.status, 0, live.stderr);
  assert.doesNotMatch(live.stderr, /reviewer debug/);
  const out = JSON.parse(live.stdout) as { planned: number; stored: number; failures: unknown[]; stopped: string | null; drift: { agentConfigHash: string; snapshots: number; signals: number; changed: number; changedShare: number } };
  assert.deepEqual([out.planned, out.stored, out.failures, out.stopped], [1, 1, [], null]);
  assert.deepEqual(out.drift, { agentConfigHash: A, snapshots: 1, signals: 1, changed: 1, changedShare: 1 });
  const calls = reviewerCalls(e.worker);
  assert.equal(calls.length, calls0 + 1);
  assert.equal(calls.at(-1)!.requestedModel, "gpt-6.3-astra"); // the configuration's model, as in every run

  // The recording is in its own tree, keyed by the signal day, and never in the original one.
  const snap = segmentsOf(e, T).agent!.find((r) => r.type === "AgentSnapshotArchived");
  assert.ok(snap?.type === "AgentSnapshotArchived");
  const dest = join(reruns(e), T, "agent", A, snap.payload.snapshotHash);
  assert.deepEqual(readdirSync(dest).sort(), ["input.json", "reviews.json", "run.json"]);
  assert.ok(!dest.startsWith(join(nsDir(e), "llm", "agent", A)));
  assert.equal((JSON.parse(readFileSync(join(dest, "reviews.json"), "utf8")) as { action: string }[])[0]!.action, "VETO");

  // Nothing the ledger, a gate or verify reads changed: segments, snapshots and the original llm/agent tree are byte for byte what they were.
  assert.deepEqual(treeOf(segDir(e)), ledger0);
  assert.deepEqual(treeOf(join(nsDir(e), "agent-snapshots")), snapshots0);
  const originals1 = treeOf(join(nsDir(e), "llm"));
  for (const [path, text] of Object.entries(originals0)) assert.equal(originals1[path], text, path);
  assert.deepEqual(Object.keys(originals1).filter((p) => !(p in originals0)).every((p) => p.startsWith("/agent-rerun/")), true);
  e.env["TEST_CODEX_LOGIN"] = "no";
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
  assert.equal(JSON.parse(rerun(e).stdout).drift.changed, 1); // the stored rerun is reported without a login or a process
  assert.equal(reviewerCalls(e.worker).length, calls0 + 1);

  // A second live run finds it stored: no process. Removing the rerun tree leaves verify as it was.
  e.env["TEST_CODEX_LOGIN"] = "yes";
  assert.equal(rerun(e, "--live").status, 0);
  assert.equal(reviewerCalls(e.worker).length, calls0 + 1);
  rmSync(reruns(e), { recursive: true });
  assert.equal(cli(e, "verify").stdout.trim(), "ok");
});

test("agent-rerun --live refuses without being asked: git tree, no login; a worker crash is a recorded failure, never a thrown error", () => {
  // A store inside a git work tree: refused before anything is read.
  const repo = join(root, `repo-${n++}`);
  mkdirSync(join(repo, ".git"), { recursive: true });
  const inGit = setup({ llm: { prices: HISTORICAL_PRICES }, loggedIn: true, root: repo });
  const g = cli(inGit, "agent-rerun", "--config", A, "--from", FORWARD[0]!, "--to", T, "--live");
  assert.equal(g.status, 1);
  assert.match(g.stderr, /agent-rerun --live refused: the store .* is inside a git work tree/);
  assert.deepEqual(reviewerCalls(inGit.worker), []);

  const e = rerunWorld();
  const calls0 = reviewerCalls(e.worker).length;
  // No login: the (non-empty) batch is not run.
  e.env["TEST_CODEX_LOGIN"] = "no";
  const loggedOutCase = JSON.parse(rerun(e, "--live").stdout) as { stored: number; stopped: string | null };
  assert.deepEqual([loggedOutCase.stored, loggedOutCase.stopped], [0, "NO_CREDENTIAL"]);
  assert.equal(reviewerCalls(e.worker).length, calls0);
  e.env["TEST_CODEX_LOGIN"] = "yes";

  // A crashing worker: exit 0, a failure in the output and on disk, nothing stored; a retry does not call it again.
  e.env["LUNHUI_REVIEWER_CLI"] = writeReviewerStub(e.worker, "crash");
  const crashed = rerun(e, "--live");
  assert.equal(crashed.status, 0, crashed.stderr);
  const c = JSON.parse(crashed.stdout) as { stored: number; failures: { date: string; detail: string }[]; drift: unknown };
  assert.deepEqual([c.stored, c.failures.map((f) => [f.date, f.detail]), c.drift], [0, [[T, "UNUSABLE_RECORDING"]], null]);
  assert.ok(readFileSync(join(reruns(e), T, "failures.jsonl"), "utf8").includes("UNUSABLE_RECORDING"));
  assert.equal(reviewerCalls(e.worker).length, calls0 + 1);
  const retry = JSON.parse(rerun(e, "--live").stdout) as { failures: { detail: string }[] };
  assert.deepEqual(retry.failures.map((f) => f.detail), ["ALREADY_TRIED"]);
  assert.equal(reviewerCalls(e.worker).length, calls0 + 1);
  assert.equal(cli(e, "verify").stdout.trim(), "ok");

  // Unknown configuration, bad arguments.
  assert.match(cli(e, "agent-rerun", "--config", "0".repeat(64), "--from", T, "--to", T).stderr, /no agent configuration/);
  assert.match(cli(e, "agent-rerun", "--config", A, "--from", T, "--to", FORWARD[0]!).stderr, /^usage: agent-rerun/);
});

test("agent-rerun respects a signed zero budget even when the incumbent ran on its subscription", () => {
  const e = rerunWorld({ llm: { prices: HISTORICAL_PRICES, dailyBudgetCny: 0 } });
  const calls0 = reviewerCalls(e.worker).length;
  const r = JSON.parse(rerun(e, "--live").stdout) as { stored: number; failures: { detail: string }[] };
  assert.deepEqual([r.stored, r.failures.map((f) => f.detail)], [0, ["LLM_BUDGET"]]);
  assert.equal(reviewerCalls(e.worker).length, calls0);
});
