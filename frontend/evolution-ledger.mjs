// Reads an evolution store into what the workbench shows: the plan frozen for
// a day (the mode it starts from, each mode's row of budgets, the playbooks,
// that day's signals) and the changes the ledger made. Everything is folded
// with the engine's own read functions; nothing here writes to the store.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadEngine, segmentsDir } from "./evolution-engine.mjs";

/** The engine's seven market states, in the order the workbench lists them. */
export const MODES = ["CHAOS", "IGNITION", "EXPANSION", "CLIMAX", "RETREAT", "REPAIR", "UNKNOWN"];

const NO_LEDGER = "这个位置还没有进化账本。";
const UNREADABLE = "进化账本读不出来，可能被改动过或者只写了一半。";
const PLAYBOOK_SCOPE = /^playbook:/;
// The rulers kept with the engine; a store keeps the ones a revision brought in.
const REPO_RULERS = new URL("../packages/evaluation/rulers/", import.meta.url).pathname;
// Outcomes the engine may still change.
const NOT_FINAL = new Set(["OPEN", "EXIT_BLOCKED"]);

/**
 * How many signals each playbook takes in a day (the ruler's slotsPerPlaybook)
 * under the ruler whose hash is `rulerHash`, looked up in the JSON files of
 * `dirs`, an object or one level inside; null when none matches.
 */
function slotsFor(engine, rulerHash, dirs) {
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter((file) => file.endsWith(".json")).sort()) {
      let body;
      try {
        body = JSON.parse(readFileSync(join(dir, name), "utf8"));
      } catch {
        continue;
      }
      for (const candidate of [body, ...Object.values(body ?? {})]) {
        if (candidate && typeof candidate === "object" && Number.isInteger(candidate.slotsPerPlaybook) &&
            engine.sha256Hex(engine.canonicalJson(candidate)) === rulerHash) return candidate.slotsPerPlaybook;
      }
    }
  }
  return null;
}
const unavailable = (problem) => ({
  problem, lastDay: null, latestPlanDate: null, planFor: () => null, changes: [],
  k: null, runnerDays: [], settledOn: () => [], unsettled: () => [], dayInputs: () => null, planDates: [], signals: () => [],
  inFlight: [], versions: [], monitors: {}, reports: [], library: [],
});

/** The problem to show when the ledger, or one day's plan in it, cannot be read. */
export const unreadable = (error) => ({ code: "UNREADABLE", message: `${UNREADABLE}原始原因：${String(error?.message ?? error).slice(0, 300)}` });

// What decides whether the files have to be read again.
function fingerprint(files) {
  return files.map(({ path }) => {
    const { size, mtimeMs } = statSync(path);
    return `${path}:${size}:${mtimeMs}`;
  }).join("|");
}

// Why a playbook has no budget in a mode; null when it has one.
function reasonFor(scope, def, mode, applied, share) {
  if (scope.status === "shadow") return "observing";
  if (scope.status !== "active") return "retired";
  if (!def.allowedStates.includes(mode)) return "not-allowed";
  if (share > 0) return null;
  return applied.on[scope.playbookId]?.[mode] === false ? "paused" : "no-budget";
}

