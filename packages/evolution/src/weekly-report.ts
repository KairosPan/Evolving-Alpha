// The weekly evolution report (E4 Task 10, design §15). A pure function of the ledger records up to the end of the ISO week,
// the signed configuration: no clock, no absolute path, no environment, so the file can be
// recomputed byte for byte (stepDay hashes it into WeeklyReportWritten; verify recomputes that).
//
// HUMANS ONLY. The report is human-facing and includes sealed weeks (design §11.5): its niche gaps come from `fullNiche`,
// which reads every data role, and its totals count the sealed forward days. It must never be passed to the proposer or
// feed anything the proposer sees; the proposer's views come from views.ts only, and nothing on that path may import this
// file (weekly-report.test.ts checks the importers).
import type { IsoDate } from "#data/types.ts";
import type { Split } from "#data/split.ts";
import { pairedDailyDiff } from "#evaluation/paired.ts";
import type { DailyScore, PairedOptions, PairedResult } from "#evaluation/paired.ts";
import type { RulerV1 } from "#evaluation/ruler-v1.ts";
import { alignPaired } from "#evaluation/sequential.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
import { REPORT_BOOTSTRAP_INITIAL } from "#evaluation/stats-config.ts";
import { isEvidenceError } from "#evolution/evidence-errors.ts";
import type { AgentAction, AgentConfig, AgentReviewed, LedgerRecord, LlmRole, MarketState, Operator, ScopeId, VersionRegistered } from "#ledger/types.ts";
import { CASH_ARM_ID, LITERAL_ARM_ID } from "#replay/arms.ts";
import { agentG2Series, agentValueAdd } from "#evolution/agent-scoring.ts";
import { isAgentProposal } from "#evolution/agent-gates.ts";
import { AgentPhaseError, proposedAgentConfig } from "#evolution/agent-phase.ts";
import { INCUMBENT_ARM_ID, agentConfigHashOf } from "#evolution/allocation-layer.ts";
import { fullNiche } from "#evolution/archive.ts";
import { ChallengerError, g2Entry } from "#evolution/challenger-arms.ts";
import { foldDefinitions } from "#evolution/definitions.ts";
import { challengerSeries, foldInFlight } from "#evolution/gates.ts";
import type { InFlight } from "#evolution/gates.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import type { SensitivityRow } from "#evolution/scans.ts";
import { trialsThisQuarter } from "#evolution/trials.ts";
import { foldVersions } from "#evolution/versions.ts";

export interface WeeklyReport {
  isoWeek: string; versionOrdinal: number; rulerLabel: string;
  counts: { promoted: number; rejected: number; insufficient: number; rolledBack: number; inFlight: number };
  vsLiteral: PairedResult & { days: number }; vsCash: PairedResult & { days: number };
  allocationChanges: string[];
  inFlight: { proposalId: string; scope: ScopeId; operator: string; phase: string; day: number; maxDays: number; diffSignals: number | null; estimate: number | null; verdict: string }[];
  observation: { scope: ScopeId; day: number; days: number }[]; nicheGaps: MarketState[];
  trialBudget: { scope: ScopeId; used: number; budget: number }[]; incomplete: { days: number; total: number }; llmCostCny: number | null;
  /** E5: the decision agent layer as it stands at the week's end (null = off); valueAdd = arm:incumbent − arm:rule on agent-on days. */
  agent: { on: boolean; configHash: string | null; requestedModel: string | null; responseModels: string[]; valueAdd: PairedResult & { days: number } } | null;
  /** E5: this week's LLM spend by role (null = no costed run of that role this week). */
  llmByRole: Record<LlmRole, number | null>;
}

/** `split` is accepted for the caller's convenience but unused: the report counts sealed weeks too (§11.5). */
export interface WeeklyReportContext { ruler: RulerV1; stats: StatsConfig; split: Split; prevTradingDay: (d: IsoDate) => IsoDate | null }

/**
 * The report's bootstrap settings come from the signed `stats.report` (final review I6; default a week of daily blocks,
 * 2000 resamples and a fixed seed, so the interval is reproducible). `alpha` per tail and the excluded-day ratio come from
 * the ruler's statistics too.
 */
