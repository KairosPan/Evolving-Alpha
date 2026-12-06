# SPIKE: official dsh 0.2.0-rc.2 for the proposer preset (E4 Task 12, Step 1)

Date: 2026-11-27. Harness: `@deepseek-ai/dsh@0.2.0-rc.2`, installed with `npm --prefix apps/research-worker install`
(the same version frontend/ pins). No credential was available or used, and no provider request was made.

## How it was run

A throwaway profile (outside the repo) with the complete tree of `frontend/harness/cordis.patch.yml` and a temporary
plugin in place of the business plugin. The plugin registered `ctx.on("*")` and `ctx.on("session/event")` and logged
event names and data keys only. The launcher ran once with `--profile spike --json "spike"` and a bare environment:
`PATH`, `LANG`, a private `DSH_HOME`, `DSH_TELEMETRY_DISABLED=1` and `LUNHUI_MODEL=deepseek-flash`, with no
`DEEPSEEK_API_KEY`.

Result: exit code 1. On stderr, `dsh: MISSING_CREDENTIAL: llm-deepseek: no API key for provider route "deepseek-official" …`.
The `turn_end` reason was `{ kind: "error", error: { code: "MISSING_CREDENTIAL" } }`. The refusal happens in the provider
adapter before any HTTP request.

## Findings

1. **`ctx.on("*")` never fires.** Cordis has no wildcard event. The session feed is `ctx.on("session/event", (session, event) => …)`,
   which is the same subscription `dsh-headless` uses to build `--json` output. The run saw these events, in order:
   `agent/inbox/spliced`, `turn/start`, `agent/inbox/spliced`, then `agent/pre-step` with keys
   `messages, turn, step, signal, agent`, then `step/start`, `system/message`, `user/message`, `request/header`,
   `request/context` with keys `provider, model, contextWindow, systemPromptUpdate`, then `assistant/attempt` with keys
   `turn, step, stream`, then `agent/request-error`, `step/end` and `turn/end`.

2. **Model id returned by the provider: not available. `responseModels` is `null` (decision 12).**
   - `request/context.model` and `assistant/message.message.source.model` are both the requested model
     (`request.model` in `dsh-agent-loop`).
   - The DeepSeek Messages adapter (`dsh-llm-deepseek`, `translate()`) reads only `usage` from `message_start`. It drops
     the provider's `message.model`. Its `replayState.response.model` is set from the requested `options.model`.
   - No event, hook or stream chunk carries the model id the provider returned. The worker writes `responseModels: null`
     and the E4 addendum records this limit (`docs/dsh-integration.md` §6 allows it).

3. **`step_end` usage field names.** These come from `dsh-headless` `projectJsonRun` and the adapter's `updateUsage`.
   The `--json` line is `{"type":"status","phase":"step_end","turn":…,"step":…,"usage":{…}}`, with these usage keys:
   - `inputTokens` comes from wire `input_tokens`. Under the Anthropic Messages convention it is the uncached input, and
     dsh's own `totalTokens` formula assumes so. Whether DeepSeek's `/anthropic` endpoint really excludes cache hits from
     `input_tokens` could not be observed without a key. **Check this on the first live run.** If it does not exclude
     them, `costOf` charges cache hits twice. That would overstate the cost, which fails closed.
   - `outputTokens` comes from wire `output_tokens`. It includes thinking/reasoning tokens.
   - `cacheReadTokens` comes from wire `cache_read_input_tokens`. It is optional.
   - `cacheWriteTokens` comes from wire `cache_creation_input_tokens`. It is optional.
   - `totalTokens` is computed as input + output + cacheRead + cacheWrite.
   - `reasoningTokens` is in the projection's type but is **never set** by the rc.2 DeepSeek adapter.

   `usage` is summed over the step's attempts. It is omitted when any attempt reported none, so the step's total is
   unknowable. The no-credential run's `step_end` had no `usage`.

   **Mapping to `LlmUsage` (written to run.json `usage`):**

   | LlmUsage field | Comes from |
   |---|---|
   | `inputTokens` | Σ `inputTokens` + Σ `cacheWriteTokens` (cache write priced as input; DeepSeek reports none today) |
   | `outputTokens` | Σ `outputTokens` (reasoning included) |
   | `cacheReadTokens` | Σ `cacheReadTokens` |
   | `reasoningTokens` | Σ `reasoningTokens` (0 on rc.2; informational, inside output) |

   This matches `costOf` (`packages/evolution/src/llm-budget.ts`). It charges input, output and cache-read separately, and
   counts reasoning inside output, so nothing is double-charged or missed. When any `step_end` lacks `usage`, the worker
   writes `usageComplete: false` to `worker.json`. A cost must then be treated as unknown.

4. **`concludeTurn` behaves the same as in `frontend/harness`.** In `dsh-tools`, `exec.concludeTurn()` adds the execution
   to `concludingExecutions`. `dsh-agent-loop` `executeToolCalls` then returns `{ concluded: true }`. The step returns
   `{ kind: "completed" }` and the turn ends with `turn_end` reason `completed`. No further model step is requested.
   `frontend/harness/plugin.mjs` relies on the same path for `submit_analysis`. The proposer uses it in
   `submit_proposals`, and the plugin guard also refuses any tool after a submission.

5. Other observations:
   - The `turn_end` error text, which includes provider and credential messages, is dropped by `safeEvent`. Only
     `reason: "error"` survives. stderr is reduced to fixed codes (`MISSING_CREDENTIAL`, `AUTH_FAILED`, …).
   - The profile tree has no `dsh-base`. As a result, `dsh-session-log-deepseek`, `dsh-plugin-package-inventory-deepseek`,
     the shell, fs, web and MCP plugins, and the plugin manager are never loaded, so no upload toggles are needed.
     The launcher test asserts that none of them is in the patch.

## Preset hash (`presetHash`)

`cli.mjs --preset-hash` prints the hash. It is `SHA-256(JSON.stringify([[name, text], …]))` over the files below, in
this fixed order (`PRESET_FILE_PATHS` in `lib/preset-hash.mjs`, shared with the engine, which computes the same hash in-process). Each one changes what the model sees or what is accepted.

1. `proposer/cordis.patch.yml`: the profile tree and the persona.
2. `proposer/plugin.mjs`: the guard and the budgets.
3. `proposer/tools.mjs`: the tool bodies, the tool descriptions and the stdin task text.
4. `lib/harness-run.mjs`: the env whitelist, the timeout and the event projection.
5. `references/lunhui/extracted.txt`: the passages that `read_passages` returns.
6. `contracts/proposal-draft.schema.json`: the submission contract.
7. `contracts/proposal.schema.json`: the contract that the draft contract references.

A change to any of these files changes the hash. Inputs built for the old hash are then refused (`PRESET_MISMATCH`),
and a recorded run can never be attributed to a different preset. `launcher.test.mjs` checks every file in this list.

The hash does not include the installed `node_modules`. Those are pinned by `package-lock.json` and by the version
check in `resolveHarnessRuntime`.
