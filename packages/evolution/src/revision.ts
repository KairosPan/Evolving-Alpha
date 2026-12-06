// Design §8.7, the ruler version and its recompute. The ruler chain (r1 and the r1-e3/e4/e5 addenda) is bound by every
// SegmentStarted. A change needs the user's signature and a RulerRevised on the ledger (`revise-ruler`); the first runner
// segment under the new chain then recomputes every forward settlement and day score under it and writes them as revision
// records. Nothing old is rewritten.
//
// Caliber. A scoring record (OutcomeSettled, PlaybookDayScored, ArmDayScored) has the caliber of the r1 it was computed
// under. For OutcomeSettled that is its own rulerHash. For a day score it is the rulerHash of the SegmentStarted that opens
// its segment. Revision records sit in the segment of the new ruler, so they carry its hash. Scoring records before the
// last RulerRevised that changes r1 belong to an earlier epoch and are never in a view, even under the same r1 again.
//
// Every reader takes one caliber: stepDay and stepAgentPhase fold `calibrated(records, rulerHash in force)` and nothing
// else. Arms, gates, monitors, allocation, the weekly report and the proposer's archive therefore see the revision only,
// and assertSingleCaliber checks this on every day. An arm's rows of the old caliber leave the view, so the arm scorers
// (whose "not scored yet" sets are folds of that view) rescore every past decision day on the effective day, from the
// revised playbook day scores.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { IsoDate } from "#data/types.ts";
import type { DailyStore } from "#data/store.ts";
import { asOf } from "#data/as-of-view.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import { rulerV1Hash } from "#evaluation/ruler-v1.ts";
import type { RulerV1 } from "#evaluation/ruler-v1.ts";
import type {
  ArmDayScore, LedgerEvent, LedgerRecord, MarketState, Outcome, PlaybookDayScore, RulerChain, RulerRevised, SegmentStarted, Signal, SlippageProfile,
} from "#ledger/types.ts";
import { REFERENCE_ARM_ID, REFERENCE_PLAYBOOK_ID } from "#replay/arms.ts";
import { scoreDecisionDays, settlePending } from "#replay/driver.ts";
import type { PlaybookDayKey } from "#replay/driver.ts";
import { baselineReturn, strongPortfolio } from "#replay/reference-pool.ts";
import type { Baseline } from "#replay/reference-pool.ts";
import { shareCapAboveBound, shareCapBound } from "#evaluation/screens.ts";
import { addendumHash, riskPolicyOf } from "#evolution/config.ts";
import type { E3Addendum, E4Addendum, E5Addendum, EvolutionConfig } from "#evolution/config.ts";
import { ChallengerError, pendingAllocationConfig } from "#evolution/challenger-arms.ts";
import type { DefinitionLibrary } from "#evolution/definitions.ts";
import { foldInFlight } from "#evolution/gates.ts";
import { foldVersions } from "#evolution/versions.ts";

export class RulerRevisionError extends Error {}
/** The config a segment is computed under is not the ruler chain the ledger has in force (no RulerRevised for the change). */
export class RulerDriftError extends Error {}
/** A series would mix records of two rulers. */
export class CaliberError extends Error {}
/** An archived ruler chain is unreadable or does not hash to the chain it is filed under. */
export class RulerArchiveError extends Error {}

/** The Notice that opens a revision on its effective day (text: canonicalJson of from, to and the counts). */
export const RULER_REVISION = "RULER_REVISION";
/** Archived ruler chains live under `<namespace>/rulers/<chainKey>.json`. */
export const RULER_ARCHIVE_DIR = "rulers";

export function chainOf(c: Pick<EvolutionConfig, "rulerHash" | "addendumHash" | "addendum4Hash" | "addendum5Hash">): RulerChain {
  return { rulerHash: c.rulerHash, addendumHash: c.addendumHash, addendum4Hash: c.addendum4Hash, addendum5Hash: c.addendum5Hash };
}

