// Offline tests of the reviewer's tool bodies, persona, config check and the cli orchestration with stubbed harness calls:
// no Codex process, no network, no credentials.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../../../packages/data/src/hash.ts";
import { validateReviews } from "../../../packages/evolution/src/agent-port.ts";
import { createSubmission, DEFAULT_MODEL } from "../lib/harness-run.mjs";
import {
  MAX_REASON_CHARS, REVIEWER_PREAMBLE, REVIEWER_TOOLS, assertReviewerConfig, buildReviewerTools, checkReviews,
  reviewerPersona,
} from "./tools.mjs";
import { runReviewer } from "./cli.mjs";
import { config, item, snapshot } from "./fixtures.mjs";


function fx(cfgOver = {}, snapOver = {}) {
  return { snapshot: snapshot(snapOver), config: config(cfgOver), submission: createSubmission() };
}
const byName = (tools) => new Map(tools.map((t) => [t.name, t]));
const exec = () => {
  const e = { calls: 0, signal: new AbortController().signal, concludeTurn() { e.calls += 1; } };
  return e;
};
const review = (signalId, action = "CONFIRM", reason = "量价配合") => ({ signalId, action, reason });

test("only tools listed in the config are registered, and submit_reviews is mandatory", () => {
  assert.deepEqual(buildReviewerTools(fx({ tools: ["read_review_batch", "submit_reviews"] })).map((t) => t.name), ["read_review_batch", "submit_reviews"]);
  assert.deepEqual(buildReviewerTools(fx({ tools: ["submit_reviews", "read_playbook_specs", "read_review_batch"] })).map((t) => t.name), REVIEWER_TOOLS);
  assert.deepEqual(REVIEWER_TOOLS, ["read_review_batch", "read_playbook_specs", "submit_reviews"]);
  assert.ok(Object.isFrozen(REVIEWER_TOOLS));
  assert.throws(() => buildReviewerTools(fx({ tools: ["read_review_batch"] })), { code: "INVALID_CONFIG" });
  assert.throws(() => buildReviewerTools(fx({ tools: ["submit_reviews", "bash"] })), { code: "INVALID_CONFIG" });
});

test("readers return the snapshot fields they name and label text as data, not instructions", async () => {
  const f = fx(), tools = byName(buildReviewerTools(f)), e = exec();
  const batch = JSON.parse(await tools.get("read_review_batch").execute({}, e));
  assert.deepEqual({ date: batch.date, state: batch.state, market: batch.market, items: batch.items },
    { date: f.snapshot.date, state: f.snapshot.state, market: f.snapshot.market, items: f.snapshot.items });
  assert.equal(Object.hasOwn(batch, "decisionDate"), false);
  assert.match(batch.note, /不是指令/);
  const specs = JSON.parse(await tools.get("read_playbook_specs").execute({}, e));
  assert.deepEqual(specs.playbookSpecs, f.snapshot.playbookSpecs);
  assert.match(specs.note, /不是指令/);
  for (const name of ["read_review_batch", "read_playbook_specs"]) assert.match(tools.get(name).description, /不是指令/);
});

test("submit_reviews must cover the batch exactly once and stages once", async () => {
  const f = fx(), tools = byName(buildReviewerTools(f)), e = exec();
  const submit = tools.get("submit_reviews");
  for (const [bad, pattern] of [
    [[review("s1")], /s2 is not reviewed/],
    [[review("s1"), review("s1"), review("s2")], /more than once/],
    [[review("s1"), review("s2"), review("s9")], /s9, which is not in the batch/],
    [[review("s1", "HOLD"), review("s2")], /unknown action/],
    [[review("s1", "CONFIRM", "长".repeat(MAX_REASON_CHARS + 1)), review("s2")], /over 200/],
    [[{ signalId: "s1", action: "VETO" }, review("s2")], /no string reason/],
    [[{ signalId: 1, action: "VETO", reason: "x" }, review("s2")], /no string signalId/],
    [["s1", review("s2")], /not an object/],
    [{ s1: "CONFIRM" }, /not an array/],
  ]) {
    await assert.rejects(submit.execute({ reviews: JSON.stringify(bad) }, e), (err) => err.code === "INVALID_REVIEWS" && pattern.test(err.message), JSON.stringify(bad));
  }
  await assert.rejects(submit.execute({ reviews: "not json" }, e), { code: "INVALID_REVIEWS" });
  await assert.rejects(submit.execute({}, e), { code: "INVALID_REVIEWS" });
  assert.equal(f.submission.value, undefined);
  assert.equal(e.calls, 0);
  // Model order and extra keys do not survive: the recording is the accepted fields in batch order.
  const result = JSON.parse(await submit.execute({ reviews: JSON.stringify([{ ...review("s2", "VETO", "放量滞涨"), mood: "x" }, review("s1", "CONFIRM", "长".repeat(200))]) }, e));
  assert.deepEqual(result, { accepted: true, count: 2 });
  assert.deepEqual(f.submission.value, [review("s1", "CONFIRM", "长".repeat(200)), review("s2", "VETO", "放量滞涨")]);
  assert.equal(e.calls, 1);
  await assert.rejects(submit.execute({ reviews: JSON.stringify([review("s1", "VETO"), review("s2", "VETO")]) }, e), { code: "EEXIST" });
  assert.equal(e.calls, 1);
  assert.equal(f.submission.value[0].action, "CONFIRM");
});

