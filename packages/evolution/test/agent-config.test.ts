import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_MODEL, REASONING_EFFORT, SUPPORTED_MODELS as LIVE_MODELS } from "../../../apps/research-worker/lib/codex-runtime.mjs";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import type { IsoDate } from "#data/types.ts";
import type { DataRole, Split } from "#data/split.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import { STATE_RULES_V1, stateRulesVersion } from "#features/state-rules.ts";
import type { AgentConfig, LedgerEvent, LedgerRecord, Proposal, ProposalDraft, VersionRegistered } from "#ledger/types.ts";
import {
  AgentConfigError, REVIEWER_TOOLS, SUPPORTED_MODELS, agentChannel, agentConfigHash, applyAgentPatch, assertAgentConfig, promptChars, removeSection,
} from "#evolution/agent-config.ts";
import { RISK_POLICY_PAPER_V0, addendumHash, e4AddendumInitial, e5AddendumInitial, testEvolutionConfig } from "#evolution/config.ts";
import type { E5Addendum } from "#evolution/config.ts";
import { defHashOf, foldDefinitions } from "#evolution/definitions.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import { OperatorError, applyOperator } from "#evolution/operators.ts";
import { buildProposal, channelOf, g0Decide } from "#evolution/proposals.ts";
import type { G0Context } from "#evolution/proposals.ts";
import { subtractionScan } from "#evolution/scans.ts";
import { promotedDefinition } from "#evolution/step-day.ts";
import { foldVersions, genesisVersion } from "#evolution/versions.ts";

// All data here is synthetic.
const CFG = testEvolutionConfig(), RULER = CFG.ruler, STATS = RULER.stats, ADD4 = e4AddendumInitial("e3"), ADD5 = e5AddendumInitial("e4");

const cfg = (over: Partial<AgentConfig> = {}): AgentConfig => ({
  schema: "agent-config/1", systemPrompt: "Review the given signals only.",
  sections: [{ id: "role", text: "You may confirm or veto every signal." }, { id: "evidence", text: "Use only the snapshot's numbers." },
    { id: "output", text: "One sentence of reason per signal." }],
  tools: ["read_review_batch", "read_playbook_specs", "submit_reviews"], requestedModel: "deepseek-flash", modelCutoff: null,
  reasoningEffort: "low", maxSteps: 4, maxToolCalls: 6, ...over,
});
const h = (): Proposal["hypothesis"] => ({ text: "the reviewer improves the daily score", direction: "UP", magnitude: null, states: [] });
const b = (): Proposal["basis"] => ({ ledgerRefs: [], tags: [], passages: [] });

let seq = 0;
const rec = (e: LedgerEvent): LedgerRecord => ({ ...e, seq: seq++, prevHash: "p", hash: `h${seq}` }) as LedgerRecord;
const storedRec = (kind: "state_rules" | "allocation_config" | "agent", body: unknown): LedgerRecord =>
  rec({ type: "DefinitionStored", payload: { defHash: defHashOf(kind, body), kind, body } });

/** A version whose only scopes are the global ones; the agent scope holds `c` (null = layer off). */
function world(c: AgentConfig | null): { version: VersionRegistered; defs: DefinitionLibrary; records: LedgerRecord[] } {
  const records = [storedRec("state_rules", STATE_RULES_V1), storedRec("allocation_config", ALLOCATION_CONFIG_INITIAL),
    ...(c === null ? [] : [storedRec("agent", c)])];
  const version = genesisVersion({
    scopes: {
      state_rules: { kind: "state_rules", ruleVersion: stateRulesVersion(STATE_RULES_V1) },
      allocation_config: { kind: "allocation_config", configHash: defHashOf("allocation_config", ALLOCATION_CONFIG_INITIAL) },
      agent: { kind: "agent", configHash: c === null ? null : agentConfigHash(c) },
    },
    rulerHash: "r1", riskPolicyVersion: "risk-paper-v0", effectiveDate: "2026-12-01",
  });
  return { version, defs: foldDefinitions(records, RULER), records };
}