export function chainKey(c: RulerChain): string {
  return sha256Hex(canonicalJson(chainOf(c)));
}

/** The chain a SegmentStarted binds; null for a segment that predates the r1-e4 binding (final review I2) or a replay ledger. */
export function chainOfSegment(s: SegmentStarted): RulerChain | null {
  if (s.addendum4Hash === undefined || s.addendum5Hash === undefined) return null;
  return { rulerHash: s.rulerHash, addendumHash: s.addendumHash, addendum4Hash: s.addendum4Hash, addendum5Hash: s.addendum5Hash };
}

/**
 * Whether `c` may run where the ledger has `inForce`: r1, r1-e3 and r1-e4 equal, and r1-e5 equal or null on either side.
 * r1-e5 null means unsigned, which only switches agent work off (final review I2/I3): signing it the first time needs no
 * revision, and running without it is refused only where an agent phase is needed (verify still reports days written
 * under a signed r1-e5 as ADDENDUM_DRIFT once it is gone).
 */
export function chainAdmits(inForce: RulerChain, c: RulerChain): boolean {
  return inForce.rulerHash === c.rulerHash && inForce.addendumHash === c.addendumHash && inForce.addendum4Hash === c.addendum4Hash
    && (inForce.addendum5Hash === null || c.addendum5Hash === null || inForce.addendum5Hash === c.addendum5Hash);
}

/**
 * The chain in force after `records`: that of the last SegmentStarted, whose r1-e5 is the last non-null r1-e5 any segment
 * bound since the last revision took effect (so X → unsigned → Y is a change that needs a RulerRevised; final review M1;
 * a revision resets it to its `to`, fix N2). `pending`: the last RulerRevised
 * written after that segment (a later one supersedes an earlier one before it takes effect; the last one wins).
 */
export function rulerInForce(records: readonly LedgerRecord[]): { chain: RulerChain | null; pending: RulerRevised | null } {
  let chain: RulerChain | null = null, pending: RulerRevised | null = null, lastE5: string | null = null;
  for (const r of records) {
    if (r.type === "SegmentStarted") {
      // Fix N2: a revision that takes effect sets the r1-e5 in force to its `to` (null included).
      if (pending !== null) lastE5 = pending.to.addendum5Hash;
      chain = chainOfSegment(r.payload);
      if (chain !== null) {
        if (chain.addendum5Hash !== null) lastE5 = chain.addendum5Hash;
        else chain = { ...chain, addendum5Hash: lastE5 };
      }
      pending = null;
    } else if (r.type === "RulerRevised") {
      pending = r.payload;
    }
  }
  return { chain, pending };
}

/**
 * The chain a segment of `date` must run under: a pending RulerRevised's `to` once `date` reaches its effectiveFrom,
 * else the chain of the last segment. Null when the ledger binds no full chain yet. A segment dated before a pending
 * revision's effectiveFrom would drop it: refused (RulerRevisionError; final review M4).
 */
export function expectedChain(records: readonly LedgerRecord[], date: IsoDate): { chain: RulerChain | null; revision: RulerRevised | null } {
  const { chain, pending } = rulerInForce(records);
  if (pending !== null && pending.effectiveFrom > date) {
    throw new RulerRevisionError(`${date} is before the pending revision's effectiveFrom ${pending.effectiveFrom}; that segment would drop it`);
  }
  if (pending !== null) return { chain: pending.to, revision: pending };
  return { chain, revision: null };
}

/**
 * The development ledger head in force for a segment of `date`: the genesis pin (its DEV_LEDGER notice), replaced by the
 * `devLedgerHead` of each RulerRevised once it took effect (the DEV ledger replayed under the new r1, §8.7 fix I1).
 */
