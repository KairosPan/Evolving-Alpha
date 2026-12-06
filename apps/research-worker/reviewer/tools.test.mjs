// Offline tests of the reviewer's tool bodies, persona, config check and the cli orchestration with stubbed harness calls:
// no dsh process, no network, no credentials.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateReviews } from "../../../packages/evolution/src/agent-port.ts";
import { prepareRun } from "../lib/harness-run.mjs";
import {
  MAX_REASON_CHARS, REVIEWER_PREAMBLE, REVIEWER_TOOLS, assertReviewerConfig, buildReviewerTools, checkReviews, renderReviewerPatch,
  reviewerPersona,
} from "./tools.mjs";
import { runReviewer } from "./cli.mjs";
import { config, item, snapshot } from "./fixtures.mjs";


let tmpRoot;
test.before(async () => { tmpRoot = await mkdtemp(join(tmpdir(), "lunhui-reviewer-tools-")); });
test.after(() => rm(tmpRoot, { recursive: true, force: true }));
let n = 0;
function fx(cfgOver = {}, snapOver = {}) {
  return { snapshot: snapshot(snapOver), config: config(cfgOver), runDirectory: join(tmpRoot, `run-${n++}`) };
}
async function freshDir(f) {
  await mkdir(f.runDirectory);
  return f;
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

test("submit_reviews must cover the batch exactly once and writes once", async () => {
  const f = await freshDir(fx()), tools = byName(buildReviewerTools(f)), e = exec();
  const submit = tools.get("submit_reviews");
  const path = join(f.runDirectory, "reviews.json");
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
  await assert.rejects(stat(path), { code: "ENOENT" });
  assert.equal(e.calls, 0);
  // Model order and extra keys do not survive: the recording is the accepted fields in batch order.
  const result = JSON.parse(await submit.execute({ reviews: JSON.stringify([{ ...review("s2", "VETO", "放量滞涨"), mood: "x" }, review("s1", "CONFIRM", "长".repeat(200))]) }, e));
  assert.deepEqual(result, { accepted: true, count: 2 });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), [review("s1", "CONFIRM", "长".repeat(200)), review("s2", "VETO", "放量滞涨")]);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(e.calls, 1);
  await assert.rejects(submit.execute({ reviews: JSON.stringify([review("s1", "VETO"), review("s2", "VETO")]) }, e), { code: "EEXIST" });
  assert.equal(e.calls, 1);
  assert.equal(JSON.parse(await readFile(path, "utf8"))[0].action, "CONFIRM");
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
  const patched = renderReviewerPatch("a: __LUNHUI_PERSONA__\nb: __LUNHUI_REASONING_EFFORT__\nc: __LUNHUI_REASONING_EFFORT__\n",
    config({ systemPrompt: "引号\" 反斜杠\\ 换行\n控制\u007f\u0085 __LUNHUI_REASONING_EFFORT__ 😀", reasoningEffort: "high" }));
  const lines = patched.split("\n");
  assert.equal(JSON.parse(lines[0].slice(3)), reviewerPersona(config({ systemPrompt: "引号\" 反斜杠\\ 换行\n控制\u007f\u0085 __LUNHUI_REASONING_EFFORT__ 😀" })));
  assert.equal(/[\u007f-\u009f]/.test(lines[0]), false);
  assert.equal(lines[1], "b: high");
  assert.equal(lines[2], "c: high");
  assert.throws(() => renderReviewerPatch("a: 1\n", config()), { code: "INVALID_PRESET" });
});