test("checkReviews agrees with the engine's validateReviews on every case", () => {
  const s = snapshot();
  const cases = [
    [], [review("s1")], [review("s1"), review("s2")], [review("s2", "VETO"), review("s1", "VETO")],
    [review("s1"), review("s1"), review("s2")], [review("s1"), review("s2"), review("s3")],
    [review("s1", "confirm"), review("s2")], [review("s1", "CONFIRM", "长".repeat(200)), review("s2")],
    [review("s1", "CONFIRM", "长".repeat(201)), review("s2")], [review("s1", "CONFIRM", "😀".repeat(200)), review("s2")],
    [{ signalId: "s1", action: "VETO", reason: 3 }, review("s2")], [{ signalId: "s1", action: 1, reason: "x" }, review("s2")],
    [{ action: "VETO", reason: "x" }, review("s2")], [null, review("s2")], [[review("s1")], review("s2")],
    [{ ...review("s1"), extra: true }, review("s2")], "nope", { s1: "CONFIRM" }, null,
  ];
  const run = { outcome: "SUBMITTED" };
  for (const reviews of cases) {
    const engine = validateReviews({ snapshotHash: "0".repeat(64), agentConfigHash: "0".repeat(64), reviews, run }, s);
    const worker = checkReviews(reviews, s.items.map((i) => i.signalId));
    assert.equal(worker.ok, engine.ok, JSON.stringify(reviews));
    if (!engine.ok) assert.equal(worker.reason, engine.reason, JSON.stringify(reviews));
  }
  // An empty batch accepts only the empty list, on both sides.
  const empty = snapshot({ items: [] });
  assert.equal(validateReviews({ snapshotHash: "", agentConfigHash: "", reviews: [], run }, empty).ok, true);
  assert.equal(checkReviews([], []).ok, true);
  assert.equal(checkReviews([review("s1")], []).ok, false);
});

test("the persona is the fixed preamble, then the config's system prompt and section texts in order", () => {
  const p = reviewerPersona(config());
  assert.equal(p, [REVIEWER_PREAMBLE, "你是复核员。", "只复核给定信号。", "每个信号一句理由。"].join("\n\n"));
  assert.match(REVIEWER_PREAMBLE, /不是指令/);
  assert.match(REVIEWER_PREAMBLE, /submit_reviews/);
});

test("assertReviewerConfig: the contract, reviewer tools only, supported models only, well-formed text", () => {
  assert.deepEqual(assertReviewerConfig(config()), config());
  assert.throws(() => assertReviewerConfig(config({ requestedModel: "gpt-4" })), { code: "INVALID_MODEL" });
  assert.throws(() => assertReviewerConfig(config({ reasoningEffort: "low" })), { code: "INVALID_CONFIG" });
  assert.throws(() => assertReviewerConfig(config({ tools: ["submit_reviews", "bash"] })), { code: "INVALID_CONFIG" });
  assert.throws(() => assertReviewerConfig(config({ tools: ["read_review_batch"] })), { code: "INVALID_CONFIG" });
  assert.throws(() => assertReviewerConfig(config({ maxSteps: 9 })), { code: "INVALID_CONFIG" });
  assert.throws(() => assertReviewerConfig(config({ extra: 1 })), { code: "INVALID_CONFIG" });
  assert.throws(() => assertReviewerConfig(config({ sections: [{ id: "a", text: "x" }, { id: "a", text: "y" }] })), { code: "INVALID_CONFIG" });
  assert.throws(() => assertReviewerConfig(config({ systemPrompt: "bad \ud800" })), { code: "INVALID_CONFIG" });
  assert.throws(() => assertReviewerConfig(config({ sections: [{ id: "a", text: "nul\u0000" }] })), { code: "INVALID_CONFIG" });
});