export function devLedgerHeadInForce(records: readonly LedgerRecord[], genesisNotice: string): string {
  let head: string | null = null, pending: RulerRevised | null = null;
  for (const r of records) {
    if (r.type === "Notice" && r.payload.code === genesisNotice && head === null) head = r.payload.text;
    else if (r.type === "SegmentStarted" && pending !== null) {
      head = pending.devLedgerHead;
      pending = null;
    } else if (r.type === "RulerRevised") pending = r.payload;
  }
  if (pending !== null) head = pending.devLedgerHead;
  if (head === null) throw new RulerRevisionError("the genesis segment pins no development ledger");
  return head;
}

/** Indices of the RulerRevised records that take effect: the last one before each SegmentStarted, and the last pending one. */
function effectiveRevisions(records: readonly LedgerRecord[]): number[] {
  const out: number[] = [];
  let pending = -1;
  records.forEach((r, i) => {
    if (r.type === "RulerRevised") pending = i;
    else if (r.type === "SegmentStarted" && pending >= 0) {
      out.push(pending);
      pending = -1;
    }
  });
  if (pending >= 0) out.push(pending);
  return out;
}

/** Index of the last effective RulerRevised that changes r1 (the start of the current epoch), or −1. */
export function epochStart(records: readonly LedgerRecord[]): number {
  const changes = effectiveRevisions(records).filter((i) => {
    const r = records[i]!;
    return r.type === "RulerRevised" && r.payload.from.rulerHash !== r.payload.to.rulerHash;
  });
  return changes.at(-1) ?? -1;
}

/**
 * The development ledger every reader concatenates with the forward records must be of the same caliber (§8.7 fix I1,
 * N3): each OutcomeSettled in it must carry `rulerHash`, from the genesis on (init replays one of another caliber).
 */
export function assertDevCaliber(devLedger: readonly LedgerRecord[], rulerHash: string): void {
  const bad = devLedger.find((r) => r.type === "OutcomeSettled" && r.payload.rulerHash !== rulerHash);
  if (bad !== undefined) throw new CaliberError(`the development ledger holds outcomes of ruler ${(bad.payload as Outcome).rulerHash}; it must be replayed under ${rulerHash}`);
}

/** Throws RulerDriftError unless `config` may run a segment of `date` after `records`. */
export function checkRulerInForce(records: readonly LedgerRecord[], date: IsoDate, config: EvolutionConfig): RulerRevised | null {
  const { chain, revision } = expectedChain(records, date);
  if (chain !== null && !chainAdmits(chain, chainOf(config))) {
    const what = chain.rulerHash !== config.rulerHash ? `r1 ${config.rulerHash}` : `the addenda ${canonicalJson(chainOf(config))}`;
    throw new RulerDriftError(`${date}: the config runs ${what}, the ledger has ${canonicalJson(chain)} in force; a signed ruler change takes effect only through \`revise-ruler\``);
  }
  return revision;
}

const SCORING = new Set<LedgerRecord["type"]>(["OutcomeSettled", "PlaybookDayScored", "ArmDayScored"]);

/**
 * Calls `f` with each record and, for a scoring record, its caliber (null for every other record). A scoring record before
 * the last RulerRevised that changes r1 belongs to an earlier epoch and gets the caliber "superseded", so a revision back
 * to a ruler used before (A → B → A) never mixes A's first records with A's revision.
 */
function walk(records: readonly LedgerRecord[], f: (r: LedgerRecord, caliber: string | null, segmentRuler: string | null) => void): void {
  const start = epochStart(records);
  let seg: string | null = null;
  records.forEach((r, i) => {
    if (r.type === "SegmentStarted") seg = r.payload.rulerHash;
    f(r, !SCORING.has(r.type) ? null : i < start ? SUPERSEDED : r.type === "OutcomeSettled" ? r.payload.rulerHash : seg, seg);
  });
}
const SUPERSEDED = "superseded";

/**
 * `records` without the scoring records of any other caliber than `rulerHash`, nor any before the last RulerRevised that
 * changes r1 (an earlier epoch); every other record is kept, in order.
 */