function fold(engine, records, rulerDirs) {
  const versions = engine.foldVersions(records);
  const defs = engine.foldDefinitions(records);
  const labels = engine.labelsAsOfDay(records, versions);
  const byVersionId = new Map(versions.versions.map((version) => [version.versionId, version]));
  // Playbooks in the order the ledger first registered them.
  const order = [];
  const tables = [];
  const signals = [];
  const proposals = new Map();
  const runnerDays = [];
  const outcomes = new Map(); // signalId -> { outcome, day }: the last one written, and in which day's segment
  const dayScores = new Map(); // `${playbookHash}|${decisionDate}` -> the day as scored
  const monitors = {};
  const reports = [];
  let lastDay = null, rulerHash = null;
  for (const { type, payload } of records) {
    if (type === "SegmentStarted") {
      lastDay = payload.date;
      rulerHash = payload.rulerHash;
      if (!runnerDays.includes(payload.date)) runnerDays.push(payload.date);
    } else if (type === "PlaybookRegistered" && !order.includes(payload.playbookId)) order.push(payload.playbookId);
    else if (type === "AllocationFrozen") tables.push(payload);
    else if (type === "SignalEmitted") signals.push(payload);
    else if (type === "ProposalSubmitted") proposals.set(payload.proposal.proposalId, payload.proposal);
    else if (type === "OutcomeSettled") outcomes.set(payload.signalId, { outcome: payload, day: lastDay });
    else if (type === "PlaybookDayScored") dayScores.set(`${payload.playbookHash}|${payload.decisionDate}`, payload);
    else if (type === "MonitorChecked") monitors[payload.monitor] = { date: payload.date, status: payload.status, stat: payload.stat, action: payload.action };
    else if (type === "WeeklyReportWritten") reports.unshift({ ...payload, date: lastDay });
  }
  const rank = (playbookId) => {
    const at = order.indexOf(playbookId);
    return at < 0 ? order.length : at;
  };
  const scopesOf = (version) =>
    Object.values(version.scopes).filter((scope) => scope.kind === "playbook").sort((a, b) => rank(a.playbookId) - rank(b.playbookId));
  const defOf = (scope) => defs.playbook(scope.playbookHash).def;
  const titleOf = (playbookId) => {
    const scope = versions.current().scopes[`playbook:${playbookId}`];
    return scope?.kind === "playbook" ? defOf(scope).title : playbookId;
  };

  function planFor(date) {
    const frozen = tables.findLast((table) => table.effectiveDate === date);
    if (!frozen) return null;
    const version = byVersionId.get(frozen.versionId) ?? versions.at(date);
    const scopes = scopesOf(version);
    // The signals count only when they come from the definition in force on the day they were emitted.
    const emitting = versions.at(frozen.basis.segment);
    const inForce = (signal) => emitting.scopes[`playbook:${signal.playbookId}`]?.playbookHash === signal.playbookHash;
    return {
      date,
      frozenOn: frozen.basis.segment,
      base: labels.get(frozen.basis.segment) ?? "UNKNOWN",
      tableMode: frozen.mode,
      versionId: frozen.versionId,
      playbooks: scopes.map((scope) => {
        const def = defOf(scope);
        return { id: scope.playbookId, title: def.title, status: scope.status, allowedStates: [...def.allowedStates], entry: structuredClone(def.entry), exit: { ...def.exit } };
      }),
      rows: Object.fromEntries(MODES.map((mode) => [mode, scopes.map((scope) => {
        const share = engine.sharesFor(frozen.applied, scope.playbookId, mode);
        const reason = reasonFor(scope, defOf(scope), mode, frozen.applied, share);
        return { playbookId: scope.playbookId, share: reason ? 0 : share, reason };
      })])),
      signals: signals
        .filter((signal) => signal.decisionDate === date && inForce(signal))
        .sort((a, b) => rank(a.playbookId) - rank(b.playbookId) || b.priority - a.priority || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
        .map(({ signalId, playbookId, code, priority, entry, exit }) => ({ signalId, playbookId, code, priority, entry: { ...entry }, exit: { ...exit } })),
    };
  }

  const titleOfSignal = (signal) => titleOf(signal.playbookId);
  // A signal counts when it comes from the definition in force on the day it was emitted.
  const emittedInForce = (signal) => {
    try {
      return versions.at(signal.signalDate).scopes[`playbook:${signal.playbookId}`]?.playbookHash === signal.playbookHash;
    } catch {
      return false;
    }
  };
  const describe = (signal) => ({
    signalId: signal.signalId, code: signal.code, playbookId: signal.playbookId, title: titleOfSignal(signal),
    signalDate: signal.signalDate, decisionDate: signal.decisionDate, entry: { ...signal.entry }, exit: { ...signal.exit },
  });

  /** The outcomes that became final in `date`'s run, each with its signal. */
  function settledOn(date) {
    const bySignal = new Map(signals.map((signal) => [signal.signalId, signal]));
    return [...outcomes.values()]
      .filter(({ outcome, day }) => day === date && !NOT_FINAL.has(outcome.status) && bySignal.has(outcome.signalId))
      .map(({ outcome }) => ({
        ...describe(bySignal.get(outcome.signalId)), status: outcome.status, r: outcome.r, tags: [...outcome.tags],
        buy: outcome.entry && { date: outcome.entry.date, cents: outcome.entry.priceCents },
        sell: outcome.exit && { date: outcome.exit.date, cents: outcome.exit.priceCents, reason: outcome.exit.reason },
      }));
  }
  /** The signals of the definitions in force with no final outcome yet. */
  function unsettled() {
    return signals.filter((signal) => emittedInForce(signal) && (!outcomes.has(signal.signalId) || NOT_FINAL.has(outcomes.get(signal.signalId).outcome.status))).map(describe);
  }
  /** What reconcileDay needs of the ledger for decision day `date`; null without a table for it. */
  function dayInputs(date) {
    const plan = planFor(date);
    if (!plan) return null;
    const share = new Map(Object.entries(plan.rows).flatMap(([mode, row]) => row.map((item) => [`${item.playbookId}|${mode}`, item.share])));
    const daySignals = signals.filter((signal) => signal.decisionDate === date && emittedInForce(signal));
    const days = new Map();
    for (const signal of daySignals) {
      const scored = dayScores.get(`${signal.playbookHash}|${date}`);
      if (scored && !days.has(signal.playbookId)) days.set(signal.playbookId, { status: scored.status, score: scored.score, selected: [...scored.selected] });
    }
    return {
      base: plan.base,
      shares: (playbookId, mode) => (mode === null ? 0 : share.get(`${playbookId}|${mode}`) ?? 0),
      signals: daySignals.map((signal) => ({ signalId: signal.signalId, playbookId: signal.playbookId, code: signal.code, priority: signal.priority, entry: { ...signal.entry } })),
      days,
      outcomes: new Map(daySignals.filter((signal) => outcomes.has(signal.signalId)).map((signal) => {
        const { outcome } = outcomes.get(signal.signalId);
        return [signal.signalId, { status: outcome.status, r: outcome.r }];
      })),
    };
  }

  const current = versions.current();
  const inFlight = engine.foldInFlight(records).filter((item) => item.phase !== "DONE").map((item) => {
    const playbookId = PLAYBOOK_SCOPE.test(item.proposal.scope) ? item.proposal.scope.replace(PLAYBOOK_SCOPE, "") : null;
    return {
      proposalId: item.proposal.proposalId, scope: item.proposal.scope, playbookId, title: playbookId ? titleOf(playbookId) : null,
      operator: item.proposal.operator, phase: item.phase, registeredOn: item.registeredOn, promotedOn: item.promotedOn,
      maxDays: item.proposal.preregistration.maxDays,
    };
  });
  const library = scopesOf(current).map((scope) => {
    const def = defOf(scope);
    return {
      id: scope.playbookId, title: def.title, family: def.family, status: scope.status, allowedStates: [...def.allowedStates],
      entry: structuredClone(def.entry), exit: { ...def.exit }, sources: [...def.sources],
    };
  });

  // Adopted and withdrawn changes are records; a pause is a playbook that had
  // a budget in some mode losing it in all of them, and coming back is the reverse.
  const changes = [];
  for (const { type, payload } of records) {
    if (type !== "Promotion" && type !== "Rollback") continue;
    const proposal = payload.proposalId ? proposals.get(payload.proposalId) : undefined;
    const playbookId = PLAYBOOK_SCOPE.test(payload.scope) ? payload.scope.replace(PLAYBOOK_SCOPE, "") : null;
    changes.push({
      date: payload.effectiveDate, kind: type === "Promotion" ? "adopt" : "withdraw", scope: payload.scope, playbookId,
      title: playbookId ? titleOf(playbookId) : null, operator: proposal?.operator ?? null, cause: type === "Rollback" ? payload.cause : null,
    });
  }
  let funded = null; // the active playbooks with a budget somewhere, in the table before
  for (const table of tables) {
    const version = byVersionId.get(table.versionId);
    if (!version) continue;
    const dormant = new Set(engine.dormantPlaybooks(version, table.applied));
    const active = scopesOf(version).filter((scope) => scope.status === "active").map((scope) => scope.playbookId);
    const now = new Set(active.filter((playbookId) => !dormant.has(playbookId)));
    if (funded) {
      for (const playbookId of active) {
        const kind = funded.has(playbookId) && !now.has(playbookId) ? "pause" : !funded.has(playbookId) && now.has(playbookId) && funded.seen.has(playbookId) ? "resume" : null;
        if (kind) changes.push({ date: table.effectiveDate, kind, scope: `playbook:${playbookId}`, playbookId, title: titleOf(playbookId), operator: null, cause: null });
      }
    }
    // `seen`: every playbook that has had a budget at some point, so a first budget is not a return.
    now.seen = new Set([...(funded?.seen ?? []), ...now]);
    funded = now;
  }
  // Newest first; changes of one day stay in the order the ledger made them.
  const dated = changes.map((change, at) => ({ change, at }));
  dated.sort((a, b) => (a.change.date < b.change.date ? 1 : a.change.date > b.change.date ? -1 : a.at - b.at));

  return {
    problem: null,
    lastDay,
    latestPlanDate: tables.at(-1)?.effectiveDate ?? null,
    planFor,
    changes: dated.map(({ change }) => change),
    k: rulerHash ? slotsFor(engine, rulerHash, rulerDirs) : null,
    runnerDays, settledOn, unsettled, dayInputs, inFlight, monitors, reports, library,
    // The days a table was frozen for, in order; and the signals of the definitions in force.
    planDates: tables.map((table) => table.effectiveDate),
    signals: () => signals.filter(emittedInForce).map(describe),
    versions: [...versions.versions].reverse().map((version) => ({
      ordinal: version.ordinal, reason: version.reason, effectiveDate: version.effectiveDate, changed: [...version.changed], proposalId: version.proposalId,
    })),
  };
}

/**
 * @param {{ engine?: () => Promise<object> }} [options] `engine` loads the
 * engine's functions (evolution-engine.mjs unless a test passes its own).
 * read(store, namespace) never rejects: what cannot be read is a `problem`
 * ({ code: NO_LEDGER | UNREADABLE | ENGINE_UNAVAILABLE, message }) with no plan.
 * The view's planFor(date) is null for a day with no table; it throws the
 * engine's error for a table the ledger's own records cannot explain.
 * A store whose segment files have not changed is answered from the last read.
 */
export function createEvolutionLedger({ engine = loadEngine } = {}) {
  const cache = new Map();
  async function read(store, namespace = "main") {
    let functions;
    try {
      functions = await engine();
    } catch (error) {
      if (error?.code === "ENGINE_UNAVAILABLE") return unavailable({ code: "ENGINE_UNAVAILABLE", message: error.message });
      throw error;
    }
    const dir = segmentsDir(store, namespace);
    try {
      const files = functions.segmentFiles(dir);
      if (!files.length) return unavailable({ code: "NO_LEDGER", message: NO_LEDGER });
      const print = fingerprint(files);
      const kept = cache.get(dir);
      if (kept?.print === print) return kept.view;
      const view = fold(functions, functions.readSegments(dir).records, [REPO_RULERS, join(store, "evolution", namespace, "rulers")]);
      cache.set(dir, { print, view });
      return view;
    } catch (error) {
      return unavailable(unreadable(error));
    }
  }
  return { read };
}
