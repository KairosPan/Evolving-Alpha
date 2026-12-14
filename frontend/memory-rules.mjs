// The owner's own rules for the 记忆 tab: append-only records, and pure
// functions to check one, plan an append, and fold the records into the live
// rules. No file access, no clock, no randomness (the caller passes both).
//
// Record shapes (one JSONL line each in memory.jsonl):
//   { kind: "rule", id, opId, recordedAt, text, stages, by: "owner" | "claude", note: string | null }
//   { kind: "void", id, opId, recordedAt, targetId }

import { LedgerError } from "./trades-ledger.mjs";
import { ANY_STAGE, MEMORY_STAGES } from "./mode-words.js";

export const RULES_FILE = "memory.jsonl";

const MAX_TEXT = 300;
const MAX_NOTE = 200;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INPUT_KEYS = new Set(["opId", "text", "stages", "by", "note"]);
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
    throw invalid("记一条只能带操作标识、话、阶段、谁记的和来历。");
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
  return { opId: input.opId, text, stages, by, note };
}

function validRule(r) {
  return (
    isObject(r) && r.kind === "rule" &&
    typeof r.id === "string" && r.id !== "" &&
    typeof r.opId === "string" && typeof r.recordedAt === "string" &&
    typeof r.text === "string" &&
    Array.isArray(r.stages) && r.stages.length > 0 && isStages(r.stages) &&
    BY.has(r.by) && (r.note === null || typeof r.note === "string")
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

/** Plan appending a rule: a new record, or the earlier one when the opId repeats with the same content. */
export function planRule(records, input, { now, newId }) {
  const rule = normalizeRule(input);
  const earlier = foldRules(records).byOp.get(rule.opId);
  if (earlier) {
    if (earlier.kind === "rule" && earlier.text === rule.text && sameStages(earlier.stages, rule.stages) &&
        earlier.by === rule.by && earlier.note === rule.note) {
      return { record: earlier, duplicate: true };
    }
    throw conflict();
  }
  return {
    record: { kind: "rule", id: newId(), opId: rule.opId, recordedAt: now.toISOString(), text: rule.text, stages: rule.stages, by: rule.by, note: rule.note },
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
