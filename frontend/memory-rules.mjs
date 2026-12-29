// The owner's own rules for the 记忆 tab: append-only records, and pure
// functions to check one, plan an append, and fold the records into the live
// rules. No file access, no clock, no randomness (the caller passes both).
//
// Record shapes (one JSONL line each in memory.jsonl):
//   { kind: "rule", id, opId, recordedAt, text, stages, by: "owner" | "claude", note: string | null,
//     judgment?: judgment id, settles?: a gap or an ask id in that judgment (needs judgment) }
// The two optional fields (2026-12-14) tie a rule to a judgment of the 怎么判
// page; a record without them reads as before.
//   { kind: "void", id, opId, recordedAt, targetId }

import { LedgerError } from "./trades-ledger.mjs";
import { ANY_STAGE, MEMORY_STAGES } from "./mode-words.js";

export const RULES_FILE = "memory.jsonl";

export const MAX_TEXT = 300;
const MAX_NOTE = 200;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INPUT_KEYS = new Set(["opId", "text", "stages", "by", "note", "judgment", "settles"]);
const TARGET_RE = /^[a-z0-9-]+$/;
const isTarget = (value) => typeof value === "string" && TARGET_RE.test(value);
const BY = new Set(["owner", "claude"]);

const invalid = (message) => new LedgerError("INVALID_RULE", message);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isStages = (value) => Array.isArray(value) && value.every((s) => MEMORY_STAGES.includes(s));

const BAD_OPID = "操作标识不对，刷新页面后再试。";
const BAD_STAGES = `阶段只能是：${MEMORY_STAGES.join("、")}。`;

function checkOpId(opId) {
  if (typeof opId !== "string" || !UUID_RE.test(opId)) throw invalid(BAD_OPID);
}

/**
 * Clean one rule the owner (or Claude) wants to record.
 * @throws {LedgerError} INVALID_RULE with the reason.
 */
export function normalizeRule(input) {
  if (!isObject(input) || Object.keys(input).some((k) => !INPUT_KEYS.has(k))) {
    throw invalid("记一条只能带操作标识、话、阶段、谁记的、来历、判法和定的哪一处。");
  }
  checkOpId(input.opId);
  const text = typeof input.text === "string" ? input.text.replace(/\r\n/g, "\n").trim() : "";
  if (!text) throw invalid("话不能是空的。");
  if ([...text].length > MAX_TEXT) throw invalid(`话最多 ${MAX_TEXT} 个字。`);

  let stages = input.stages ?? [];
  if (!isStages(stages)) throw invalid(BAD_STAGES);
  if (stages.length === 0) stages = [ANY_STAGE];
  if (stages.includes(ANY_STAGE) && new Set(stages).size > 1) throw invalid("选了不分阶段，就不要再选别的阶段。");
  stages = MEMORY_STAGES.filter((s) => stages.includes(s));

  const by = input.by ?? "owner";
  if (!BY.has(by)) throw invalid("谁记的只能是你或 Claude。");

  let note = null;
  if (input.note !== undefined && input.note !== null) {
    if (typeof input.note !== "string") throw invalid("来历最多 200 个字。");
    const trimmed = input.note.trim();
    if ([...trimmed].length > MAX_NOTE) throw invalid(`来历最多 ${MAX_NOTE} 个字。`);
    note = trimmed || null;
  }
  const judgment = input.judgment ?? null;
  const settles = input.settles ?? null;
  if (judgment !== null && !isTarget(judgment)) throw invalid("判法编号不对。");
  if (settles !== null && !isTarget(settles)) throw invalid("定的是哪一处，编号不对。");
  if (settles !== null && judgment === null) throw invalid("写了定的是哪一处，就要写是哪条判法。");
  return { opId: input.opId, text, stages, by, note, ...(judgment ? { judgment } : {}), ...(settles ? { settles } : {}) };
}

function validRule(r) {
  return (
    isObject(r) && r.kind === "rule" &&
    typeof r.id === "string" && r.id !== "" &&
    typeof r.opId === "string" && typeof r.recordedAt === "string" &&
    typeof r.text === "string" &&
    Array.isArray(r.stages) && r.stages.length > 0 && isStages(r.stages) &&
    BY.has(r.by) && (r.note === null || typeof r.note === "string") &&
    (r.judgment === undefined || isTarget(r.judgment)) &&
    (r.settles === undefined || (isTarget(r.settles) && r.judgment !== undefined))
  );
}