const RULER_LABEL = "r1";

/** Where the report of `isoWeek` lives, relative to `<store>/evolution/<namespace>/`. No absolute path enters the ledger. */
export const reportPath = (isoWeek: string): string => `reports/${isoWeek}.md`;

const DAY_MS = 86_400_000;
const utc = (d: IsoDate): number => {
  const t = Date.parse(`${d}T00:00:00Z`);
  if (Number.isNaN(t)) throw new Error(`weekly report: invalid date ${d}`);
  return t;
};
const iso = (t: number): IsoDate => new Date(t).toISOString().slice(0, 10);

/** ISO-8601 week of a date as `YYYY-Www` (the year is the one of the week's Thursday). */
export function isoWeekOf(date: IsoDate): string {
  const t = utc(date), dow = new Date(t).getUTCDay() || 7;
  const thursday = t + (4 - dow) * DAY_MS;
  const year = new Date(thursday).getUTCFullYear();
  const week = Math.floor((thursday - Date.UTC(year, 0, 1)) / DAY_MS / 7) + 1;
  return `${year}-W${String(week).padStart(2, "0")}`;
}

/** Monday and Sunday of an ISO week. Throws on a malformed week or one the year does not have. */
export function isoWeekRange(isoWeek: string): { start: IsoDate; end: IsoDate } {
  const m = /^(\d{4})-W(\d{2})$/.exec(isoWeek);
  if (m === null) throw new Error(`weekly report: ${isoWeek} is not an ISO week (YYYY-Www)`);
  const year = Number(m[1]), week = Number(m[2]);
  const jan4 = Date.UTC(year, 0, 4), dow = new Date(jan4).getUTCDay() || 7;
  const monday = jan4 - (dow - 1) * DAY_MS + (week - 1) * 7 * DAY_MS;
  const range = { start: iso(monday), end: iso(monday + 6 * DAY_MS) };
  if (week < 1 || isoWeekOf(range.start) !== isoWeek) throw new Error(`weekly report: ${isoWeek} does not exist`);
  return range;
}

/** The records up to the end of the segment days <= `end`: the report describes the week as it stood at its close. */
function asOf(records: readonly LedgerRecord[], end: IsoDate): LedgerRecord[] {
  const out: LedgerRecord[] = [];
  for (const r of records) {
    if (r.type === "SegmentStarted" && r.payload.date > end) break;
    out.push(r);
  }
  return out;
}

const inWeek = (d: IsoDate, w: { start: IsoDate; end: IsoDate }): boolean => d >= w.start && d <= w.end;

function armSeries(records: readonly LedgerRecord[], armId: string): DailyScore[] {
  const out: DailyScore[] = [];
  for (const r of records) {
    if (r.type === "ArmDayScored" && r.payload.armId === armId && r.payload.profile === "base") {
      out.push({ date: r.payload.decisionDate, score: r.payload.score, complete: r.payload.status === "SCORED" });
    }
  }
  return out;
}

function paired(a: readonly DailyScore[], b: readonly DailyScore[], stats: StatsConfig): PairedResult & { days: number } {
  const boot = stats.report ?? REPORT_BOOTSTRAP_INITIAL;
  const opts: PairedOptions = { alpha: stats.g2NoReplay.alpha, blockLength: boot.blockLength, resamples: boot.resamples, seed: boot.seed, maxExcludedRatio: stats.g1.maxExcludedRatio };
  const r = pairedDailyDiff(a, b, opts);
  return { ...r, days: r.n + r.excluded };
}

const mean = (xs: readonly number[]): number | null => (xs.length === 0 ? null : xs.reduce((s, v) => s + v, 0) / xs.length);

