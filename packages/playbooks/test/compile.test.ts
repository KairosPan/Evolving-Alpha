import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { DailyBar, IsoDate } from "#data/types.ts";
import { asOf } from "#data/as-of-view.ts";
import type { AsOfView } from "#data/as-of-view.ts";
import { compilePlaybook, playbookHash } from "#playbooks/compile.ts";
import { PlaybookDefinitionError } from "#playbooks/types.ts";
import type { PlaybookBatch, PlaybookDef } from "#playbooks/types.ts";
import { bar, sec } from "../../data/test/helpers.ts";
import { scenario } from "../../replay/test/fixtures.ts";

const DAYS: IsoDate[] = ["2025-02-24", "2025-02-25", "2025-02-26", "2025-02-27", "2025-02-28"];
const rows = (code: string, rw = false): DailyBar[] => [
  bar(code, "2025-02-24", { o: 1000, h: 1100, l: 995, c: 1100, pc: 1000, rw }),
  bar(code, "2025-02-25", { o: 1150, h: 1210, l: 1140, c: 1210, pc: 1100, rw }),
  bar(code, "2025-02-26", { o: 1331, h: 1331, l: 1331, c: 1331, pc: 1210, rw }),
  bar(code, "2025-02-27", { o: 1350, h: 1464, l: 1340, c: 1400, pc: 1331, rw }),
  bar(code, "2025-02-28", { o: 1380, h: 1390, l: 1260, c: 1260, pc: 1400, rw }),
];
// sh600011 keeps rising; sh600012 is risk-warned and sh688001 is a STAR stock, both with the matching pattern.
const RISING: DailyBar[] = [1000, 1010, 1020, 1030, 1040].map((c, i) =>
  bar("sh600011", DAYS[i]!, { o: c, h: c + 5, l: c - 5, c: c + 5, pc: i === 0 ? 1000 : c - 5 + 0 }));
const securities = ["sh600010", "sh600011", "sh600012", "sh688001"].map((c) => sec(c));
const all = [...rows("sh600010"), ...RISING, ...rows("sh600012", true), ...rows("sh688001")];
const store = scenario(all, { days: DAYS, securities });

const DEF: PlaybookDef = {
  id: "A01-D-test-pullback", family: "test", title: "t", sources: ["P0001"], dataTier: "D",
  allowedStates: ["UNKNOWN"], params: { minBoards: 2 },
  when: { all: [
    { cmp: "gte", left: { feature: "max_boards_within", n: 5, lag: 1 }, right: { param: "minBoards" } },
    { cmp: "lte", left: { feature: "pct_change" }, right: { const: -0.05 } },
  ] },
  entry: { mode: "OPEN_MARKETABLE", upperBound: { base: "SIGNAL_CLOSE", bps: 500 } },
  exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
  priority: { feature: "max_boards_within", n: 5, lag: 1 },
  notes: "",
};

test("a compiled playbook emits drafts for matching codes only", () => {
  const compiled = compilePlaybook(DEF);
  assert.equal(compiled.playbookId, DEF.id);
  assert.equal(compiled.playbookHash, playbookHash(DEF));
  assert.deepEqual(compiled.emit(asOf(store, "2025-02-28")), [{
    code: "sh600010", priority: 3,
    entry: { mode: "OPEN_MARKETABLE", upperBoundCents: 1323 }, exit: { maxHoldDays: 1, stopLossPct: null, takeProfitPct: null },
  }]);
});

test("passive limit entries and an unbounded open entry are priced from the signal bar", () => {
  const passive = compilePlaybook({ ...DEF, entry: { mode: "PASSIVE_LIMIT", limit: { base: "SIGNAL_CLOSE", bps: -300 } } });
  assert.deepEqual(passive.emit(asOf(store, "2025-02-28"))[0]!.entry, { mode: "PASSIVE_LIMIT", limitCents: 1222 });
  const open = compilePlaybook({ ...DEF, entry: { mode: "OPEN_MARKETABLE", upperBound: null } });
  assert.deepEqual(open.emit(asOf(store, "2025-02-28"))[0]!.entry, { mode: "OPEN_MARKETABLE", upperBoundCents: null });
});

