// A scripted writer of evolution ledgers, and the drill ledger written with it:
// what the mode tab shows as 合成演练 before the owner's own ledger exists. It
// writes with the engine's ledger writer, so a drill ledger is read through
// the same functions as a real one. The four playbooks are the real batch;
// the days' labels, the changes, the tables, the signals and their prices are
// made up, and the signal codes are ones no stock has.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadEngine, segmentsDir } from "./evolution-engine.mjs";

const BATCH = new URL("../packages/playbooks/data/batch-1.json", import.meta.url);
// Stands where a real ledger names its ruler, addendum and dataset.
const STAMP = createHash("sha256").update("lunhui-workbench-drill").digest("hex");
const PREREGISTRATION = { minDays: 10, minDiffSignals: 20, maxDays: 60 };
const scopeOf = (playbookId) => `playbook:${playbookId}`;

/**
 * Writes a ledger under `dir` one segment at a time: genesis(date) first, then
 * day(date, next, script) in date order, `next` being the trading day after
 * `date`. A day's script:
 *   state     the market's label that day (UNKNOWN when left out)
 *   signals   [{ playbookId, code, entry, priority?, exit? }], for `next`
 *   activate  playbook ids switched on from `next`
 *   change    { playbookId, operator, diff, edit(def) -> def }: a changed
 *             definition adopted from `next`; `diff` is the operator's own
 *             shape in contracts/proposal.schema.json
 *   rollback  the playbook whose last adopted change is withdrawn from `next`
 *   table     { playbookId: { state: share } }: the budget table frozen for
 *             `next`; an allowed state of an active playbook that it leaves
 *             out, or gives 0, is switched off
 *   observed  playbook ids whose adopted changes pass their observation
 *   propose   [{ playbookId, operator, diff, edit(def) -> def }]: a change
 *             submitted and through G0, waiting in G2 (nothing changes yet)
 *   settle    [{ signalId, status, r?, buy?: { date, cents }, sell?: { date,
 *             cents, reason }, tags? }]: outcomes that became final today
 *   score     [{ playbookId, decisionDate }]: that playbook's day, scored with
 *             the engine's playbookDayScore over its settled signals
 *   extra     more events, written at the end of the day's records
 * An adoption is written as the engine writes one: ProposalSubmitted, G0 PASS,
 * G2 PROMOTE, Promotion; a withdrawal with OBSERVATION ROLLBACK.
 * A script that names an unknown playbook, gives a share where the playbook is
 * not active or not allowed, withdraws where nothing was adopted, or scores a
 * day with a signal not yet settled, throws RangeError and writes no segment.
 * `rulerHash` stamps the segments (the drill uses r1's, so the workbench finds
 * its k); `k` is the signals each playbook takes in a scored day.
 */
