// The proposer preset's only business plugin: wraps the six tools of tools.mjs with the pinned harness's defineTool and
// guards them. A tool outside the allowlist, any tool after the submission and the 17th tool call are refused; a 9th
// model step aborts the turn. metrics.json keeps counts and fixed rejection classes only (never model text).
import { renameSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PROPOSER_TOOLS, buildProposerTools, createDraftValidator } from "./tools.mjs";

export const name = "lunhui-proposer";
export const inject = ["tools", "sessions"];
export const MAX_STEPS = 8;
export const MAX_TOOL_CALLS = 16;
const ALLOWED = new Set(PROPOSER_TOOLS);
const PASSAGES_URL = new URL("../../../references/lunhui/extracted.txt", import.meta.url);
const ERROR_CLASSES = new Set(["INVALID_DRAFTS", "PASSAGE_REFUSED", "EEXIST"]);
const MAX_REJECTIONS = 20;

export async function apply(ctx) {
  const runtimeRequire = createRequire(process.env.LUNHUI_DSH_PACKAGE);
  const { defineTool } = await import(pathToFileURL(runtimeRequire.resolve("@deepseek-ai/dsh-tools")).href);
  const directory = process.env.LUNHUI_RUN_DIRECTORY;
  const input = JSON.parse(await readFile(join(directory, "input.json"), "utf8"));
  const passagesText = await readFile(PASSAGES_URL, "utf8");
  let steps = 0, toolCalls = 0, submitted = false;
  const rejections = [];
  // Synchronous and atomic (temp file + rename): the guard (a sync callback) records its refusal before returning, and a
  // reader never sees a half-written metrics.json.
  const metrics = async () => {
    const tmp = join(directory, "metrics.json.tmp");
    writeFileSync(tmp, JSON.stringify({ steps, toolCalls, submitted, rejections }), { mode: 0o600 });
    renameSync(tmp, join(directory, "metrics.json"));
  };
  const reject = (category) => {
    rejections.push(category);
    if (rejections.length > MAX_REJECTIONS) rejections.shift();
  };

  ctx.on("agent/pre-step", async (_payload, next) => {
    steps += 1;
    await metrics();
    if (steps > MAX_STEPS) throw new Error(`LUNHUI_STEP_BUDGET: maximum ${MAX_STEPS} model steps.`);
    return next();
  });
  ctx.tools.guard((exec) => {
    let refusal;
    if (!ALLOWED.has(exec.name)) refusal = ["OUTSIDE_ALLOWLIST", "Tool is outside the proposer allowlist."];
    else if (submitted) refusal = ["AFTER_SUBMIT", "Proposals already submitted; the turn is over."];
    else if (++toolCalls > MAX_TOOL_CALLS) refusal = ["TOOL_BUDGET", `LUNHUI_TOOL_BUDGET: maximum ${MAX_TOOL_CALLS} tool calls.`];
    if (!refusal) return undefined;
    reject(refusal[0]);
    metrics().catch(() => {});
    return refusal[1];
  });

  const output = { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: value }] };
  const tools = buildProposerTools({ input, passagesText, runDirectory: directory, validateDrafts: createDraftValidator({ maxProposals: input.maxProposals, passageIds: input.passageIds }) });
  for (const tool of tools) {
    ctx.tools.register(defineTool({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      output,
      execute: async (args, exec) => {
        exec.signal.throwIfAborted();
        let result;
        try {
          result = await tool.execute(args ?? {}, exec);
        } catch (error) {
          reject(ERROR_CLASSES.has(error?.code) ? error.code : "OTHER");
          await metrics();
          throw error;
        }
        if (tool.name === "submit_proposals") submitted = true;
        await metrics();
        return result;
      },
    }));
  }
  await metrics();
  await writeFile(join(directory, "plugin-ready.json"), JSON.stringify({
    plugin: name, tools: tools.map((t) => t.name), maxSteps: MAX_STEPS, maxToolCalls: MAX_TOOL_CALLS,
    // Names only: lets the offline test prove the worker's environment came from the whitelist.
    envKeys: Object.keys(process.env).sort(),
  }), { mode: 0o600 });
}