test("risk-warned, non-main-board and suspended codes are never candidates", () => {
  const always = compilePlaybook({ ...DEF, when: { cmp: "eq", left: { const: 1 }, right: { const: 1 } }, priority: { const: 1 } });
  assert.deepEqual(always.emit(asOf(store, "2025-02-28")).map((d) => d.code), ["sh600010", "sh600011"]);
  const susp = all.map((b) => (b.code === "sh600011" && b.date === "2025-02-28" ? { ...b, status: "SUSPENDED" as const, volume: 0, amount: 0 } : b));
  const v = asOf(scenario(susp, { days: DAYS, securities }), "2025-02-28");
  assert.deepEqual(always.emit(v).map((d) => d.code), ["sh600010"]);
});

test("a null priority suppresses the draft", () => {
  const p = compilePlaybook({ ...DEF, priority: { feature: "max_boards_within", n: 5, lag: 9 } });
  assert.deepEqual(p.emit(asOf(store, "2025-02-28")), []);
});

test("a false market gate emits nothing without reading any stock history", () => {
  let reads = 0;
  const view = asOf(store, "2025-02-28");
  const spy: AsOfView = { ...view, history: (c, n) => { reads++; return view.history(c, n); } };
  const gated = compilePlaybook({ ...DEF, when: { all: [DEF.when, { cmp: "gt", left: { feature: "mkt_limit_up" }, right: { const: 100 } }] } });
  assert.deepEqual(gated.emit(spy), []);
  assert.equal(reads, 0);
  assert.ok(compilePlaybook(DEF).emit(spy).length > 0 && reads > 0);
});

test("hash covers params and the feature library version", () => {
  const h = playbookHash(DEF);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.notEqual(playbookHash({ ...DEF, params: { ...DEF.params, minBoards: 3 } }), h);
  assert.equal(playbookHash(structuredClone(DEF)), h);
});

test("allowedStates is hashed as a set; predicate order is not", () => {
  const d = { ...DEF, allowedStates: ["REPAIR", "EXPANSION", "IGNITION"] } as PlaybookDef;
  const h = playbookHash(d);
  assert.equal(playbookHash({ ...d, allowedStates: ["IGNITION", "REPAIR", "EXPANSION"] }), h);
  assert.equal(compilePlaybook({ ...d, allowedStates: ["EXPANSION", "IGNITION", "REPAIR"] }).playbookHash, h);
  assert.notEqual(playbookHash({ ...d, allowedStates: ["REPAIR", "EXPANSION"] }), h);
  assert.deepEqual(d.allowedStates, ["REPAIR", "EXPANSION", "IGNITION"], "hashing does not sort the definition in place");
  const p = (k: number) => ({ cmp: "gt" as const, left: { feature: "pct_change" as const }, right: { const: k } });
  assert.notEqual(playbookHash({ ...DEF, when: { all: [p(1), p(2)] } }), playbookHash({ ...DEF, when: { all: [p(2), p(1)] } }));
});

test("compilePlaybook checks exit against the limits it is given, defaulting to the draft ruler", () => {
  const long = { ...DEF, exit: { maxHoldDays: 15, stopLossPct: null, takeProfitPct: null } };
  assert.throws(() => compilePlaybook(long), /maxHoldDays 15 outside 1\.\.10/);
  assert.equal(compilePlaybook(long, { maxHoldDays: 15 }).def.exit.maxHoldDays, 15);
  assert.throws(() => compilePlaybook(DEF, { maxHoldDays: 0 }), PlaybookDefinitionError);
});

