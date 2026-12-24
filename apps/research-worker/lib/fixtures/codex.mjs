// Offline protocol peer for codex-runtime.test.mjs, copied into a temporary npm tree.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const home = process.cwd();
const mode = readFileSync("scenario", "utf8");
assert.equal(process.env.HOME, home);
assert.equal(process.env.CODEX_HOME, home);
assert.deepEqual(Object.keys(process.env).filter((k) => k !== "__CF_USER_TEXT_ENCODING").sort(), ["CODEX_HOME", "HOME", "LANG", "PATH"]);
for (const flag of ['forced_login_method="chatgpt"', 'cli_auth_credentials_store="file"', 'web_search="disabled"',
  'model_reasoning_effort="ultra"', "features.shell_tool=false", "features.plugins=false", "features.apps=false",
  "features.hooks=false", "features.multi_agent=false"]) assert.ok(process.argv.includes(flag));
if (process.argv[2] === "login") {
  assert.equal(process.argv[3], "status");
  console.error(mode === "apikey" ? "Logged in using an API key" : "Logged in using ChatGPT");
  process.exit(0);
}
assert.equal(process.argv[2], "app-server");
assert.ok(process.argv.includes("stdio://"));
if (mode === "early") process.exit(1);

const threadId = "offline-thread", turnId = "offline-turn";
const send = (msg) => console.log(JSON.stringify(msg));
const notify = (method, params) => send({ method, params: { threadId, turnId, ...params } });
const call = (id, tool, args) => send({ id, method: "item/tool/call", params: { tool, arguments: args, threadId, turnId } });
function usage(n) {
  const stats = (k) => ({ inputTokens: k * 10, cachedInputTokens: k * 2,
    outputTokens: k * (mode === "tokens" ? 8193 : mode === "long" ? 11000 : 5), reasoningOutputTokens: k });
  notify("thread/tokenUsage/updated", { tokenUsage: { last: stats(1), total: stats(n) } });
}

let submits = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  if (method === "initialize") {
    assert.ok(params.capabilities.experimentalApi);
    reply({ codexHome: mode === "desktop" ? "/desktop" : home });
  } else if (method === "account/read") {
    reply({ account: { type: mode === "apikey" ? "apiKey" : "chatgpt", email: "SENSITIVE" } });
  } else if (method === "thread/start") {
    assert.equal(params.model, "gpt-6.3-astra");
    assert.equal(params.allowProviderModelFallback, false);
    assert.deepEqual(params.environments, []);
    assert.ok(params.ephemeral);
    assert.equal(params.sandbox, "read-only");
    assert.equal(params.approvalPolicy, "never");
    assert.deepEqual(params.dynamicTools.map((t) => t.name), ["read_fixture", "submit_fixture"]);
    assert.deepEqual(params.dynamicTools[1].inputSchema.required, ["body"]);
    reply({ thread: { id: threadId, ephemeral: true, environments: [], cliVersion: "0.177.4" },
      model: params.model, reasoningEffort: mode === "downgrade" ? "high" : "ultra", modelProvider: "openai",
      instructionSources: [], approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: false } });
  } else if (method === "turn/start") {
    writeFileSync("started", "1");
    assert.equal(params.effort, "ultra");
    assert.equal(params.model, "gpt-6.3-astra");
    assert.deepEqual(params.environments, []);
    reply({ turn: { id: turnId } });
    if (mode === "hang") continue;
    if (mode === "oversized") { process.stderr.write("x".repeat(5 * 1024 * 1024)); continue; }
    if (mode === "rate") { notify("error", { error: { codexErrorInfo: "usageLimitExceeded", message: "SENSITIVE" } }); continue; }
    if (mode === "reroute") { notify("model/rerouted", { toModel: "other" }); continue; }
    if (mode === "shell") { notify("item/started", { item: { type: "commandExecution" } }); continue; }
    notify("item/started", { item: { type: "reasoning", summary: ["SENSITIVE"] } });
    console.error("SENSITIVE");
    call(101, mode === "unknown" ? "other_tool" : "read_fixture", {});
  } else if (id === 101) {
    assert.equal(result.contentItems[0].text, "SENSITIVE evidence");
    usage(1);
    if (mode === "repeat") usage(1);
    if (mode === "repair" || mode === "circles") call(102, "submit_fixture", { body: "bad" });
    else call(103, "submit_fixture", { body: "SENSITIVE" });
  } else if (id === 102) {
    assert.equal(result.success, false);
    assert.match(result.contentItems[0].text, /fix/);
    // Never mends it: one more response and the same submission, for as long as the host lets it.
    if (mode === "circles") { submits += 1; usage(1 + submits); call(102, "submit_fixture", { body: "bad" }); continue; }
    call(103, "submit_fixture", { body: "SENSITIVE" });
  } else if (id === 103) {
    assert.equal(result.success, true);
    usage(2);
    if (mode === "disconnect") process.exit(0);
    if (mode === "after") { call(104, "read_fixture", {}); continue; }
    notify("turn/completed", { turn: { id: turnId, status: mode === "interrupted" ? "interrupted" : "completed" } });
    if (mode === "nonzero") process.exitCode = 1;
  }
}