export function calibrated(records: readonly LedgerRecord[], rulerHash: string): LedgerRecord[] {
  const out: LedgerRecord[] = [];
  walk(records, (r, caliber) => {
    if (caliber === null || caliber === rulerHash) out.push(r);
  });
  return out;
}

/**
 * Throws CaliberError if any scoring record in `records` is not of `rulerHash` (an OutcomeSettled also must match the
 * segment it sits in). Every series in stepDay is folded from such a view.
 */
export function assertSingleCaliber(records: readonly LedgerRecord[], rulerHash: string): void {
  walk(records, (r, caliber, seg) => {
    if (caliber === null) return;
    if (caliber !== rulerHash || (r.type === "OutcomeSettled" && seg !== rulerHash)) {
      throw new CaliberError(`${r.type} seq ${r.seq} is of ruler ${String(caliber)} in a segment of ${String(seg)}; the series runs under ${rulerHash}`);
    }
  });
}

/** What a revision recomputes: every forward signal (for day scores), those to settle again, and the keys scored before. */
export interface RevisionRequest {
  signals: readonly Signal[]; settle: readonly string[];
  playbookDays: readonly PlaybookDayKey[]; referenceDays: readonly { decisionDate: IsoDate; state: MarketState }[];
}
export interface RevisionResult { outcomes: Outcome[]; playbookDays: PlaybookDayScore[]; referenceDays: ArmDayScore[] }
/** Settles and scores under the new ruler; the runner's is storeRevisionSource over the full history. */
export interface RevisionSource { revise(req: RevisionRequest): RevisionResult }

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The request for a revision of `records` (all calibers): every SignalEmitted; to settle again, each signal some caliber
 * settled (`profile`); every (playbook, decision day) and reference-pool day some caliber scored. A signal or day that was
 * never settled or scored stays owed and is settled by the facts as usual.
 */
export function revisionRequest(records: readonly LedgerRecord[], profile: SlippageProfile): RevisionRequest {
  const signals: Signal[] = [], settled = new Set<string>();
  const days = new Map<string, PlaybookDayKey>(), reference = new Map<IsoDate, MarketState>();
  for (const r of records) {
    if (r.type === "SignalEmitted") signals.push(r.payload);
    else if (r.type === "OutcomeSettled" && r.payload.profile === profile) settled.add(r.payload.signalId);
    else if (r.type === "PlaybookDayScored" && r.payload.profile === profile) {
      const { playbookId, playbookHash, decisionDate } = r.payload;
      days.set(`${playbookHash}|${decisionDate}`, { playbookId, playbookHash, decisionDate });
    } else if (r.type === "ArmDayScored" && r.payload.armId === REFERENCE_ARM_ID && r.payload.profile === profile && !reference.has(r.payload.decisionDate)) {
      reference.set(r.payload.decisionDate, r.payload.state);
    }
  }
  return {
    signals, settle: signals.filter((s) => settled.has(s.signalId)).map((s) => s.signalId),
    playbookDays: [...days.values()].sort((a, b) => cmp(a.decisionDate, b.decisionDate) || cmp(a.playbookHash, b.playbookHash)),
    referenceDays: [...reference].sort(([a], [b]) => cmp(a, b)).map(([decisionDate, state]) => ({ decisionDate, state })),
  };
}

/**
 * The revision records of the first segment under `revision.to` (stepDay step 1c): a RULER_REVISION notice, then each
 * signal's OutcomeSettled, each PlaybookDayScored and each reference-pool ArmDayScored recomputed by `port` under
 * `config` (which must run `revision.to`). `records` is the whole ledger before the segment, every caliber.
 */
