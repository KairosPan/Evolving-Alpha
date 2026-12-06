import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { AgentConfig, LedgerEvent } from "#ledger/types.ts";

export class LedgerValidationError extends Error {}

const load = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`../../../contracts/${name}.schema.json`, import.meta.url), "utf8"));

const ajv = new Ajv2020({ allErrors: true });
ajv.addSchema(load("signal"));
ajv.addSchema(load("outcome"));
ajv.addSchema(load("proposal"));
const ledgerSchema = load("ledger-event");
const validateLedgerEvent = ajv.compile(ledgerSchema);
const branchTypes = (ledgerSchema.oneOf as { properties: { type: { const: string } } }[]).map((b) => b.properties.type.const);

/** Throws LedgerValidationError unless `event` satisfies contracts/ledger-event.schema.json. */
export function validateEvent(event: LedgerEvent): void {
  if (validateLedgerEvent(event)) return;
  // oneOf errors list every branch; re-validate against the branch named by `type` for a readable message.
  const i = branchTypes.indexOf((event as { type: string }).type);
  const branch = i < 0 ? undefined : ajv.getSchema(`${ledgerSchema.$id as string}#/oneOf/${i}`);
  if (branch === undefined) throw new LedgerValidationError(`invalid ledger event: unknown type ${String((event as { type: unknown }).type)}`);
  branch(event);
  throw new LedgerValidationError(`invalid ${(event as { type: string }).type}: ${ajv.errorsText(branch.errors, { dataVar: "event" })}`);
}

/** Registers the custom `uniqueBy` keyword (JSON Schema cannot say "unique by property": `uniqueBy: "id"` on an array of objects) that agent-config.schema.json uses. Every consumer that compiles that schema must call this. */
export function registerAgentConfigKeywords(ajv: Ajv2020): Ajv2020 {
  return ajv.addKeyword({
    keyword: "uniqueBy", type: "array", schemaType: "string", errors: false,
    validate: (prop: string, data: unknown[]) => new Set(data.map((x) => (x as Record<string, unknown>)[prop])).size === data.length,
  });
}

const configAjv = registerAgentConfigKeywords(new Ajv2020({ allErrors: true }));
const validateAgentConfigSchema = configAjv.compile(load("agent-config"));

/** Throws LedgerValidationError unless `config` satisfies contracts/agent-config.schema.json. */
export function validateAgentConfig(config: unknown): asserts config is AgentConfig {
  if (validateAgentConfigSchema(config)) return;
  throw new LedgerValidationError(`invalid agent config: ${configAjv.errorsText(validateAgentConfigSchema.errors, { dataVar: "config" })}`);
}