function validVoid(r) {
  return (
    isObject(r) && r.kind === "void" &&
    typeof r.id === "string" && r.id !== "" &&
    typeof r.opId === "string" && typeof r.recordedAt === "string" &&
    typeof r.targetId === "string"
  );
}

/**
 * Fold the stored records. Malformed records and voids that point at nothing
 * (or at something that is not a rule) are counted in `bad` and otherwise
 * ignored. `rules` holds the rules not voided, newest first.
 */
export function foldRules(records) {
  const byOp = new Map();
  const byId = new Map();
  const voided = new Set();
  const live = [];
  let bad = 0;
  for (const record of records) {
    if (validRule(record)) {
      if (byId.has(record.id)) { bad += 1; continue; }
      byId.set(record.id, record);
      if (!byOp.has(record.opId)) byOp.set(record.opId, record);
      live.push(record);
    } else if (validVoid(record)) {
      const target = byId.get(record.targetId);
      if (!target || target.kind !== "rule" || byId.has(record.id)) { bad += 1; continue; }
      byId.set(record.id, record);
      if (!byOp.has(record.opId)) byOp.set(record.opId, record);
      voided.add(target.id);
    } else {
      bad += 1;
    }
  }
  const rules = live.filter((r) => !voided.has(r.id)).reverse();
  return { rules, byOp, byId, voided, bad };
}

const sameStages = (a, b) => a.length === b.length && a.every((s, i) => s === b[i]);
const conflict = () => new LedgerError("OPERATION_CONFLICT", "这个操作标识已经用过，内容不一样。");

/**
 * Plan appending a rule: a new record, or the earlier one when the opId repeats
 * with the same content. `targets` maps each judgment that has a good file to
 * the ids a rule may settle in it; a rule naming any other judgment or id is
 * refused, and so is one settling a place a live rule already settles.
 */
export function planRule(records, input, { now, newId }, targets = new Map()) {
  const rule = normalizeRule(input);
  const folded = foldRules(records);
  const earlier = folded.byOp.get(rule.opId);
  if (earlier) {
    if (earlier.kind === "rule" && earlier.text === rule.text && sameStages(earlier.stages, rule.stages) &&
        earlier.by === rule.by && earlier.note === rule.note &&
        earlier.judgment === rule.judgment && earlier.settles === rule.settles) {
      return { record: earlier, duplicate: true };
    }
    throw conflict();
  }
  if (rule.judgment !== undefined) {
    const ids = targets.get(rule.judgment);
    if (!ids) throw invalid(`没有这条判法：${rule.judgment}。`);
    if (rule.settles !== undefined) {
      if (!ids.has(rule.settles)) throw invalid(`这条判法里没有 ${rule.settles} 这一处。`);
      if (folded.rules.some((r) => r.judgment === rule.judgment && r.settles === rule.settles)) {
        throw new LedgerError("ALREADY_SETTLED", "这一处已经定过。先作废原来那条，再记新的。");
      }
    }
  }
  const { opId, text, stages, by, note, ...tie } = rule;
  return {
    record: { kind: "rule", id: newId(), opId, recordedAt: now.toISOString(), text, stages, by, note, ...tie },
    duplicate: false,
  };
}

/** Plan voiding a rule: a new record, or the earlier one when the opId repeats for the same target. */
export function planVoid(records, targetId, { opId }, { now, newId }) {
  checkOpId(opId);
  const folded = foldRules(records);
  const earlier = folded.byOp.get(opId);
  if (earlier) {
    if (earlier.kind === "void" && earlier.targetId === targetId) return { record: earlier, duplicate: true };
    throw conflict();
  }
  const target = folded.byId.get(targetId);
  if (!target || target.kind !== "rule") throw new LedgerError("RULE_NOT_FOUND", "没有这一条，刷新页面后再看。");
  if (folded.voided.has(targetId)) throw new LedgerError("ALREADY_VOIDED", "这一条已经作废了。");
  return { record: { kind: "void", id: newId(), opId, recordedAt: now.toISOString(), targetId }, duplicate: false };
}