export async function createLedgerBuilder({ dir, namespace = "main", engine, rulerHash = STAMP, k = 2 }) {
  engine ??= await loadEngine();
  const segments = segmentsDir(dir, namespace);
  const registry = engine.buildRegistry(JSON.parse(readFileSync(BATCH, "utf8")));
  const registrations = engine.toRegistrations(registry);
  const ruleVersion = engine.stateRulesVersion(engine.STATE_RULES_V1);
  const allocationHash = engine.defHashOf("allocation_config", engine.ALLOCATION_CONFIG_INITIAL);
  // Every playbook definition stored so far, by its hash.
  const defs = new Map(registry.entries.map((entry, i) => [registrations[i].playbookHash, entry.def]));
  let head;
  let nextSeq = 1;
  let version = null;
  // The proposal of each playbook's last adopted change, until it is withdrawn.
  let adopted = new Map();
  // The adopted proposals of each playbook still in observation.
  let observing = new Map();
  // Every signal and outcome written so far, by signal id.
  const allSignals = new Map(), allOutcomes = new Map();
  const verdict = (proposalId, gate, date, outcome) => ({
    type: "GateVerdict",
    payload: { proposalId, gate, date, outcome, reasons: [], stats: {}, alphaUsed: null, trialIndex: null, prediction: null },
  });

  // An event may be a function of the chain's head just before it.
  function write(date, events) {
    mkdirSync(segments, { recursive: true });
    const writer = engine.LedgerWriter.create(
      engine.segmentPath(segments, date),
      head === undefined ? undefined : { prevHash: head, firstSeq: nextSeq },
    );
    try {
      for (const event of events) writer.append(typeof event === "function" ? event(writer.head) : event);
      writer.commit();
    } catch (error) {
      writer.abort();
      throw error;
    }
    head = writer.head;
    nextSeq += events.length;
  }
  const started = (date) => ({
    type: "SegmentStarted",
    payload: { date, rulerHash, addendumHash: STAMP, datasetHash: STAMP, stateRuleVersion: ruleVersion, env: "shadow" },
  });
  function scopeIn(current, playbookId) {
    const scope = current.scopes[scopeOf(playbookId)];
    if (scope?.kind !== "playbook") throw new RangeError(`unknown playbook: ${playbookId}`);
    return scope;
  }

  function genesis(date) {
    const events = [started(date)];
    const scopes = {};
    registry.entries.forEach((entry, i) => {
      const registration = registrations[i];
      events.push({ type: "DefinitionStored", payload: { defHash: registration.playbookHash, kind: "playbook", body: structuredClone(entry.def) } });
      events.push({ type: "PlaybookRegistered", payload: registration });
      scopes[scopeOf(registration.playbookId)] = { kind: "playbook", playbookId: registration.playbookId, playbookHash: registration.playbookHash, status: "shadow" };
    });
    events.push({ type: "DefinitionStored", payload: { defHash: engine.defHashOf("state_rules", engine.STATE_RULES_V1), kind: "state_rules", body: structuredClone(engine.STATE_RULES_V1) } });
    events.push({ type: "DefinitionStored", payload: { defHash: allocationHash, kind: "allocation_config", body: structuredClone(engine.ALLOCATION_CONFIG_INITIAL) } });
    scopes.state_rules = { kind: "state_rules", ruleVersion };
    scopes.allocation_config = { kind: "allocation_config", configHash: allocationHash };
    scopes.agent = { kind: "agent", configHash: null };
    const first = engine.genesisVersion({ scopes, rulerHash, riskPolicyVersion: "drill", effectiveDate: date });
    events.push({ type: "VersionRegistered", payload: first });
    write(date, events);
    version = first;
  }

  function day(date, next, {
    state = "UNKNOWN", signals = [], activate = [], change, rollback, table = {}, observed = [], propose = [], settle = [], score = [], extra = [],
  } = {}) {
    if (!version) throw new RangeError("genesis() comes before the first day");
    // Worked out on a copy: the builder's own state moves only once the segment is written.
    let current = version;
    const stored = new Map();
    const adoptedNow = new Map(adopted);
    const observingNow = new Map([...observing].map(([playbookId, ids]) => [playbookId, [...ids]]));
    const signalsNow = new Map(), outcomesNow = new Map();
    const events = [started(date), { type: "MarketStateLabeled", payload: { date, state, candidate: state, ruleVersion } }];

    for (const { playbookId, code, entry, priority = 1, exit } of signals) {
      const { playbookHash } = scopeIn(current, playbookId);
      const payload = {
        signalId: `${playbookId}:${date}:${code}`, playbookId, playbookHash, code, signalDate: date, decisionDate: next, priority,
        entry, exit: exit ?? structuredClone(defs.get(playbookHash).exit), state: { state, ruleVersion }, snapshotId: `drill:${date}`, env: "shadow",
      };
      signalsNow.set(payload.signalId, payload);
      events.push({ type: "SignalEmitted", payload });
    }
    const signalOf = (signalId) => signalsNow.get(signalId) ?? allSignals.get(signalId);
    for (const { signalId, status, r = null, buy = null, sell = null, tags = [] } of settle) {
      const signal = signalOf(signalId);
      if (!signal) throw new RangeError(`no signal ${signalId} to settle`);
      const passive = signal.entry.mode === "PASSIVE_LIMIT";
      const payload = {
        signalId, rulerHash, profile: "base", status,
        fillModel: status !== "FILLED" ? null : passive && !sell ? "D_PASSIVE" : "D_OPEN_APPROX",
        entry: buy ? { date: buy.date, priceCents: buy.cents, basis: passive ? "PASSIVE_LIMIT" : "OPEN_SLIPPED" } : null,
        exit: sell ? { date: sell.date, priceCents: sell.cents, basis: "OPEN_SLIPPED", reason: sell.reason } : null,
        blockedDays: 0, corporateActionFactor: 1, r: status === "FILLED" ? r : null, b: null, a: null, tags: [...tags],
        touchedDates: buy ? [buy.date, sell?.date ?? buy.date] : null,
      };
      outcomesNow.set(signalId, payload);
      events.push({ type: "OutcomeSettled", payload });
    }
    for (const { playbookId, decisionDate } of score) {
      const own = [...allSignals.values(), ...signalsNow.values()].filter((signal) => signal.playbookId === playbookId && signal.decisionDate === decisionDate);
      if (!own.length) throw new RangeError(`no signals of ${playbookId} for ${decisionDate}`);
      const result = engine.playbookDayScore(own, new Map([...allOutcomes, ...outcomesNow]), k);
      if (result.status === "PENDING") throw new RangeError(`${playbookId} on ${decisionDate} still has a signal to settle`);
      events.push({
        type: "PlaybookDayScored",
        payload: { playbookId, playbookHash: own[0].playbookHash, decisionDate, profile: "base", status: result.status, score: result.score, selected: result.selected },
      });
    }

    const adopt = (playbookId, operator, diff, newDef) => {
      const scope = scopeOf(playbookId);
      const body = {
        scope, operator, diff,
        hypothesis: { text: `${operator} ${playbookId}`, direction: "UP", magnitude: null, states: [] },
        basis: { ledgerRefs: [], tags: [], passages: [] },
        preregistration: PREREGISTRATION,
        source: operator === "playbook_activate" ? "ACTIVATION_SCAN" : "HUMAN",
        submittedOn: date, baseVersionId: current.versionId, newDef, channel: "NO_REPLAY",
      };
      const proposal = { proposalId: engine.proposalIdOf(body), ...body };
      const to = engine.promoteScope(current, scope, newDef, { proposalId: proposal.proposalId, effectiveDate: next });
      events.push({ type: "ProposalSubmitted", payload: { proposal } });
      events.push(verdict(proposal.proposalId, "G0", date, "PASS"), verdict(proposal.proposalId, "G2", date, "PROMOTE"));
      events.push({ type: "Promotion", payload: { proposalId: proposal.proposalId, scope, fromVersionId: current.versionId, toVersionId: to.versionId, effectiveDate: next } });
      events.push({ type: "VersionRegistered", payload: to });
      current = to;
      adoptedNow.set(playbookId, proposal.proposalId);
      observingNow.set(playbookId, [...(observingNow.get(playbookId) ?? []), proposal.proposalId]);
    };
    for (const playbookId of observed) {
      scopeIn(current, playbookId);
      for (const proposalId of observingNow.get(playbookId) ?? []) events.push(verdict(proposalId, "OBSERVATION", date, "PASSED"));
      observingNow.delete(playbookId);
    }
    for (const playbookId of activate) {
      const scope = scopeIn(current, playbookId);
      adopt(playbookId, "playbook_activate", { status: { from: scope.status, to: "active" } }, { ...scope, status: "active" });
    }
    if (change) {
      const scope = scopeIn(current, change.playbookId);
      const def = change.edit(structuredClone(defs.get(scope.playbookHash)));
      const playbookHash = engine.playbookHash(def);
      stored.set(playbookHash, def);
      events.push({ type: "DefinitionStored", payload: { defHash: playbookHash, kind: "playbook", body: structuredClone(def) } });
      adopt(change.playbookId, change.operator, change.diff, { ...scope, playbookHash });
    }
    if (rollback) {
      scopeIn(current, rollback);
      const scope = scopeOf(rollback);
      const proposalId = adoptedNow.get(rollback);
      if (!proposalId) throw new RangeError(`${rollback} has no adopted change to withdraw`);
      const to = engine.rollbackScope(current, scope, { effectiveDate: next, proposalId });
      if (observingNow.get(rollback)?.includes(proposalId)) {
        events.push(verdict(proposalId, "OBSERVATION", date, "ROLLBACK"));
        observingNow.set(rollback, observingNow.get(rollback).filter((id) => id !== proposalId));
      }
      events.push({ type: "Rollback", payload: { scope, fromVersionId: current.versionId, toVersionId: to.versionId, effectiveDate: next, cause: "OBSERVATION", proposalId } });
      events.push({ type: "VersionRegistered", payload: to });
      current = to;
      adoptedNow.delete(rollback);
    }
    for (const { playbookId, operator, diff, edit } of propose) {
      const scope = scopeIn(current, playbookId);
      const def = edit(structuredClone(defs.get(scope.playbookHash)));
      const body = {
        scope: scopeOf(playbookId), operator, diff,
        hypothesis: { text: `${operator} ${playbookId}`, direction: "UP", magnitude: null, states: [] },
        basis: { ledgerRefs: [], tags: [], passages: [] },
        preregistration: PREREGISTRATION, source: "HUMAN", submittedOn: date, baseVersionId: current.versionId,
        newDef: { ...scope, playbookHash: engine.playbookHash(def) }, channel: "NO_REPLAY",
      };
      const proposal = { proposalId: engine.proposalIdOf(body), ...body };
      events.push({ type: "ProposalSubmitted", payload: { proposal } }, verdict(proposal.proposalId, "G0", date, "PASS"));
    }

    const applied = { on: {}, shares: {} };
    const defOf = (playbookHash) => stored.get(playbookHash) ?? defs.get(playbookHash);
    for (const [playbookId, shares] of Object.entries(table)) {
      const scope = scopeIn(current, playbookId);
      const allowed = defOf(scope.playbookHash).allowedStates;
      for (const [mode, share] of Object.entries(shares)) {
        if (share > 0 && (scope.status !== "active" || !allowed.includes(mode)))
          throw new RangeError(`${playbookId} cannot have a share in ${mode} on ${next}`);
      }
    }
    for (const scope of Object.values(current.scopes)) {
      if (scope.kind !== "playbook" || scope.status !== "active") continue;
      applied.on[scope.playbookId] = {};
      applied.shares[scope.playbookId] = {};
      for (const mode of defOf(scope.playbookHash).allowedStates) {
        const share = table[scope.playbookId]?.[mode] ?? 0;
        applied.on[scope.playbookId][mode] = share > 0;
        applied.shares[scope.playbookId][mode] = share;
      }
    }
    events.push((headNow) => ({
      type: "AllocationFrozen",
      payload: {
        effectiveDate: next, versionId: current.versionId, mode: "ADAPTIVE", adaptive: structuredClone(applied), static: structuredClone(applied),
        applied, configHash: allocationHash, basis: { segment: date, head: headNow },
      },
    }));
    events.push(...extra);
    write(date, events);
    version = current;
    adopted = adoptedNow;
    observing = observingNow;
    for (const [signalId, signal] of signalsNow) allSignals.set(signalId, signal);
    for (const [signalId, outcome] of outcomesNow) allOutcomes.set(signalId, outcome);
    for (const [playbookHash, def] of stored) defs.set(playbookHash, def);
  }

  return { genesis, day };
}