export function revisionEvents(records: readonly LedgerRecord[], date: IsoDate, config: EvolutionConfig, revision: RulerRevised, port: RevisionSource): LedgerEvent[] {
  if (revision.to.rulerHash !== config.rulerHash) throw new RulerRevisionError(`revision to ${revision.to.rulerHash} computed under ${config.rulerHash}`);
  const req = revisionRequest(records, config.profile);
  const res = port.revise(req);
  const want = new Set(req.settle);
  for (const o of res.outcomes) {
    if (o.rulerHash !== config.rulerHash || o.profile !== config.profile || !want.has(o.signalId)) {
      throw new RulerRevisionError(`revision outcome ${o.signalId} is not a ${config.profile} settlement under ${config.rulerHash} of a settled signal`);
    }
  }
  for (const d of [...res.playbookDays, ...res.referenceDays]) {
    if (d.profile !== config.profile) throw new RulerRevisionError(`revision day score on ${d.decisionDate} is profile ${d.profile}`);
  }
  const text = canonicalJson({
    from: revision.from.rulerHash, to: revision.to.rulerHash, signals: req.signals.length,
    outcomes: res.outcomes.length, playbookDays: res.playbookDays.length, referenceDays: res.referenceDays.length,
  });
  return [
    { type: "Notice", payload: { date, level: "INFO", code: RULER_REVISION, text } },
    ...res.outcomes.map((payload): LedgerEvent => ({ type: "OutcomeSettled", payload })),
    ...res.playbookDays.map((payload): LedgerEvent => ({ type: "PlaybookDayScored", payload })),
    ...res.referenceDays.map((payload): LedgerEvent => ({ type: "ArmDayScored", payload })),
  ];
}

/**
 * Settles and scores a revision over `store` (the runner passes the full history as of the run day, so no forward signal
 * falls outside it) with the same rules as the daily facts (facts.ts): baselines required, PENDING results left out.
 */
export function storeRevisionSource(i: { store: DailyStore; ruler: RulerV1 | EvolutionConfig["ruler"]; rulerHash: string; profile: SlippageProfile }): RevisionSource {
  const { store, ruler, profile } = i;
  const ctx = { store, ruler, rulerHash: i.rulerHash, profile };
  return {
    revise(req) {
      const baselines = new Map<string, Baseline>();
      const want = new Set(req.settle);
      const settled = settlePending(req.signals.filter((s) => want.has(s.signalId)), ctx, { requireBaseline: true, baselines }).outcomes;
      const outcomes = new Map(settled.map((o) => [o.signalId, o] as const));
      const all = req.signals.flatMap((s) => {
        const decisionDate = s.decisionDate ?? store.nextTradingDay(s.signalDate);
        return decisionDate === null ? [] : [{ ...s, decisionDate }];
      });
      const playbookDays: PlaybookDayScore[] = [];
      for (const { playbookId, playbookHash, decisionDate, day } of scoreDecisionDays(req.playbookDays, all, outcomes, ruler.slotsPerPlaybook)) {
        if (day.status === "PENDING") continue;
        playbookDays.push({ playbookId, playbookHash, decisionDate, profile, status: day.status, score: day.score, selected: day.selected });
      }
      const referenceDays: ArmDayScore[] = [];
      for (const { decisionDate: D, state } of req.referenceDays) {
        const t = store.prevTradingDay(D);
        if (t === null) continue;
        const key = `${t}|${ruler.referenceHoldDays}`;
        let base = baselines.get(key);
        if (base === undefined) {
          base = baselineReturn(strongPortfolio(asOf(store, t)), t, ruler.referenceHoldDays, ctx);
          baselines.set(key, base);
        }
        if (base.status === "PENDING") continue;
        const scored = base.status === "SCORED";
        referenceDays.push({
          armId: REFERENCE_ARM_ID, decisionDate: D, profile, state, status: scored ? "SCORED" : "INCOMPLETE", score: scored ? base.b : null,
          components: [{ playbookId: REFERENCE_PLAYBOOK_ID, share: 1, score: scored ? base.b : null }],
        });
      }
      return { outcomes: settled, playbookDays, referenceDays };
    },
  };
}