let current = world(null);
const ctxWith = (c: AgentConfig | null, source: Proposal["source"] = "LLM") => {
  current = world(c);
  return { source, submittedOn: "2027-03-01" as IsoDate, version: current.version, defs: current.defs, ruler: RULER, stats: STATS };
};
const g0ctx = (over: Partial<G0Context & { addendum4: typeof ADD4 }> = {}): G0Context & { addendum4: typeof ADD4 } => ({
  version: current.version, defs: current.defs, records: current.records, stats: STATS, ruler: RULER, riskPolicy: RISK_POLICY_PAPER_V0, addendum4: ADD4,
  decisionDayIndex: () => 0, testability: () => ({ expectedDays: 30 }), ...over,
});
const agentDraft = (config: Partial<AgentConfig>): ProposalDraft => ({ scope: "agent", operator: "agent_patch", diff: { config }, hypothesis: h(), basis: b() });

test("Review Focus 2: changing only the model is a new configuration that must pass the gate", () => {
  const c1 = cfg({ requestedModel: "deepseek-flash" }), c2 = applyAgentPatch(c1, { config: { requestedModel: "deepseek-v4-pro" } });
  assert.notEqual(agentConfigHash(c2), agentConfigHash(c1));
  const p = buildProposal({ scope: "agent", operator: "agent_patch", diff: { config: { requestedModel: "deepseek-v4-pro" } }, hypothesis: h(), basis: b() }, ctxWith(c1));
  assert.deepEqual(p.newDef, { kind: "agent", configHash: agentConfigHash(c2) });
  assert.equal(g0Decide(p, g0ctx()).outcome, "PASS");
  assert.equal(p.channel, "NO_REPLAY"); // 归档不足
});

test("agent configs are bounded", () => {
  const c1 = cfg();
  const veto = (config: Partial<AgentConfig>) => {
    const p = buildProposal(agentDraft(config), ctxWith(c1));
    const v = g0Decide(p, g0ctx());
    return { outcome: v.outcome, reasons: v.reasons };
  };
  const shell = veto({ tools: ["read_review_batch", "submit_reviews", "shell"] });
  assert.equal(shell.outcome, "VETO");
  assert.equal(shell.reasons.length, 1);
  assert.match(shell.reasons[0]!, /^OPERATOR:.*shell/);
  // 8,001 characters over the system prompt and the sections
  const long = cfg({ systemPrompt: "x".repeat(8_001 - promptChars(cfg({ systemPrompt: "" }))) });
  assert.equal(promptChars(long), 8_001);
  assert.deepEqual(veto({ systemPrompt: long.systemPrompt }), { outcome: "VETO", reasons: ["COMPLEXITY_BUDGET"] });
  assert.equal(veto({ systemPrompt: "x".repeat(8_000 - promptChars(cfg({ systemPrompt: "" }))) }).outcome, "PASS");
  const gpt = veto({ requestedModel: "gpt-x" });
  assert.equal(gpt.outcome, "VETO");
  assert.match(gpt.reasons.join(), /^OPERATOR:.*gpt-x/);
  // the contract still applies: submit_reviews is mandatory, maxSteps is bounded
  assert.match(veto({ tools: ["read_review_batch"] }).reasons.join(), /^OPERATOR:/);
  assert.match(veto({ maxSteps: 9 }).reasons.join(), /^OPERATOR:/);
  // an unknown key and a patch that changes nothing are operator failures
  assert.throws(() => applyOperator({ scope: "agent", operator: "agent_patch", diff: { config: { temperature: 1 } } }, current.version, current.defs, RULER), OperatorError);
  assert.throws(() => applyOperator({ scope: "agent", operator: "agent_patch", diff: { config: { maxSteps: 4 } } }, current.version, current.defs, RULER), /unchanged/);
  assert.throws(() => applyOperator({ scope: "state_rules", operator: "agent_patch", diff: { config: { maxSteps: 3 } } }, current.version, current.defs, RULER), OperatorError);
  // promptChars counts characters, not UTF-16 units or bytes
  assert.equal(promptChars(cfg({ systemPrompt: "复核𝟘", sections: [{ id: "a", text: "信号" }] })), 5);
});