const S01 = "S01-D-core-repair", YIN = "R05-D-first-yin", SHADOW = "R05-D-upper-shadow", R06 = "R06-D-old-dragon-platform";
/** How many trading days before its plan day the drill's story takes. */
export const DRILL_DAYS = 11;

/**
 * The drill's own prices for its signals: these codes are no stock's, so they
 * are never asked of the quote source. `last` and `low` are in yuan.
 */
export const DRILL_QUOTES = new Map([
  ["sh609901", { name: "演练甲", last: 12.05, changePercent: 0.4, low: 11.9, open: 12.1 }],
  ["sh609902", { name: "演练乙", last: 9.05, changePercent: 2.6, low: 8.95, open: 9.1 }],
  ["sh609903", { name: "演练丙", last: 21.52, changePercent: -1.3, low: 21.5, open: 21.8 }],
  ["sh609904", { name: "演练丁", last: 5.31, changePercent: -0.9, low: 5.25, open: 5.35 }],
  ["sh609911", { name: "演练戊", last: 15.3, changePercent: 1.2, low: 15, open: 15.1 }],
  ["sh609912", { name: "演练己", last: 19.85, changePercent: -0.8, low: 19.7, open: 20.05 }],
]);

const R1 = new URL("../packages/evaluation/rulers/r1.json", import.meta.url);
const MINUS = "\u2212";