test("definition errors are caught at compile time", () => {
  const withWhen = (when: PlaybookDef["when"]) => ({ ...DEF, when });
  const gt = (left: PlaybookDef["priority"]) => withWhen({ cmp: "gt", left, right: { const: 0 } });
  assert.throws(() => compilePlaybook(gt({ param: "nope" })), PlaybookDefinitionError);
  assert.throws(() => compilePlaybook({ ...DEF, priority: { feature: "close_to_ma" } }), PlaybookDefinitionError);
  assert.throws(() => compilePlaybook(gt({ feature: "pct_change", lag: 21 })), PlaybookDefinitionError);
  assert.throws(() => compilePlaybook(gt({ feature: "pct_change", lag: -1 })), PlaybookDefinitionError);
  assert.throws(() => compilePlaybook(gt({ feature: "pct_change", lag: 1.5 })), PlaybookDefinitionError);
  assert.throws(() => compilePlaybook(gt({ feature: "close_to_ma", n: 0 })), PlaybookDefinitionError);
  assert.throws(() => compilePlaybook(gt({ feature: "close_to_ma", n: 121 })), PlaybookDefinitionError);
  assert.throws(() => compilePlaybook(gt({ feature: "close_to_ma", n: 2.5 })), PlaybookDefinitionError);
  assert.throws(() => compilePlaybook(gt({ feature: "nope" as "amount" })), PlaybookDefinitionError);
  assert.throws(() => compilePlaybook({ ...DEF, exit: { maxHoldDays: 0, stopLossPct: null, takeProfitPct: null } }), PlaybookDefinitionError);
  assert.throws(() => compilePlaybook({ ...DEF, exit: { maxHoldDays: 1, stopLossPct: 0.1, takeProfitPct: null } }), PlaybookDefinitionError);
  assert.throws(() => compilePlaybook({ ...DEF, entry: { mode: "PASSIVE_LIMIT", limit: { base: "SIGNAL_CLOSE", bps: 1.5 } } }), PlaybookDefinitionError);
  assert.doesNotThrow(() => compilePlaybook(DEF));
});

test("Review Focus 1: emission never reads past asOf", () => {
  const def: PlaybookDef = {
    ...DEF,
    when: { all: [
      { cmp: "gt", left: { feature: "pct_change" }, right: { const: 0 } },
      { cmp: "gt", left: { feature: "mkt_limit_up", lag: 1 }, right: { const: 0 } },
      { cmp: "gt", left: { feature: "close_to_ma", n: 3 }, right: { const: -1 } },
    ] },
    priority: { feature: "max_boards_within", n: 5, lag: 1 },
  };
  const tampered = all.map((b) => (b.date === "2025-02-28" ? { ...b, open: 1, high: 99999, low: 1, close: 77777, preclose: 5, amount: 1 } : b));
  const a = compilePlaybook(def).emit(asOf(store, "2025-02-27"));
  const b = compilePlaybook(def).emit(asOf(scenario(tampered, { days: DAYS, securities }), "2025-02-27"));
  assert.ok(a.length > 0);
  assert.deepEqual(b, a);
});

test("the batch contract accepts a valid batch and rejects malformed ones", () => {
  const schema = JSON.parse(readFileSync(new URL("../../../contracts/playbook.schema.json", import.meta.url), "utf8"));
  const validate = new Ajv2020({ allErrors: true }).compile(schema);
  const batch: PlaybookBatch = { schema: "playbook-batch/1", batchId: "b1", playbooks: [DEF] };
  assert.equal(validate(batch), true, JSON.stringify(validate.errors));
  const bad = (f: (d: Record<string, unknown>) => void) => {
    const d = structuredClone(DEF) as unknown as Record<string, unknown>;
    f(d);
    return validate({ ...batch, playbooks: [d] });
  };
  assert.equal(bad((d) => { d.id = "a01-D-x"; }), false);
  assert.equal(bad((d) => { d.sources = []; }), false);
  assert.equal(bad((d) => { d.sources = ["P12"]; }), false);
  assert.equal(bad((d) => { d.allowedStates = []; }), false);
  assert.equal(bad((d) => { d.extra = 1; }), false);
  assert.equal(bad((d) => { d.when = { all: [{ cmp: "gt", left: { feature: "pct_change", lag: 21 }, right: { const: 0 } }] }; }), false);
  assert.equal(bad((d) => { d.when = { not: { not: { cmp: "gt", left: { feature: "amount" }, right: { param: "minBoards" } } } }; }), true);
  assert.equal(validate({ ...batch, schema: "playbook-batch/2" }), false);
});