/** The forward pair of an in-flight proposal: counted days, differing signals and the mean daily difference. */
function shadowOf(f: InFlight, records: readonly LedgerRecord[], after: IsoDate | null, stats: StatsConfig, agentCfg: (f: InFlight) => AgentConfig):
  { day: number; diffSignals: number | null; estimate: number | null } {
  if (after === null) return { day: 0, diffSignals: null, estimate: null };
  try {
    // An agent-scope proposal's pair comes from agent-scoring (challengerSeries has no agent kind): the same series G2 reads.
    const s = isAgentProposal(f.proposal)
      ? agentG2Series(records, f.proposal.proposalId, f.phase === "OBSERVATION" ? "OBSERVATION" : "G2", agentCfg(f), stats).series
      : challengerSeries(f, records, after);
    const a = alignPaired(s.challenger, s.incumbent, stats.g1.maxExcludedRatio);
    return { day: a.diffs.length, diffSignals: s.diffSignals, estimate: mean(a.diffs) };
  } catch (e) {
    // Final review minor: the report is a reader, never a gate; a pair that cannot be built (a challenger error, an agent
    // configuration that does not rebuild, agent scoring's own errors, a bad definition) is an empty row.
    if (e instanceof ChallengerError || e instanceof AgentPhaseError || isEvidenceError(e) || (isAgentProposal(f.proposal) && e instanceof Error)) {
      return { day: 0, diffSignals: null, estimate: null };
    }
    throw e;
  }
}

const VERDICT_LABEL: Record<string, string> = { CONTINUE: "继续", PASS: "通过", PAUSED: "暂停", DEFERRED: "推迟", BACKLOG: "积压" };

function allocationChanges(records: readonly LedgerRecord[], start: IsoDate): string[] {
  const tables = records.flatMap((r) => (r.type === "AllocationFrozen" ? [r.payload] : []));
  const after = tables.at(-1);
  if (after === undefined) return [];
  const before = tables.findLast((t) => t.basis.segment < start);
  const out: { state: string; playbook: string; text: string }[] = [];
  const cells = (t: typeof after | undefined): Map<string, boolean> => {
    const m = new Map<string, boolean>();
    for (const [pb, byState] of Object.entries(t?.applied.on ?? {})) for (const [st, on] of Object.entries(byState)) m.set(`${st}|${pb}`, on === true);
    return m;
  };
  const was = cells(before), now = cells(after);
  for (const key of new Set([...was.keys(), ...now.keys()])) {
    const a = was.get(key) ?? false, b = now.get(key) ?? false;
    if (a === b) continue;
    const [state, playbook] = key.split("|") as [string, string];
    out.push({ state, playbook, text: `${state} 下 ${playbook} ${b ? "开启" : "关闭"}` });
  }
  return out.sort((x, y) => (x.state < y.state ? -1 : x.state > y.state ? 1 : x.playbook < y.playbook ? -1 : x.playbook > y.playbook ? 1 : 0)).map((x) => x.text);
}

/**
 * The agent layer at the week's end. valueAdd is agentValueAdd (arm:incumbent − arm:rule on agent-on days; an incomplete day
 * is complete: false and counts as excluded) through E0's block bootstrap, against a zero series so the interval is of the
 * daily difference itself. Null when the layer is off.
 */
function agentSection(upto: readonly LedgerRecord[], version: VersionRegistered, defs: DefinitionLibrary, ctx: WeeklyReportContext, stats: StatsConfig): WeeklyReport["agent"] {
  const configHash = agentConfigHashOf(version);
  if (configHash === null) return null;
  const va = agentValueAdd(upto, ctx.prevTradingDay);
  const zero = va.map((d): DailyScore => ({ date: d.date, score: d.complete ? 0 : null, complete: d.complete }));
  const responseModels = [...new Set(upto.flatMap((r) => (r.type === "ModelIdentityObserved" && r.payload.agentConfigHash === configHash ? [r.payload.responseModel] : [])))].sort();
  return {
    on: true, configHash, requestedModel: defs.has(configHash) ? defs.agentConfig(configHash).requestedModel : null, responseModels,
    valueAdd: paired(va, zero, stats),
  };
}