test("assertReviewerConfig: the contract, reviewer tools only, supported models only, well-formed text", () => {
  assert.deepEqual(assertReviewerConfig(config()), config());
  assert.throws(() => assertReviewerConfig(config({ requestedModel: "gpt-4" })), { code: "INVALID_MODEL" });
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

test("Review Focus 2: the model comes from the config only", async (t) => {
  withEnv(t, { LUNHUI_MODEL: "deepseek-v4-pro" });
  const f = await files(t, { requestedModel: "deepseek-flash" });
  const seen = [];
  const code = await runReviewer(["--snapshot", f.snapshotPath, "--config", f.configPath, "--run-dir", f.runDir], {
    prepareRun: async (opts) => { seen.push(opts); return prepareRun(opts); },
    runHeadless: async ({ prepared }) => { seen.push(prepared); return noSubmission(); },
  });
  assert.equal(code, 0);
  assert.equal(seen[0].model, "deepseek-flash");
  assert.equal(seen[1].env.LUNHUI_MODEL, "deepseek-flash");
  assert.deepEqual(seen[0].toolNames, REVIEWER_TOOLS);
  const run = JSON.parse(await readFile(join(f.runDir, "run.json"), "utf8"));
  assert.equal(run.requestedModel, "deepseek-flash");
  assert.equal(run.outcome, "NO_SUBMISSION");
  assert.deepEqual(run.usage, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, reasoningTokens: 0 });
  // The persona and the reasoning effort reached the profile the launcher loads.
  const patch = await readFile(join(f.runDir, "dsh-home/profiles/lunhui-reviewer/cordis.patch.yml"), "utf8");
  const line = patch.split("\n").find((l) => l.trim().startsWith("personaPrefix:"));
  assert.equal(JSON.parse(line.trim().slice("personaPrefix:".length)), reviewerPersona(config()));
  assert.equal(patch.includes("__LUNHUI_"), false);
  assert.match(patch, /reasoningEffort: low/);
  // A model outside SUPPORTED_MODELS is refused before anything is created.
  const g = await files(t, { requestedModel: "deepseek-chat" });
  await assert.rejects(runReviewer(["--snapshot", g.snapshotPath, "--config", g.configPath, "--run-dir", g.runDir], {
    prepareRun: async () => assert.fail("must not prepare"), runHeadless: async () => assert.fail("must not run"),
  }), { code: "INVALID_MODEL" });
  await assert.rejects(stat(g.runDir), { code: "ENOENT" });
  await assert.rejects(runReviewer(["--snapshot", g.snapshotPath, "--config", g.configPath, "--run-dir", g.runDir, "--model", "deepseek-flash"]),
    { code: "INVALID_ARGS" });
});

test("an empty batch never starts the harness", async (t) => {
  const f = await files(t, {}, { items: [], playbookSpecs: [] });
  const code = await runReviewer(["--snapshot", f.snapshotPath, "--config", f.configPath, "--run-dir", f.runDir], {
    prepareRun: async () => assert.fail("must not prepare"), runHeadless: async () => assert.fail("must not run"),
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

test("a submitted run is recorded with its output hash, and the key is never persisted", async (t) => {
  const secret = "sk-test-only-never-persisted-0123456789";
  withEnv(t, { DEEPSEEK_API_KEY: secret });
  const f = await files(t);
  let keySeen;
  const code = await runReviewer(["--snapshot", f.snapshotPath, "--config", f.configPath, "--run-dir", f.runDir], {
    prepareRun,
    runHeadless: async ({ prepared, apiKey }) => {
      keySeen = apiKey;
      await writeFile(join(prepared.directory, "reviews.json"), JSON.stringify([review("s1"), review("s2", "VETO")]), { flag: "wx" });
      return { ...noSubmission(), submitted: true };
    },
  });
  assert.equal(code, 0);
  assert.equal(keySeen, secret);
  const run = JSON.parse(await readFile(join(f.runDir, "run.json"), "utf8"));
  assert.equal(run.outcome, "SUBMITTED");
  assert.match(run.outputHash, /^[0-9a-f]{64}$/);
  const walk = async (d) => (await Promise.all((await readdir(d, { withFileTypes: true })).map((e) =>
    e.isDirectory() ? walk(join(d, e.name)) : readFile(join(d, e.name), "utf8")))).flat();
  for (const text of await walk(f.runDir)) assert.equal(text.includes(secret), false);
});

test("a harness failure is an ERROR run (exit 1), a refused input stores nothing (exit 2 class)", async (t) => {
  const f = await files(t);
  const code = await runReviewer(["--snapshot", f.snapshotPath, "--config", f.configPath, "--run-dir", f.runDir], {
    prepareRun, runHeadless: async () => { throw Object.assign(new Error("boom"), { code: "HARNESS_TIMEOUT" }); },
  });
  assert.equal(code, 1);
  const run = JSON.parse(await readFile(join(f.runDir, "run.json"), "utf8"));
  assert.equal(run.outcome, "ERROR");
  assert.equal(run.outputHash, null);
  assert.deepEqual(JSON.parse(await readFile(join(f.runDir, "reviews.json"), "utf8")), []);
  assert.equal(JSON.parse(await readFile(join(f.runDir, "worker.json"), "utf8")).diagnostic, "HARNESS_TIMEOUT");
  for (const [snapOver, codeName] of [[{ schema: "x" }, "INVALID_SNAPSHOT"], [{ items: [item("s1"), item("s1")] }, "INVALID_SNAPSHOT"]]) {
    const g = await files(t, {}, snapOver);
    await assert.rejects(runReviewer(["--snapshot", g.snapshotPath, "--config", g.configPath, "--run-dir", g.runDir], { prepareRun, runHeadless: async () => assert.fail() }),
      { code: codeName });
    await assert.rejects(stat(g.runDir), { code: "ENOENT" });
  }
});
