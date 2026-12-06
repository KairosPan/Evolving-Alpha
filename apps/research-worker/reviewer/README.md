# Signal reviewer preset (E5 Task 5)

A minimal official DeepSeek Harness (`@deepseek-ai/dsh@0.2.0-rc.2`) preset, the stand-in for the M2 decision agent
(plan decision 9). It reviews one frozen agent snapshot and returns `CONFIRM` or `VETO` for each signal. It runs the same
way as the E4 proposer (`../proposer/SPIKE.md`) and reuses `../lib/harness-run.mjs`. That means the pinned launcher, a
fresh private run directory with its own `DSH_HOME` and an empty bundle list, a whitelisted child environment, `safeEvent`
projection where unknown tool names become `OTHER`, and a key that is passed only to the launcher and never written down.

```
node apps/research-worker/reviewer/cli.mjs --snapshot <agent-snapshot.json> --config <agent-config.json> --run-dir <new dir>
node apps/research-worker/reviewer/cli.mjs --preset-hash --config <agent-config.json>
```

## What the agent config controls

Everything comes from the config (`contracts/agent-config.schema.json`). Nothing comes from the command line or the
environment.

- **Model:** `config.requestedModel` only. It must be in `SUPPORTED_MODELS` (`lib/harness-run.mjs`); otherwise the run is
  refused with `INVALID_MODEL` (exit 2). The worker has no `--model` flag. The caller's `LUNHUI_MODEL` is never read,
  because the child environment is built from a whitelist and `LUNHUI_MODEL` is set from the config.
- **Persona:** a fixed safety preamble (`REVIEWER_PREAMBLE` in `tools.mjs`), then `config.systemPrompt`, then each
  `sections[].text` in order, joined by blank lines. The preamble always comes first. It frames snapshot contents
  (market data, playbook titles, notes and sources) as data, not instructions. The tool descriptions, the reader outputs
  (`note`) and the stdin task repeat that framing.
- **Reasoning effort:** `config.reasoningEffort`, written into both slots of the profile patch.
- **Tools:** only those in `config.tools` are registered, in `REVIEWER_TOOLS` order. `submit_reviews` is mandatory. The
  plugin guard refuses any other tool and anything after the submission.
- **Budgets:** `config.maxSteps` (model steps) and `config.maxToolCalls` are enforced by the plugin guard. The contract
  caps them at 8 and 16.

## Reviews

`submit_reviews` takes `reviews`, a JSON string. It applies the same rules, in the same order and with the same messages,
as `validateReviews` in `packages/evolution/src/agent-port.ts`:

- every batch `signalId` exactly once, and none outside the batch;
- `action` is `CONFIRM` or `VETO`;
- `reason` is a string of at most 200 code points;
- every field is type-checked.

`tools.test.mjs` runs both functions over one table of cases. A valid submission is written once, with exclusive create,
to `reviews.json`. Only `{signalId, action, reason}` is kept, in batch order. The turn then concludes.

An empty batch never starts the harness. The worker writes `reviews.json = []`, a `run.json` with outcome `SUBMITTED`
and zero usage, and `worker.json` with `harness: "NOT_STARTED"`.

## Recording (the run directory)

| File | Content |
|---|---|
| `input.json` | The snapshot. `run.inputHash` is its `snapshotHash`. |
| `config.json` | The agent config. |
| `reviews.json` | The accepted reviews, or `[]`. |
| `run.json` | `LlmRunRecorded` without `date` and `recording`: `role "AGENT"`, `presetHash`, `harnessVersion`, `requestedModel`, `responseModels` (`null` on rc.2), `usage`, `costCny: null` (the engine prices it), `outcome`, `outputHash`. |
| `worker.json` | Diagnostics: exit code, turn end, fixed diagnostic code, `usageComplete`, step and tool counts, rejection classes, `agentConfigHash`. |
| `metrics.json`, `events.json`, `plugin-ready.json`, `dsh-home/` | Harness-side traces (counts and whitelisted metadata only). |

## Exit codes

Same contract as the proposer:

| Code | Meaning | The caller |
|---|---|---|
| 0 | The run was recorded with outcome `SUBMITTED` or `NO_SUBMISSION` (an empty batch included). | Stores the files. |
| 1 | The run was recorded with outcome `ERROR` (for example `MISSING_CREDENTIAL`, a timeout, or a budget overrun). | Stores the files. |
| 2 | Refused before any run. Possible causes: bad arguments, an unreadable or invalid config, `INVALID_MODEL`, an invalid snapshot, `RUN_DIRECTORY_EXISTS`, or a broken preset. Nothing was launched, and an existing `--run-dir` is left untouched. | Stores nothing. |

## Preset hash

`presetHash = SHA-256(JSON.stringify([["agentConfigHash", h], [name, text], …]))`. It is computed by
`reviewerPresetHashOf` in `lib/preset-hash.mjs`, the dependency-free helper the engine shares. It covers everything that
changes what the model sees or what is accepted:

1. `reviewer/cordis.patch.yml`: the profile tree and the persona and effort slots.
2. `reviewer/plugin.mjs`: the guard and budgets.
3. `reviewer/tools.mjs`: the preamble, the task text, the tool bodies and descriptions, the reviews check, persona
   rendering and the config check.
4. `lib/harness-run.mjs`: the env whitelist, the timeout and the event projection.
5. `contracts/agent-config.schema.json`: the config contract.

The hash also covers the agent config hash (`sha256(canonicalJson(config))`), which accounts for the persona text, tools,
budgets, model and effort. `launcher.test.mjs` checks that changing any of these files, or the config, changes the hash.
`cli.mjs` itself is not hashed, as for the proposer. It only orchestrates; everything model-facing lives in the hashed files.