export function buildWeeklyReport(records: readonly LedgerRecord[], isoWeek: string, ctx: WeeklyReportContext): WeeklyReport {
  const week = isoWeekRange(isoWeek);
  const upto = asOf(records, week.end);
  const stats = ctx.stats;

  // Totals count sealed weeks too (§11.5): nothing here looks at a data role.
  const counts = { promoted: 0, rejected: 0, insufficient: 0, rolledBack: 0, inFlight: 0 };
  let segDate: IsoDate | null = null;
  for (const r of upto) {
    if (r.type === "SegmentStarted") segDate = r.payload.date;
    else if (r.type === "GateVerdict" && inWeek(r.payload.date, week)) {
      const { gate, outcome } = r.payload;
      if (gate === "G2" && outcome === "PROMOTE") counts.promoted += 1;
      else if ((gate === "G1" && outcome === "VETO") || (gate === "G2" && outcome === "REJECT")) counts.rejected += 1;
      else if (gate === "G2" && outcome === "INSUFFICIENT") counts.insufficient += 1;
      else if (gate === "OBSERVATION" && outcome === "ROLLBACK") counts.rolledBack += 1;
    } else if (r.type === "Rollback" && r.payload.cause === "MONITOR" && segDate !== null && inWeek(segDate, week)) counts.rolledBack += 1;
  }

  const versionIdx = foldVersions(upto), defsUpto = foldDefinitions(upto, ctx.ruler);
  const agentCfg = (f: InFlight): AgentConfig => proposedAgentConfig(f.proposal, versionIdx, defsUpto, ctx.ruler);
  const inflight = foldInFlight(upto), lastVerdict = new Map<string, string>();
  for (const r of upto) if (r.type === "GateVerdict") lastVerdict.set(r.payload.proposalId, r.payload.outcome);
  const rows: WeeklyReport["inFlight"] = [], observation: WeeklyReport["observation"] = [];
  for (const f of inflight) {
    if (f.phase === "DONE") continue;
    if (f.phase === "OBSERVATION") {
      observation.push({ scope: f.proposal.scope, day: shadowOf(f, upto, f.promotedOn, stats, agentCfg).day, days: stats.observation.days });
      continue;
    }
    const entry = f.phase === "G2" ? g2Entry(upto, f.proposal.proposalId) : null;
    const s = shadowOf(f, upto, entry?.date ?? null, stats, agentCfg);
    const v = lastVerdict.get(f.proposal.proposalId);
    rows.push({
      proposalId: f.proposal.proposalId, scope: f.proposal.scope, operator: f.proposal.operator, phase: f.phase, day: s.day,
      maxDays: f.proposal.preregistration.maxDays, diffSignals: s.diffSignals, estimate: s.estimate,
      verdict: v === undefined ? "待判" : (VERDICT_LABEL[v] ?? v),
    });
  }
  counts.inFlight = rows.length;

  const incumbent = armSeries(upto, INCUMBENT_ARM_ID);
  const version = foldVersions(upto).current();
  const defs = foldDefinitions(upto, ctx.ruler);
  const alloc = version.scopes.allocation_config;
  const niche = alloc?.kind === "allocation_config" ? fullNiche(upto, version, defs, defs.allocationConfig(alloc.configHash)) : [];
  const states = [...new Set(niche.map((c) => c.state))].filter((s) => s !== "UNKNOWN");
  const nicheGaps = states.filter((s) => !niche.some((c) => c.state === s && c.mean !== null && c.mean > 0));

  let cost: number | null = null;
  const llmByRole: Record<LlmRole, number | null> = { PROPOSER: null, AGENT: null, ATTRIBUTOR: null };
  for (const r of upto) {
    if (r.type === "LlmRunRecorded" && inWeek(r.payload.date, week) && r.payload.costCny !== null) {
      cost = (cost ?? 0) + r.payload.costCny;
      llmByRole[r.payload.role] = (llmByRole[r.payload.role] ?? 0) + r.payload.costCny;
    }
  }
  const total = new Set(incumbent.map((d) => d.date));

  return {
    isoWeek, versionOrdinal: version.ordinal, rulerLabel: RULER_LABEL, counts,
    vsLiteral: paired(incumbent, armSeries(upto, LITERAL_ARM_ID), stats), vsCash: paired(incumbent, armSeries(upto, CASH_ARM_ID), stats),
    allocationChanges: allocationChanges(upto, week.start), inFlight: rows, observation, nicheGaps,
    trialBudget: [...new Set([...Object.keys(version.scopes), ...upto.flatMap((r) => (r.type === "ProposalSubmitted" ? [r.payload.proposal.scope] : []))])].sort().map((scope) => ({ scope, used: trialsThisQuarter(upto, scope, week.end), budget: stats.trials.quarterlyBudget }))
      .filter((t) => t.used > 0),
    incomplete: { days: new Set(incumbent.filter((d) => !d.complete).map((d) => d.date)).size, total: total.size },
    llmCostCny: cost, agent: agentSection(upto, version, defs, ctx, stats), llmByRole,
  };
}