test("the first agent configuration comes from null and needs a full config", () => {
  const { systemPrompt: _drop, ...partial } = cfg();
  assert.throws(() => applyAgentPatch(null, { config: partial }), AgentConfigError);
  assert.deepEqual(applyAgentPatch(null, { config: cfg() }), cfg());
  // through the operator: a full config from the null scope stores the agent definition
  const { version, defs } = world(null);
  assert.throws(() => applyOperator(agentDraft(partial), version, defs, RULER), OperatorError);
  const a = applyOperator(agentDraft(cfg()), version, defs, RULER);
  assert.deepEqual(a.newDef, { kind: "agent", configHash: agentConfigHash(cfg()) });
  assert.deepEqual(a.stored, { defHash: agentConfigHash(cfg()), kind: "agent", body: cfg() });
  assert.equal(agentConfigHash(cfg()), sha256Hex(canonicalJson(cfg())));
  assert.equal(defHashOf("agent", cfg()), agentConfigHash(cfg()));
  // the patch never mutates its base
  const base = cfg(), before = canonicalJson(base);
  applyAgentPatch(base, { config: { sections: [] } });
  assert.equal(canonicalJson(base), before);
});

test("a promoted agent configuration is stored before its version and resolves from the definitions", () => {
  const p = buildProposal(agentDraft(cfg()), ctxWith(null, "HUMAN"));
  assert.equal(p.channel, "NO_REPLAY");
  assert.deepEqual(pick(g0Decide(p, g0ctx())), { outcome: "PASS", reasons: [] });
  const stored = promotedDefinition(p, foldVersions(current.records.concat(rec({ type: "VersionRegistered", payload: current.version }))), current.defs, RULER);
  assert.deepEqual(stored, { defHash: agentConfigHash(cfg()), kind: "agent", body: cfg() });
  const defs = foldDefinitions([...current.records, rec({ type: "DefinitionStored", payload: stored! })], RULER);
  assert.deepEqual(defs.agentConfig(agentConfigHash(cfg())), cfg());
  assert.throws(() => current.defs.agentConfig(agentConfigHash(cfg())), /missing agent definition/);
});

// Forward-sealed weeks: ISO weeks from 2027-01-04 on (Mondays); every other day is public.
const MONDAYS: IsoDate[] = Array.from({ length: 12 }, (_, k) => new Date(Date.UTC(2027, 0, 4 + 7 * k)).toISOString().slice(0, 10));
const split: Split = {
  config: RULER.split,
  roleOf: (d: IsoDate): DataRole => (d >= "2027-01-04" ? (MONDAYS.some((m) => d >= m && d < addDays(m, 5)) ? "FORWARD_SEALED" : "FORWARD_PUBLIC") : "DEV"),
};
function addDays(d: IsoDate, n: number): IsoDate {
  return new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}
/**
 * One archived snapshot per sealed week (Monday signal, Tuesday decision), the signals split as evenly as possible; each is
 * reviewed that day (an AGENT run on the snapshot) unless `reviewed` is false.
 */
function archive(weeks: number, signals: number, startMonday = 0, reviewed = true): LedgerRecord[] {
  return Array.from({ length: weeks }, (_, k) => {
    const date = MONDAYS[startMonday + k]!, n = Math.floor(signals / weeks) + (k < signals % weeks ? 1 : 0);
    const snap = rec({ type: "AgentSnapshotArchived", payload: {
      date, decisionDate: addDays(date, 1), snapshotHash: `s${k}`, path: `agent/${k}.json`, signalIds: Array.from({ length: n }, (_, j) => `sig-${k}-${j}`),
    } });
    if (!reviewed) return [snap, rec({ type: "AgentUnavailable", payload: { date, agentConfigHash: "a", role: "INCUMBENT", proposalId: null, reason: "BUDGET" } })];
    return [snap, rec({ type: "LlmRunRecorded", payload: {
      runId: `r${k}`, role: "AGENT", date, inputHash: `s${k}`, presetHash: "p", harnessVersion: "scripted", requestedModel: "deepseek-flash", responseModels: null,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 }, costCny: 0, outcome: "SUBMITTED", outputHash: null, recording: `llm/agent/a/s${k}`,
    } })];
  }).flat();
}

