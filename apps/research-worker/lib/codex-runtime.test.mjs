// Exercise the production spawn, stdio and file boundaries without touching a real
// Codex installation, user home or network. No test overrides in the runtime.
import test from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

async function scenario(t, mode) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-offline-")));
  const overrides = { HOME: root, CODEX_HOME: join(root, ".codex"), OPENAI_API_KEY: "SENSITIVE",
    CODEX_API_KEY: "SENSITIVE", DEEPSEEK_API_KEY: "SENSITIVE", CODEX_THREAD_ID: "SENSITIVE", NODE_OPTIONS: "SENSITIVE" };
  const previous = Object.entries(overrides).map(([key]) => [key, process.env[key]]);
  Object.assign(process.env, overrides);
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  assert.equal(homedir(), root);
  const lib = join(root, "apps/research-worker/lib");
  const pkg = join(root, "node_modules/@openai/codex");
  const home = join(root, ".local/share/evolving-alpha/codex");
  const directory = join(root, "run");
  for (const dir of [lib, join(pkg, "bin"), directory, process.env.CODEX_HOME])
    await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const file of ["codex-home.mjs", "codex-runtime.mjs"])
    await copyFile(new URL(file, import.meta.url), join(lib, file));
  await copyFile(new URL("fixtures/codex.mjs", import.meta.url), join(pkg, "bin/codex.js"));
  await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "@openai/codex", type: "module", version: "0.177.4" }));
  await writeFile(join(process.env.CODEX_HOME, "auth.json"), "unchanged", { mode: 0o600 });
  if (mode === "linked") {
    await mkdir(join(home, ".."), { recursive: true });
    await symlink(process.env.CODEX_HOME, home);
  } else if (mode !== "missing") {
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeFile(join(home, "auth.json"), "fixture", { mode: 0o600 });
    await writeFile(join(home, "scenario"), mode);
  }
  const runtime = await import(pathToFileURL(join(lib, "codex-runtime.mjs")));
  const tools = [
    { name: "read_fixture", description: "read", parameters: {}, async execute() { return "SENSITIVE evidence"; } },
    { name: "submit_fixture", description: "submit", parameters: { body: { type: "string", required: true } },
      async execute({ body }, exec) {
        if (body === "bad") throw Object.assign(new Error("fix SENSITIVE"), { code: "INVALID_ANALYSIS", category: "TEXT" });
        assert.equal(body, "SENSITIVE");
        exec.concludeTurn();
        return "ok";
      } },
  ];
  const run = (opts = {}) => runtime.runCodexTurn({ directory, tools, task: "SENSITIVE", instructions: "test",
    timeoutMs: 5000, maxSteps: 2, maxToolCalls: 3, ...opts });
  return { ...runtime, run, home, directory };
}

test("project login is distinct, ChatGPT-only, and private in both status checks", async (t) => {
  const { checkCodexLogin, checkCodexLoginAsync, home } = await scenario(t, "ok");
  assert.equal(checkCodexLogin().home, home);
  assert.deepEqual(await checkCodexLoginAsync(), checkCodexLogin());
});

for (const mode of ["missing", "linked", "apikey", "desktop", "downgrade"]) {
  test("never releases a task with " + mode, async (t) => {
    const { run, home, checkCodexLogin } = await scenario(t, mode);
    const code = { missing: "MISSING_CREDENTIAL", linked: "CONFIG_INVALID", apikey: "HARNESS_AUTH_FAILED",
      desktop: "CONFIG_INVALID", downgrade: "INVALID_MODEL" }[mode];
    if (mode === "apikey") assert.throws(checkCodexLogin, { code: "MISSING_CREDENTIAL" });
    await assert.rejects(run(), { code });
    await assert.rejects(stat(join(home, "started")), { code: "ENOENT" });
    assert.equal(await readFile(join(process.env.CODEX_HOME, "auth.json"), "utf8"), "unchanged");
  });
}

test("tool validation feedback, usage and events contain only the permitted fields", async (t) => {
  const { run, directory } = await scenario(t, "repair");
  const observed = [];
  const result = await run({ onEvent(event) { observed.push(event); } });
  assert.equal(result.submitted, true);
  assert.equal(result.usageComplete, true);
  assert.deepEqual(result.usage, { inputTokens: 16, cacheReadTokens: 4, outputTokens: 10, reasoningTokens: 2 });
  assert.equal(result.metrics.toolCalls, 3);
  assert.deepEqual(result.metrics.validationRejections, ["TEXT"]);
  assert.deepEqual(result.events, observed);
  assert.doesNotMatch(JSON.stringify(result), /SENSITIVE/);
  for (const name of ["events", "metrics"]) {
    const path = join(directory, name + ".json");
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), result[name]);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
});