const MINUS = "−";
const signed = (x: number, digits = 2): string => {
  const s = (Math.abs(x) * 100).toFixed(digits);
  return `${x < 0 && Number(s) !== 0 ? MINUS : "+"}${s}`;
};
const pct = (x: number | null): string => (x === null ? "—" : `${signed(x)}%`);
const bound = (x: number | null): string => (x === null ? "—" : signed(x));

const OPERATOR_LABEL: Record<Operator, string> = {
  param_patch: "参数", predicate_add: "条件增", predicate_remove: "条件删", allowed_states_patch: "状态集", exit_policy_patch: "退出",
  playbook_activate: "启用", playbook_retire: "退役", state_rule_patch: "状态规则", allocation_config_patch: "配比", agent_patch: "提示词", ablate: "消融",
};
const PHASE_LABEL: Record<string, string> = { G0: "审查", G1: "回放", G2: "影子" };

const interval = (r: PairedResult): string => `[${bound(r.lower)}, ${bound(r.upper)}]`;

/** An interval that crosses zero, or none at all, concludes nothing. */
function conclusion(r: PairedResult, better: string, worse: string): string {
  if (r.status !== "OK" || r.lower === null || r.upper === null) return "无结论";
  return r.lower > 0 ? better : r.upper < 0 ? worse : "无结论";
}

/** The per-role split, only when the decision agent was billed (an E4 report keeps its line unchanged). */
const roleSplit = (r: WeeklyReport): string =>
  r.llmByRole.AGENT === null ? "" : `（提议 ¥${(r.llmByRole.PROPOSER ?? 0).toFixed(2)}  代理 ¥${r.llmByRole.AGENT.toFixed(2)}  归因 ¥${(r.llmByRole.ATTRIBUTOR ?? 0).toFixed(2)}）`;

const agentLine = (r: WeeklyReport): string =>
  r.agent === null || !r.agent.on ? "代理层：关闭"
    : `代理 对 规则臂（前向 ${r.agent.valueAdd.days} 日）：日差 ${pct(r.agent.valueAdd.mean)}  ${interval(r.agent.valueAdd)}   ${conclusion(r.agent.valueAdd, "优于规则臂", "劣于规则臂")}`;

/** The design §15 layout, line by line. Ends with a newline; contains no date of generation. */
export function renderWeeklyReport(r: WeeklyReport): string {
  const c = r.counts;
  const lines = [
    `进化周报  ${r.isoWeek}    现役 v${r.versionOrdinal}    尺子 ${r.rulerLabel}`,
    `本周：晋级 ${c.promoted}  淘汰 ${c.rejected}  证据不足归档 ${c.insufficient}  回滚 ${c.rolledBack}  在途 ${c.inFlight}`,
    `现役 对 字面臂（前向 ${r.vsLiteral.days} 日）：日差 ${pct(r.vsLiteral.mean)}  ${interval(r.vsLiteral)}   ${conclusion(r.vsLiteral, "优于字面臂", "劣于字面臂")}`,
    `现役 对 现金：${r.vsCash.mean === null ? "—" : `${pct(r.vsCash.mean)}/日`}  ${interval(r.vsCash)}`,
    agentLine(r),
    `配比变化：${r.allocationChanges.length === 0 ? "无" : r.allocationChanges.join("；")}`,
  ];
  if (r.inFlight.length === 0) lines.push("在途：无");
  else {
    lines.push("在途：");
    for (const f of r.inFlight) {
      lines.push(`  ${f.proposalId}  ${f.scope}  ${OPERATOR_LABEL[f.operator as Operator] ?? f.operator}  ${PHASE_LABEL[f.phase] ?? f.phase} ${f.day}/${f.maxDays} 日   `
        + `差异信号 ${f.diffSignals ?? "—"}   估计 ${pct(f.estimate)}   ${f.verdict}`);
    }
  }
  lines.push(`观察期：${r.observation.length === 0 ? "无" : r.observation.map((o) => `${o.scope}（${o.day}/${o.days} 日）`).join("；")}`);
  lines.push(`生态位空缺：${r.nicheGaps.length === 0 ? "无" : r.nicheGaps.map((s) => `${s} 整行无正后验`).join("；")}`);
  lines.push(`试验预算：${r.trialBudget.length === 0 ? "本季无试验" : r.trialBudget.map((t) => `${t.scope} 本季已用 ${t.used}/${t.budget}`).join("；")}`);
  lines.push(`数据：不完整决策日 ${r.incomplete.days}/${r.incomplete.total}        LLM 花费：本周 ¥${r.llmCostCny === null ? "—" : r.llmCostCny.toFixed(2)}${roleSplit(r)}`);
  lines.push("注：淘汰 = G1 VETO + G2 REJECT，不含 G0 筛查否决");
  return `${lines.join("\n")}\n`;
}

