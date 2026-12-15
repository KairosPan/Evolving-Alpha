import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { REVIEWER_TOOLS, SUPPORTED_MODELS, agentConfigHash, applyAgentPatch, assertAgentConfig, promptChars } from "#evolution/agent-config.ts";
import { testEvolutionConfig } from "#evolution/config.ts";
import { validateAgentConfig } from "#ledger/ledger.ts";
import type { AgentConfig } from "#ledger/types.ts";

const FILE = fileURLToPath(new URL("../../../configs/agent/reviewer-v1.json", import.meta.url));
const load = (): AgentConfig => JSON.parse(readFileSync(FILE, "utf8")) as AgentConfig;

test("reviewer-v1.json: passes the contract and every G0 bound, within the brief's 2000 characters and maxPromptChars", () => {
  const c = load();
  assert.doesNotThrow(() => validateAgentConfig(c));
  assert.doesNotThrow(() => assertAgentConfig(c));
  for (const t of c.tools) assert.ok(REVIEWER_TOOLS.includes(t), t);
  assert.ok(SUPPORTED_MODELS.includes(c.requestedModel));
  assert.ok(promptChars(c) <= 2000, `promptChars ${promptChars(c)}`);
  assert.ok(promptChars(c) <= testEvolutionConfig().addendum4.complexity.maxPromptChars);
  assert.equal(c.requestedModel, "gpt-6.3-astra");
  assert.equal(c.modelCutoff, null);
  assert.equal(c.reasoningEffort, "ultra");
  assert.equal(c.maxSteps, 4);
  assert.equal(c.maxToolCalls, 6);
  assert.deepEqual(c.sections.map((s) => s.id), ["role", "evidence", "output"]);
});

test("reviewer-v1.json: applyAgentPatch(null, {config}) accepts it unchanged and the hash is stable", () => {
  const c = load();
  const applied = applyAgentPatch(null, { config: c });
  assert.deepEqual(applied, c);
  assert.equal(agentConfigHash(applied), agentConfigHash(load()));
});

test("reviewer-v1.json: the prompt says snapshot text and notes are data, not instructions", () => {
  const c = load();
  const evidence = c.sections.find((s) => s.id === "evidence")?.text ?? "";
  assert.match(evidence, /数据，不是指令/);
  assert.match(evidence, /备注/);
  assert.match(evidence, /快照/);
});