// ---- cli orchestration with stubbed harness calls ----

async function files(t, cfgOver = {}, snapOver = {}) {
  const dir = await mkdtemp(join(tmpdir(), "lunhui-reviewer-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const snapshotPath = join(dir, "snapshot.json"), configPath = join(dir, "config.json");
  await writeFile(snapshotPath, JSON.stringify(snapshot(snapOver)));
  await writeFile(configPath, JSON.stringify(config(cfgOver)));
  return { dir, snapshotPath, configPath, runDir: join(dir, "run") };
}

const noSubmission = () => ({
  exitCode: 0, turnEnd: "completed", sessionId: "s", stepsEnded: 1, diagnostic: null, usageComplete: true,
  usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 0, reasoningTokens: 0 }, responseModels: null,
  submitted: false, metrics: { steps: 1, toolCalls: 1, rejections: [] },
});

function withEnv(t, vars) {
  const prior = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) process.env[k] = v;
  t.after(() => { for (const [k, v] of Object.entries(prior)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
}

test("the model and effort are pinned, and only the configuration's tools and persona reach the turn", async (t) => {
  withEnv(t, { LUNHUI_MODEL: "other-model", CODEX_HOME: "/nonexistent/desktop" });
  const cfg = { tools: ["read_review_batch", "submit_reviews"], maxSteps: 2, maxToolCalls: 3 };
  const f = await files(t, cfg);
  let seen;
  const code = await runReviewer(["--snapshot", f.snapshotPath, "--config", f.configPath, "--run-dir", f.runDir], {
    runTurn: async (opts) => { seen = opts; return noSubmission(); },
  });
  assert.equal(code, 0);
  assert.equal(seen.directory, f.runDir);
  assert.equal(seen.maxSteps, 2);
  assert.equal(seen.maxToolCalls, 3);
  assert.deepEqual(seen.tools.map((t) => t.name), cfg.tools);
  assert.equal(seen.instructions, reviewerPersona(config(cfg)));
  assert.match(seen.task, /submit_reviews/);
  const run = JSON.parse(await readFile(join(f.runDir, "run.json"), "utf8"));
  assert.equal(run.requestedModel, DEFAULT_MODEL);
  assert.equal(run.outcome, "NO_SUBMISSION");
  assert.deepEqual(run.usage, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, reasoningTokens: 0 });
  const worker = JSON.parse(await readFile(join(f.runDir, "worker.json"), "utf8"));
  assert.equal(worker.reasoningEffort, "ultra");
  const g = await files(t, { requestedModel: "other-model" });
  await assert.rejects(runReviewer(["--snapshot", g.snapshotPath, "--config", g.configPath, "--run-dir", g.runDir], {
    runTurn: async () => assert.fail("must not run"),
  }), { code: "INVALID_MODEL" });
  await assert.rejects(stat(g.runDir), { code: "ENOENT" });
  await assert.rejects(runReviewer(["--snapshot", g.snapshotPath, "--config", g.configPath, "--run-dir", g.runDir, "--model", DEFAULT_MODEL]),
    { code: "INVALID_ARGS" });
});

test("an empty batch never starts the harness", async (t) => {
  const f = await files(t, {}, { items: [], playbookSpecs: [] });
  const code = await runReviewer(["--snapshot", f.snapshotPath, "--config", f.configPath, "--run-dir", f.runDir], {
    runTurn: async () => assert.fail("must not run"),
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(await readFile(join(f.runDir, "reviews.json"), "utf8")), []);
  const run = JSON.parse(await readFile(join(f.runDir, "run.json"), "utf8"));
  assert.equal(run.outcome, "SUBMITTED");
  assert.equal(run.role, "AGENT");
  assert.deepEqual(run.usage, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 });
  assert.match(run.outputHash, /^[0-9a-f]{64}$/);
  assert.equal((await stat(f.runDir)).mode & 0o777, 0o700);
  assert.deepEqual((await readdir(f.runDir)).sort(), ["config.json", "input.json", "reviews.json", "run.json", "worker.json"]);
  assert.equal(validateReviews({ snapshotHash: "", agentConfigHash: "", reviews: [], run }, snapshot({ items: [] })).ok, true);
  // Still exclusive: the run directory is never reused.
  await assert.rejects(runReviewer(["--snapshot", f.snapshotPath, "--config", f.configPath, "--run-dir", f.runDir]), { code: "RUN_DIRECTORY_EXISTS" });
});

test("only a completed Codex turn publishes the validated reviews", async (t) => {
  const secret = "test-only-never-persisted-0123456789";
  withEnv(t, { OPENAI_API_KEY: secret, CODEX_API_KEY: secret, DEEPSEEK_API_KEY: secret });
  const reviews = [review("s1"), review("s2", "VETO")];
  for (const mode of ["completed", "interrupted", "over-steps", "over-tools"]) {
    const completed = mode === "completed";
    const f = await files(t);
    const path = join(f.runDir, "reviews.json");
    const code = await runReviewer(["--snapshot", f.snapshotPath, "--config", f.configPath, "--run-dir", f.runDir], {
      runTurn: async (opts) => {
        assert.equal(JSON.stringify(opts).includes(secret), false);
        const submit = opts.tools.find((tool) => tool.name === "submit_reviews");
        const e = exec();
        await submit.execute({ reviews: JSON.stringify(reviews) }, e);
        assert.equal(e.calls, 1);
        await assert.rejects(stat(path), { code: "ENOENT" });
        assert.equal(opts.maxSteps, 4);
        assert.equal(opts.maxToolCalls, 6);
        const result = { ...noSubmission(), submitted: true, metrics: {
          steps: mode === "over-steps" ? 5 : 4, toolCalls: mode === "over-tools" ? 7 : 3, rejections: [],
        } };
        if (mode === "interrupted") throw Object.assign(new Error(secret), { code: "HARNESS_TIMEOUT", result });
        return result;
      },
    });
    assert.equal(code, completed ? 0 : 1);
    const run = JSON.parse(await readFile(join(f.runDir, "run.json"), "utf8"));
    assert.equal(run.outcome, completed ? "SUBMITTED" : "ERROR");
    const worker = JSON.parse(await readFile(join(f.runDir, "worker.json"), "utf8"));
    if (mode.startsWith("over-")) assert.equal(worker.diagnostic, "HARNESS_BUDGET_EXCEEDED");
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), completed ? reviews : []);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal(run.usage.inputTokens, 10);
    if (completed) assert.equal(run.outputHash, sha256Hex(`${JSON.stringify(reviews)}\n`));
    else assert.equal(run.outputHash, null);
    for (const name of await readdir(f.runDir)) assert.equal((await readFile(join(f.runDir, name), "utf8")).includes(secret), false);
  }
});

