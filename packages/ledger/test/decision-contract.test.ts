// Self-evolution design §9/§19: Decision gains a nullable signal_id and its strategy_id enum is opened to playbook ids.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";

const read = (rel: string): unknown => JSON.parse(readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8"));
const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(read("contracts/decision.schema.json") as object);

function decisionOf(example: string): Record<string, unknown> {
  const find = (o: unknown): Record<string, unknown> | null => {
    if (typeof o !== "object" || o === null) return null;
    if ("decision_id" in o && "strategy_id" in o) return o as Record<string, unknown>;
    for (const v of Object.values(o)) { const r = find(v); if (r !== null) return r; }
    return null;
  };
  return find(read(example))!;
}

test("final review spec gap: decision.schema has a nullable signal_id and accepts playbook ids as strategy_id", () => {
  for (const ex of ["examples/synthetic-wait.json", "examples/synthetic-repair.json"]) {
    const d = decisionOf(ex);
    assert.equal(validate(d), true, JSON.stringify(validate.errors));
    assert.equal(validate({ ...d, signal_id: "sig-1" }), true);
    const { signal_id: _drop, ...without } = d;
    assert.equal(validate(without), false, "signal_id is required (nullable)");
  }
  const repair = decisionOf("examples/synthetic-repair.json");
  assert.equal(validate({ ...repair, strategy_id: "R05-D-first-yin" }), true, "a playbook id is a strategy id");
  assert.equal(validate({ ...repair, strategy_id: "NONE" }), false, "a PROPOSE decision still needs a strategy");
});