/**
 * Spec revision 2026-11-28 (§8.6, §10.4): the allocation config in force — the latest registered version's — must already
 * satisfy the shareCap bound of the chain being signed in: shareCap ≤ playbookWeightCap (new r1) ÷ grossExposureCap (the
 * risk policy its r1-e3 names). Why it does not, or null. `revise-ruler` refuses before writing anything; the day's runner
 * does not re-check it (a per-day check could wedge every later day), and G0 bounds every later allocation patch.
 */
export function shareCapInForceProblem(records: readonly LedgerRecord[], defs: DefinitionLibrary, c: Pick<EvolutionConfig, "ruler" | "addendum">): string | null {
  const s = foldVersions(records).current().scopes.allocation_config;
  if (s === undefined || s.kind !== "allocation_config") return null;
  const { shareCap } = defs.allocationConfig(s.configHash);
  const risk = riskPolicyOf(c.addendum.riskPolicyVersion), screens = c.ruler.stats.screens;
  if (!shareCapAboveBound(shareCap, screens, risk)) return null;
  return `the allocation config in force (${s.configHash}) has shareCap ${shareCap}, above the new r1's playbookWeightCap ÷ grossExposureCap `
    + `(${screens.playbookWeightCap} ÷ ${risk.grossExposureCap} = ${shareCapBound(screens, risk)}): the owner must first lower shareCap through an `
    + "allocation_config_patch under the ruler in force, and revise the ruler after it is promoted";
}

/**
 * Spec revision 2026-11-28, review I1: in-flight proposals survive a revision, so an allocation config above the new
 * bound could still come into force without a check: by promoting an allocation_config_patch in G1 or G2 (it passed G0
 * under the old bound), or by rolling back one in OBSERVATION that lowered shareCap (rollback restores the replaced
 * config). `revise-ruler` refuses while either holds, instead of anything at promotion time (a rollback is a safety path
 * and is never blocked). Each problem, empty when none; a proposal whose config cannot be resolved is a problem too.
 */
export function shareCapInFlightProblems(records: readonly LedgerRecord[], defs: DefinitionLibrary, c: Pick<EvolutionConfig, "ruler" | "addendum">): string[] {
  const risk = riskPolicyOf(c.addendum.riskPolicyVersion), screens = c.ruler.stats.screens, bound = shareCapBound(screens, risk);
  const out: string[] = [];
  for (const f of foldInFlight(records)) {
    let pending;
    try {
      pending = pendingAllocationConfig(records, f, defs);
    } catch (e) {
      if (!(e instanceof ChallengerError)) throw e;
      out.push(`allocation_config proposal ${f.proposal.proposalId} (${f.phase}): its allocation config cannot be resolved (${e.message}); wait for it to finish, or withdraw it, then revise`);
      continue;
    }
    if (pending === null || !shareCapAboveBound(pending.shareCap, screens, risk)) continue;
    out.push(f.phase === "OBSERVATION"
      ? `allocation_config proposal ${f.proposal.proposalId} is in OBSERVATION and its rollback would restore shareCap ${pending.shareCap}, above the new bound ${bound}: wait for it to finish, or withdraw it, then revise`
      : `allocation_config proposal ${f.proposal.proposalId} is in ${f.phase} with shareCap ${pending.shareCap}, above the new bound ${bound}: wait for it to finish, or withdraw it, then revise`);
  }
  return out;
}

// ---- the archive of signed ruler chains (verify recomputes history under the chain it was written with) ----

export interface RulerArchive {
  schema: "ruler-chain/1"; chain: RulerChain; ruler: RulerV1; addendum: E3Addendum; addendum4: E4Addendum; addendum5: E5Addendum | null;
  /** The content of each signature file at archiving time (r1-e5 null while unsigned). */
  signatures: { r1: unknown; "r1-e3": unknown; "r1-e4": unknown; "r1-e5": unknown };
}

export function rulerArchivePath(chain: RulerChain): string {
  return `${RULER_ARCHIVE_DIR}/${chainKey(chain)}.json`;
}