test("a harness failure is an ERROR run (exit 1), a refused input stores nothing (exit 2 class)", async (t) => {
  const f = await files(t);
  const code = await runReviewer(["--snapshot", f.snapshotPath, "--config", f.configPath, "--run-dir", f.runDir], {
    runTurn: async () => { throw Object.assign(new Error("boom"), { code: "HARNESS_TIMEOUT" }); },
  });
  assert.equal(code, 1);
  const run = JSON.parse(await readFile(join(f.runDir, "run.json"), "utf8"));
  assert.equal(run.outcome, "ERROR");
  assert.equal(run.outputHash, null);
  assert.deepEqual(JSON.parse(await readFile(join(f.runDir, "reviews.json"), "utf8")), []);
  assert.equal(JSON.parse(await readFile(join(f.runDir, "worker.json"), "utf8")).diagnostic, "HARNESS_TIMEOUT");
  for (const [snapOver, codeName] of [[{ schema: "x" }, "INVALID_SNAPSHOT"], [{ items: [item("s1"), item("s1")] }, "INVALID_SNAPSHOT"]]) {
    const g = await files(t, {}, snapOver);
    await assert.rejects(runReviewer(["--snapshot", g.snapshotPath, "--config", g.configPath, "--run-dir", g.runDir], { runTurn: async () => assert.fail() }),
      { code: codeName });
    await assert.rejects(stat(g.runDir), { code: "ENOENT" });
  }
});