test("repeated cumulative usage is not a new step or an extra charge", async (t) => {
  const { run } = await scenario(t, "repeat");
  const result = await run();
  assert.equal(result.metrics.steps, 2);
  assert.equal(result.usage.inputTokens, 16);
});

for (const [mode, code, options] of [
  ["steps", "HARNESS_BUDGET_EXCEEDED", { maxSteps: 1 }],
  ["tokens", "HARNESS_BUDGET_EXCEEDED"],
  ["calls", "HARNESS_BUDGET_EXCEEDED", { maxToolCalls: 1 }],
  ["unknown", "HARNESS_INCOMPLETE"], ["shell", "HARNESS_INCOMPLETE"], ["after", "HARNESS_INCOMPLETE"],
  ["reroute", "INVALID_MODEL"], ["rate", "HARNESS_RATE_LIMITED"], ["interrupted", "HARNESS_FAILED"],
  ["nonzero", "HARNESS_INCOMPLETE"], ["disconnect", "HARNESS_INCOMPLETE"], ["oversized", "HARNESS_OUTPUT_LIMIT"],
  ["hang", "HARNESS_TIMEOUT", { timeoutMs: 1000 }],
]) {
  test("rejects " + mode + " without publishing a result", async (t) => {
    const { run } = await scenario(t, mode);
    await assert.rejects(run(options), (error) => {
      assert.equal(error.code, code);
      assert.equal(error.result?.submitted, false);
      assert.doesNotMatch(JSON.stringify(error), /SENSITIVE/);
      return true;
    });
  });
}

test("an uncapped turn is ended by its time, not by how long its responses are or how many it takes", async (t) => {
  const { run, directory } = await scenario(t, "long");
  let n = 0;
  const fresh = async () => {
    const dir = join(directory, String(++n));
    await mkdir(dir, { mode: 0o700 });
    return dir;
  };
  // 11,000 output tokens a response: over the 8,192 every other turn gets.
  await assert.rejects(run({ directory: await fresh() }), { code: "HARNESS_BUDGET_EXCEEDED" });
  const result = await run({ directory: await fresh(), uncapped: true, maxSteps: undefined, maxToolCalls: undefined });
  assert.equal(result.submitted, true);
  assert.equal(result.usage.outputTokens, 22000);
  // A turn's own caps mean nothing beside it, and it is a plain yes or no.
  assert.equal((await run({ directory: await fresh(), uncapped: true, maxSteps: 1, maxToolCalls: 1 })).metrics.steps, 2);
  for (const uncapped of [1, "true", null]) await assert.rejects(run({ directory: await fresh(), uncapped }), { code: "INVALID_PRESET" });
  // Without it a turn still needs its caps.
  await assert.rejects(run({ directory: await fresh(), maxSteps: undefined }), { code: "INVALID_PRESET" });
});

test("an uncapped turn takes a hundred responses at most, so one gone in circles still ends", async (t) => {
  const { run } = await scenario(t, "circles");
  await assert.rejects(run({ uncapped: true, maxSteps: undefined, maxToolCalls: undefined, timeoutMs: 60_000 }), { code: "HARNESS_BUDGET_EXCEEDED" });
});

test("only an uncapped turn may be given more than 600 s, and its time still ends it", async (t) => {
  const { run, directory } = await scenario(t, "hang");
  await assert.rejects(run({ timeoutMs: 600_001 }), { code: "INVALID_TIMEOUT" });
  for (const timeoutMs of [999, 2 ** 31, 1.5]) await assert.rejects(run({ uncapped: true, timeoutMs }), { code: "INVALID_TIMEOUT" });
  const dir = join(directory, "timed");
  await mkdir(dir, { mode: 0o700 });
  await assert.rejects(run({ directory: dir, uncapped: true, timeoutMs: 1000 }), { code: "HARNESS_TIMEOUT" });
});

test("a failed PID write prevents any task from being sent", async (t) => {
  const { run, home } = await scenario(t, "ok");
  await assert.rejects(run({ onWorkerStarted() { throw new Error("private"); } }), { code: "STORAGE_FAILED" });
  await assert.rejects(stat(join(home, "started")), { code: "ENOENT" });
});

test("an early process exit during the PID write is detected", async (t) => {
  const { run } = await scenario(t, "early");
  await assert.rejects(run({ onWorkerStarted: () => delay(150) }), { code: "HARNESS_INCOMPLETE" });
});

test("cancellation during the PID write waits for the lock owner, without sending the task", async (t) => {
  const { run, home } = await scenario(t, "ok");
  const control = new AbortController();
  let settled = false;
  await assert.rejects(run({ signal: control.signal, async onWorkerStarted() {
    control.abort();
    await delay(60);
    settled = true;
  } }), { code: "ABORTED" });
  assert.ok(settled);
  await assert.rejects(stat(join(home, "started")), { code: "ENOENT" });
});