test("channel switches to WITH_REPLAY with eight clean sealed weeks and forty reviewed signals", () => {
  const c = cfg();
  assert.equal(agentChannel(archive(7, 60), c, split, ADD5), "NO_REPLAY");
  assert.equal(agentChannel(archive(8, 39), c, split, ADD5), "NO_REPLAY");
  assert.equal(agentChannel(archive(8, 40), c, split, ADD5), "WITH_REPLAY");
  assert.equal(agentChannel([], c, split, ADD5), "NO_REPLAY");
  // final review minor: snapshots of days on which no agent reviewed (AgentUnavailable, no run) count no reviewed signals
  assert.equal(agentChannel(archive(8, 40, 0, false), c, split, ADD5), "NO_REPLAY");
  assert.equal(agentChannel([...archive(8, 40, 0, false).filter((r) => r.type !== "AgentUnavailable"), ...archive(8, 40).filter((r) => r.type === "LlmRunRecorded")], c, split, ADD5), "WITH_REPLAY");
  // a model cut off after the first weeks makes them unclean (decision 7): 8 weeks archived, 7 after the cutoff
  assert.equal(agentChannel(archive(8, 80), cfg({ modelCutoff: MONDAYS[0]! }), split, ADD5), "NO_REPLAY");
  assert.equal(agentChannel(archive(9, 90), cfg({ modelCutoff: MONDAYS[0]! }), split, ADD5), "WITH_REPLAY");
  // public-week snapshots never count
  const publicDays = archive(8, 80).map((r) => r.type === "AgentSnapshotArchived"
    ? { ...r, payload: { ...r.payload, date: addDays(r.payload.date, 5), decisionDate: addDays(r.payload.date, 6) } } as LedgerRecord : r);
  assert.equal(agentChannel(publicDays, c, split, ADD5), "NO_REPLAY");
  // through buildProposal and G0: the lane follows the archive as of the submission day, a human source stays NO_REPLAY
  const records = archive(8, 40);
  const ctx = (source: Proposal["source"]) => ({ ...ctxWith(c, source), agent: { records: [...current.records, ...records], split, addendum5: ADD5 } });
  const p = buildProposal(agentDraft({ maxSteps: 3 }), ctx("LLM"));
  assert.equal(p.channel, "WITH_REPLAY");
  assert.deepEqual(p.preregistration, { minDays: STATS.g2WithReplay.minDays, minDiffSignals: STATS.g2WithReplay.minDiffSignals, maxDays: STATS.g2WithReplay.maxDays });
  const g0 = (q: Proposal, recs: LedgerRecord[]) => pick(g0Decide(q, g0ctx({ records: [...current.records, ...recs], agent: { split, addendum5: ADD5 } })));
  assert.deepEqual(g0(p, records), { outcome: "PASS", reasons: [] });
  // the same proposal judged without the archive, or with a context-free G0, is in the wrong lane
  assert.deepEqual(g0(p, []), { outcome: "VETO", reasons: ["CHANNEL"] });
  assert.equal(buildProposal(agentDraft({ maxSteps: 3 }), ctx("HUMAN")).channel, "NO_REPLAY");
  // snapshots archived on or after the submission day do not move the lane (G0 may run a day after the proposal is built)
  const later = archive(1, 10, 10).map((r) => r.type === "AgentSnapshotArchived" || r.type === "LlmRunRecorded" ? { ...r, payload: { ...r.payload, date: "2027-03-01" as IsoDate } } as LedgerRecord : r);
  const short = archive(7, 40);
  assert.equal(buildProposal(agentDraft({ maxSteps: 3 }), { ...ctxWith(c), agent: { records: [...short, ...later], split, addendum5: ADD5 } }).channel, "NO_REPLAY");
  // channelOf: without the agent context the agent lane stays NO_REPLAY; other operators are unaffected
  assert.equal(channelOf("LLM", "agent_patch"), "NO_REPLAY");
  assert.equal(channelOf("LLM", "param_patch"), "WITH_REPLAY");
});

