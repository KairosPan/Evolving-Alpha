// The reviewer preset's only business plugin: wraps the tools of tools.mjs that the agent config lists with the pinned
// harness's defineTool and guards them. A tool outside config.tools, any tool after the submission and the
// (config.maxToolCalls + 1)th tool call are refused; a (config.maxSteps + 1)th model step aborts the turn. metrics.json keeps
// counts and fixed rejection classes only (never model text).
import { renameSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertReviewerConfig, buildReviewerTools } from "./tools.mjs";

export const name = "lunhui-reviewer";
export const inject = ["tools", "sessions"];
const ERROR_CLASSES = new Set(["INVALID_REVIEWS", "EEXIST"]);
const MAX_REJECTIONS = 20;

export async function apply(ctx) {
  const runtimeRequire = createRequire(process.env.LUNHUI_DSH_PACKAGE);
  const { defineTool } = await import(pathToFileURL(runtimeRequire.resolve("@deepseek-ai/dsh-tools")).href);
  const directory = process.env.LUNHUI_RUN_DIRECTORY;
  const snapshot = JSON.parse(await readFile(join(directory, "input.json"), "utf8"));
  // Re-checked here (the contract bounds maxSteps ≤ 8, maxToolCalls ≤ 16): a malformed config never starts a turn.
  const config = assertReviewerConfig(JSON.parse(await readFile(join(directory, "config.json"), "utf8")));
  const { maxSteps, maxToolCalls } = config;
  const tools = buildReviewerTools({ snapshot, config, runDirectory: directory });
  const allowed = new Set(tools.map((t) => t.name));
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
    if (steps > maxSteps) throw new Error(`LUNHUI_STEP_BUDGET: maximum ${maxSteps} model steps.`);
    return next();
  });
  ctx.tools.guard((exec) => {
    let refusal;
    if (!allowed.has(exec.name)) refusal = ["OUTSIDE_ALLOWLIST", "Tool is outside the reviewer allowlist."];
    else if (submitted) refusal = ["AFTER_SUBMIT", "Reviews already submitted; the turn is over."];
    else if (++toolCalls > maxToolCalls) refusal = ["TOOL_BUDGET", `LUNHUI_TOOL_BUDGET: maximum ${maxToolCalls} tool calls.`];
    if (!refusal) return undefined;
    reject(refusal[0]);
    metrics().catch(() => {});
    return refusal[1];
  });

  const output = { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: value }] };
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
        if (tool.name === "submit_reviews") submitted = true;
        await metrics();
        return result;
      },
    }));
  }
  await metrics();
  await writeFile(join(directory, "plugin-ready.json"), JSON.stringify({
    plugin: name, tools: tools.map((t) => t.name), maxSteps, maxToolCalls,
    // The model the profile resolves (`!!js process.env.LUNHUI_MODEL`): lets the offline test prove it came from the config.
    model: process.env.LUNHUI_MODEL,
    // Names only: lets the offline test prove the worker's environment came from the whitelist.
    envKeys: Object.keys(process.env).sort(),
  }), { mode: 0o600 });
}