/**
 * The sensitivity appendix (DEV-only diagnostic). It is NOT part of the hashed report: it depends on store coverage outside
 * the dataset hash, so it lives in `reports/<isoWeek>.sensitivity.md`, written best-effort after the segment commit.
 */
export function renderSensitivity(rows: readonly SensitivityRow[]): string {
  const lines = ["参数敏感性（开发段，诊断，不入账）"];
  if (rows.length === 0) lines.push("  无");
  for (const s of rows) lines.push(`  ${s.playbookId}  ${s.param}=${Number(s.value.toPrecision(6))}  开发段日均 ${pct(s.devMeanDayScore)}`);
  return `${lines.join("\n")}\n`;
}

/** Runs the diagnostic; any error becomes a one-line note. Never throws. */
export function bestEffortSensitivity(compute: () => readonly SensitivityRow[]): string {
  try {
    return renderSensitivity(compute());
  } catch (e) {
    const msg = (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);
    return `参数敏感性（开发段，诊断，不入账）\n  未生成：${msg}\n`;
  }
}

export const sensitivityPath = (isoWeek: string): string => `reports/${isoWeek}.sensitivity.md`;

/**
 * Agent rerun drift (E5 Task 10, design §14): how many of the original reviews a re-called model changed. A rerun is a new
 * experiment, never evidence: this report feeds no gate, no day score and no ledger. Signals the rerun did not review are
 * not counted (no pair); the shares are over the compared pairs. All originals must be one configuration's.
 */
export interface DriftReport { agentConfigHash: string; snapshots: number; signals: number; changed: number; changedShare: number }

export function driftReport(original: readonly AgentReviewed[], rerun: readonly { signalId: string; action: AgentAction }[]): DriftReport {
  const first = original[0];
  if (first === undefined) throw new Error("driftReport: no original reviews");
  const again = new Map<string, AgentAction>();
  for (const r of rerun) {
    if (again.has(r.signalId)) throw new Error(`driftReport: signal ${r.signalId} is in the rerun twice`);
    again.set(r.signalId, r.action);
  }
  const seen = new Set<string>(), snapshots = new Set<string>();
  let signals = 0, changed = 0;
  for (const o of original) {
    if (o.agentConfigHash !== first.agentConfigHash) throw new Error(`driftReport: originals of ${first.agentConfigHash} and ${o.agentConfigHash}`);
    if (seen.has(o.signalId)) throw new Error(`driftReport: signal ${o.signalId} is in the originals twice`);
    seen.add(o.signalId);
    const a = again.get(o.signalId);
    if (a === undefined) continue;
    signals += 1;
    snapshots.add(o.snapshotHash);
    if (a !== o.action) changed += 1;
  }
  return { agentConfigHash: first.agentConfigHash, snapshots: snapshots.size, signals, changed, changedShare: signals === 0 ? 0 : changed / signals };
}