test("prompt-section ablation removes exactly one section", () => {
  const c = cfg();
  const r = removeSection(c, "evidence");
  assert.deepEqual(r.sections.map((s) => s.id), ["role", "output"]);
  assert.deepEqual({ ...r, sections: c.sections.filter((s) => s.id !== "evidence") }, r);
  assert.equal(c.sections.length, 3); // not mutated
  assert.throws(() => removeSection(c, "missing"), AgentConfigError);
  // through ablate on the agent scope
  const { version, defs } = world(c);
  const a = applyOperator({ scope: "agent", operator: "ablate", diff: { target: { kind: "prompt_section", sectionId: "evidence" } } }, version, defs, RULER);
  assert.deepEqual(a, { newDef: { kind: "agent", configHash: agentConfigHash(r) }, stored: { defHash: agentConfigHash(r), kind: "agent", body: r } });
  assert.throws(() => applyOperator({ scope: "agent", operator: "ablate", diff: { target: { kind: "prompt_section", sectionId: "nope" } } }, version, defs, RULER), OperatorError);
  const off = world(null);
  assert.throws(() => applyOperator({ scope: "agent", operator: "ablate", diff: { target: { kind: "prompt_section", sectionId: "role" } } }, off.version, off.defs, RULER), /agent layer is off/);
  // G0 passes the ablation; its lane follows the archive like agent_patch
  const p = buildProposal({ scope: "agent", operator: "ablate", diff: { target: { kind: "prompt_section", sectionId: "role" } }, hypothesis: { ...h(), direction: "NONINFERIOR" }, basis: b() }, ctxWith(c));
  assert.equal(p.channel, "NO_REPLAY");
  assert.deepEqual(pick(g0Decide(p, g0ctx())), { outcome: "PASS", reasons: [] });
  const q = buildProposal({ scope: "agent", operator: "ablate", diff: { target: { kind: "prompt_section", sectionId: "role" } }, hypothesis: { ...h(), direction: "NONINFERIOR" }, basis: b() },
    { ...ctxWith(c), agent: { records: archive(8, 40), split, addendum5: ADD5 } });
  assert.equal(q.channel, "WITH_REPLAY");
});

test("the subtraction scan adds one prompt-section ablation a month while the agent layer is on, taking turns", () => {
  const scan = (c: AgentConfig | null, monthOrdinal: number, inflight: Parameters<typeof subtractionScan>[0]["inflight"] = []) => {
    const { version, defs } = world(c);
    return subtractionScan({ version, defs, inflight, date: "2027-03-31", monthOrdinal, ruler: RULER, stats: STATS });
  };
  assert.deepEqual(scan(null, 0), []);
  const ids = [0, 1, 2, 3].map((m) => scan(cfg(), m).map((d) => [d.scope, d.operator, (d.diff as { target: { sectionId: string } }).target.sectionId]));
  assert.deepEqual(ids, [[["agent", "ablate", "role"]], [["agent", "ablate", "evidence"]], [["agent", "ablate", "output"]], [["agent", "ablate", "role"]]]);
  const d = scan(cfg(), 1)[0]!;
  assert.deepEqual(d.diff, { target: { kind: "prompt_section", sectionId: "evidence" } });
  assert.equal(d.hypothesis.direction, "NONINFERIOR");
  // no sections, or the agent scope in flight → nothing
  assert.deepEqual(scan(cfg({ sections: [] }), 0), []);
  const busy = { proposal: { scope: "agent" } as Proposal, phase: "G2" } as Parameters<typeof subtractionScan>[0]["inflight"][number];
  assert.deepEqual(scan(cfg(), 0, [busy]), []);
});

test("only Codex runs live and previously valid agent models remain replayable", () => {
  assert.deepEqual([...REVIEWER_TOOLS], ["read_review_batch", "read_playbook_specs", "submit_reviews"]);
  assert.ok(Object.isFrozen(REVIEWER_TOOLS) && Object.isFrozen(SUPPORTED_MODELS));
  assert.deepEqual(LIVE_MODELS, ["gpt-6.3-astra"]);
  const codex = cfg({ requestedModel: DEFAULT_MODEL, reasoningEffort: REASONING_EFFORT });
  assert.deepEqual(assertAgentConfig(codex), codex);
  assert.throws(() => assertAgentConfig({ ...codex, reasoningEffort: "low" }), /ultra/);
  for (const requestedModel of ["deepseek-flash", "deepseek-v4-pro"]) {
    const previous = cfg({ requestedModel });
    assert.deepEqual(assertAgentConfig(previous), previous);
    assert.notEqual(agentConfigHash(previous), agentConfigHash(codex));
  }
});

test("the E5 addendum carries decisions 4 and 5 and binds to the E4 addendum", () => {
  const a: E5Addendum = e5AddendumInitial("abc");
  assert.deepEqual(a, {
    id: "r1-e5", parentAddendumHash: "abc", archive: { minCleanSealedWeeks: 8, minReviewedSignals: 40 },
    budgetOrder: ["INCUMBENT", "CHALLENGER_FORWARD", "CHALLENGER_ARCHIVE", "PROPOSER"], unavailablePolicy: "VETO_ALL",
  });
  assert.equal(addendumHash(a), sha256Hex(canonicalJson(a)));
});

const pick = (v: { outcome: string; reasons: string[] }) => ({ outcome: v.outcome, reasons: v.reasons });