function readJsonOrNull(path: string): unknown {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
}

/**
 * Archives the chain `config` runs (bodies and the signature files' content from `rulersDir`) under `nsDir`, unless it is
 * archived already; returns its path relative to `nsDir`. Never writes a signature file. An existing archive that does not
 * check is an error (RulerArchiveError), unless `repair`: then it is renamed `<file>.corrupt-<n>` and rewritten from the
 * signed config (whose hashes are the chain the file is filed under); `repaired` names the kept file.
 */
export function archiveRulerChain(nsDir: string, config: EvolutionConfig, rulersDir: string, o: { repair?: boolean } = {}): { rel: string; repaired: string | null } {
  const chain = chainOf(config), rel = rulerArchivePath(chain), path = join(nsDir, rel);
  let repaired: string | null = null;
  if (existsSync(path)) {
    try {
      if (loadArchivedChain(nsDir, chain) === null) throw new RulerArchiveError(`${path} vanished while it was read`);
      return { rel, repaired: null };
    } catch (e) {
      // Fix M2: the archive of the chain the signed files define can be rebuilt from them (the config's hashes are the
      // chain's key). The corrupt file is kept beside it, never deleted.
      if (!(e instanceof RulerArchiveError) || o.repair !== true) throw e;
      let n = 1;
      while (existsSync(`${path}.corrupt-${n}`)) n += 1;
      renameSync(path, `${path}.corrupt-${n}`);
      repaired = `${rel}.corrupt-${n}`;
    }
  }
  const sig = (id: string): unknown => readJsonOrNull(join(rulersDir, `${id}.signature.json`));
  const a: RulerArchive = {
    schema: "ruler-chain/1", chain, ruler: config.ruler, addendum: config.addendum, addendum4: config.addendum4, addendum5: config.addendum5,
    signatures: { r1: sig("r1"), "r1-e3": sig("r1-e3"), "r1-e4": sig("r1-e4"), "r1-e5": config.addendum5 === null ? null : sig("r1-e5") },
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, canonicalJson(a));
  renameSync(`${path}.tmp`, path);
  return { rel, repaired };
}

/** The archived chain filed under `chain`, checked against its hashes; null if none is archived. */
export function loadArchivedChain(nsDir: string, chain: RulerChain): RulerArchive | null {
  const path = join(nsDir, rulerArchivePath(chain));
  if (!existsSync(path)) return null;
  let a: RulerArchive;
  try {
    a = JSON.parse(readFileSync(path, "utf8")) as RulerArchive;
  } catch (e) {
    throw new RulerArchiveError(`${path}: unreadable (${(e as Error).message})`);
  }
  const got: RulerChain | null = a?.schema === "ruler-chain/1" && a.ruler !== undefined && a.addendum !== undefined && a.addendum4 !== undefined
    ? { rulerHash: rulerV1Hash(a.ruler), addendumHash: addendumHash(a.addendum), addendum4Hash: addendumHash(a.addendum4), addendum5Hash: a.addendum5 == null ? null : addendumHash(a.addendum5) }
    : null;
  if (got === null || canonicalJson(got) !== canonicalJson(chainOf(chain)) || canonicalJson(chainOf(a.chain)) !== canonicalJson(got)) {
    throw new RulerArchiveError(`${path}: does not hash to the chain it is filed under`);
  }
  return a;
}

/** `base` (mode, allocation, profile, namespace, store) running the archived chain `a` instead. */
export function archivedConfig(base: EvolutionConfig, a: RulerArchive): EvolutionConfig {
  return {
    ...base, ruler: a.ruler, rulerHash: a.chain.rulerHash, addendum: a.addendum, addendumHash: a.chain.addendumHash,
    addendum4: a.addendum4, addendum4Hash: a.chain.addendum4Hash, addendum5: a.addendum5, addendum5Hash: a.chain.addendum5Hash,
  };
}