// The ISO week of a date (YYYY-Www).
function isoWeek(date) {
  const day = new Date(`${date}T00:00:00Z`);
  const weekday = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - weekday);
  const yearStart = Date.UTC(day.getUTCFullYear(), 0, 1);
  return `${day.getUTCFullYear()}-W${String(Math.ceil(((day - yearStart) / 86_400_000 + 1) / 7)).padStart(2, "0")}`;
}

/**
 * Writes the drill ledger under `dir`: the last eleven of `days` (trading
 * days, oldest first, ending the trading day before `planDate`). Over them the
 * four playbooks are switched on, one is paused and comes back, one change is
 * adopted and withdrawn, and the last day leaves a table and four signals for
 * `planDate`. Signals of earlier days settle along the way, so the evolution
 * tab has results, days still waiting, a corrected day to reconcile (its
 * corrections and touch are made up and returned, they are in no file) and a
 * weekly report. Rejects with RangeError, writing nothing, when there are
 * fewer than eleven days or they do not run in order up to `planDate`.
 * Answers { corrections, touches }: the drill's own past corrections (as
 * corrections.jsonl would hold them) and Map date -> Map signalId -> touch.
 */
export async function writeDrill({ dir, days, planDate, engine }) {
  const run = Array.isArray(days) ? days.slice(-DRILL_DAYS) : [];
  if (run.length < DRILL_DAYS || [...run, planDate].some((day, i, all) => typeof day !== "string" || (i > 0 && day <= all[i - 1])))
    throw new RangeError(`the drill needs ${DRILL_DAYS} trading days in order before its plan day`);
  engine ??= await loadEngine();
  // The segments name r1, so the workbench finds how many signals a playbook takes.
  const rulerHash = engine.sha256Hex(engine.canonicalJson(JSON.parse(readFileSync(R1, "utf8"))));
  const builder = await createLedgerBuilder({ dir, engine, rulerHash });
  const next = (i) => run[i + 1] ?? planDate;
  const id = (i, playbookId, code) => `${playbookId}:${run[i]}:${code}`;
  const open = (cents) => ({ mode: "OPEN_MARKETABLE", upperBoundCents: cents });
  const resting = (cents) => ({ mode: "PASSIVE_LIMIT", limitCents: cents });
  // The weekly report, written on the last run day of an ISO week (the latest one there is).
  const reportDay = [...run.keys()].reverse().find((i) => isoWeek(run[i]) !== isoWeek(next(i)));
  const week = reportDay === undefined ? null : isoWeek(run[reportDay]);
  const report = week && [
    `进化周报  ${week}    现役 v7    尺子 r1（合成演练）`,
    "本周：晋级 1  淘汰 0  证据不足归档 0  回滚 1  在途 1",
    `现役 对 字面臂（前向 7 日）：日差 +0.12%  [${MINUS}0.21, +0.45]  无结论`,
    `现役 对 现金：+0.08%/日  [${MINUS}0.10, +0.26]`,
    "代理层：关闭",
    "配比变化：无",
    "在途：无",
    "",
  ].join("\n");
  const reportEvents = (i) => (i === reportDay
    ? [{ type: "WeeklyReportWritten", payload: { isoWeek: week, sha256: createHash("sha256").update(report).digest("hex"), path: `reports/${week}.md` } }]
    : []);
  if (week) {
    mkdirSync(join(dir, "evolution", "main", "reports"), { recursive: true });
    writeFileSync(join(dir, "evolution", "main", "reports", `${week}.md`), report);
  }
  const day = (i, script) => builder.day(run[i], next(i), script);
  const early = { [S01]: { REPAIR: 0.2, EXPANSION: 0.22 }, [R06]: { IGNITION: 0.1, REPAIR: 0.12, EXPANSION: 0.08 } };
  const full = { ...early, [YIN]: { REPAIR: 0.1, EXPANSION: 0.15 }, [SHADOW]: { IGNITION: 0.12, REPAIR: 0.08, EXPANSION: 0.1 } };
  const paused = { ...early, [YIN]: { REPAIR: 0.1, EXPANSION: 0.15 } };
  const narrowed = { ...early, [YIN]: { REPAIR: 0.12 } };
  const back = { ...narrowed, [SHADOW]: { IGNITION: 0.14, EXPANSION: 0.1 } };
  const last = {
    [S01]: { REPAIR: 0.22, EXPANSION: 0.25 },
    [YIN]: { REPAIR: 0.12, EXPANSION: 0.18 },
    [SHADOW]: { IGNITION: 0.14, EXPANSION: 0.1 },
    [R06]: { IGNITION: 0.11, REPAIR: 0.15 },
  };
  builder.genesis(run[0]);
  day(1, { state: "CHAOS", activate: [S01, R06], table: early, extra: reportEvents(1) });
  day(2, { state: "IGNITION", activate: [YIN, SHADOW], table: full, extra: reportEvents(2) });
  day(3, { state: "EXPANSION", table: full, extra: reportEvents(3) });
  day(4, { state: "EXPANSION", table: paused, extra: reportEvents(4) });
  day(5, {
    state: "CLIMAX", observed: [S01, R06],
    change: { playbookId: YIN, operator: "allowed_states_patch", diff: { add: [], remove: ["EXPANSION"] }, edit: (def) => ({ ...def, allowedStates: ["REPAIR"] }) },
    table: narrowed, extra: reportEvents(5),
  });
  day(6, {
    state: "RETREAT", table: narrowed, extra: reportEvents(6),
    signals: [{ playbookId: YIN, code: "sh609921", priority: 2, entry: open(1000) }, { playbookId: YIN, code: "sh609922", priority: 1, entry: open(800) }],
  });
  day(7, {
    state: "RETREAT", table: back, extra: reportEvents(7),
    signals: [{ playbookId: SHADOW, code: "sh609931", entry: open(600) }, { playbookId: R06, code: "sh609933", entry: resting(1800) }],
    settle: [{ signalId: id(6, YIN, "sh609922"), status: "UNFILLABLE", tags: ["ABOVE_PLAN_BAND"] }],
  });
  day(8, {
    state: "REPAIR", rollback: YIN, table: { ...last, [YIN]: { REPAIR: 0.12, EXPANSION: 0.15 } }, extra: reportEvents(8),
    signals: [
      { playbookId: S01, code: "sh609911", priority: 2, entry: open(1500) },
      { playbookId: YIN, code: "sh609913", entry: open(1300) },
      { playbookId: R06, code: "sh609912", entry: resting(2000) },
    ],
    settle: [
      { signalId: id(6, YIN, "sh609921"), status: "FILLED", r: 0.034, buy: { date: run[7], cents: 950 }, sell: { date: run[8], cents: 985, reason: "TIME" } },
      { signalId: id(7, R06, "sh609933"), status: "UNFILLABLE", tags: ["PASSIVE_NOT_REACHED"] },
    ],
    score: [{ playbookId: YIN, decisionDate: run[7] }, { playbookId: R06, decisionDate: run[8] }],
  });
  day(9, {
    state: "REPAIR", table: last, observed: [SHADOW, YIN], extra: reportEvents(9),
    propose: [{ playbookId: S01, operator: "param_patch", diff: { params: { divergeDrop: -0.06 } }, edit: (def) => ({ ...def, params: { ...def.params, divergeDrop: -0.06 } }) }],
    settle: [{ signalId: id(7, SHADOW, "sh609931"), status: "FILLED", r: -0.012, buy: { date: run[8], cents: 590 }, sell: { date: run[9], cents: 583, reason: "TIME" } }],
    score: [{ playbookId: SHADOW, decisionDate: run[8] }],
  });
  day(10, {
    state: "REPAIR",
    table: last,
    settle: [{ signalId: id(8, YIN, "sh609913"), status: "FILLED", r: 0.021, buy: { date: run[9], cents: 1250 }, sell: { date: run[10], cents: 1276, reason: "TIME" } }],
    score: [{ playbookId: YIN, decisionDate: run[9] }],
    extra: [
      { type: "MonitorChecked", payload: { monitor: "ADAPTIVE_VS_STATIC", date: run[10], status: "ARMED", armedDays: 6, stat: { n: 6, mean: 0.0004, z: 0.3 }, action: null } },
      ...reportEvents(10),
    ],
    signals: [
      { playbookId: S01, code: "sh609901", priority: 3, entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 1260 } },
      { playbookId: YIN, code: "sh609902", priority: 2, entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 882 } },
      { playbookId: R06, code: "sh609903", priority: 2, entry: { mode: "PASSIVE_LIMIT", limitCents: 2136 } },
      { playbookId: SHADOW, code: "sh609904", priority: 1, entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 547 } },
    ],
  });

  // The drill's own past corrections: run[7] switched to REPAIR before the
  // open (its day is settled: reconciled), run[9] given up mid-morning (two of
  // its signals are still held: waiting).
  const at = (date, time) => new Date(`${date}T${time}:00+08:00`).toISOString();
  const correction = (n, date, time, action, from, to, base, frozenOn) =>
    ({ id: `drill-correction-${n}`, opId: `drill-op-${n}`, at: at(date, time), date, action, from, to, base, frozenOn, versionId: "drill" });
  return {
    corrections: [
      correction(1, run[7], "09:20", "switch", "RETREAT", "REPAIR", "RETREAT", run[6]),
      correction(2, run[9], "10:30", "abandon", "REPAIR", null, "REPAIR", run[8]),
    ],
    touches: new Map([[run[9], new Map([[id(8, R06, "sh609912"), { from: at(run[9], "10:20"), to: at(run[9], "10:41") }]])]]),
  };
}
