# Evolution runner runbook (weekly report, LLM proposer)

This file covers the E4 additions (weekly report, proposer, human proposals). The base commands (`init`, `daily`, `status`, `verify`, freezes, exit codes, crash recovery) are in `packages/README.md` (E3 runbook and E4 section); the sign-off material for `r1-e4` is `docs/ruler/r1-e4-signoff.md`, including the open items before signing and before the first live run. The E5 agent layer is covered in the sections "Agent phase", "Agent-scope gates" and "Operating the agent layer" below; its sign-off material is `docs/ruler/r1-e5-signoff.md` and its short summary is the E5 section of `packages/README.md`.

- On the last trading day of an ISO week `daily` writes the segment, then `reports/<isoWeek>.md` (hashed by the ledger's
  `WeeklyReportWritten`) and, best effort, `reports/<isoWeek>.sensitivity.md` (DEV-only diagnostic, not hashed, not in the ledger,
  ignored by `verify`; an error becomes a one-line note inside it).
- `daily` can exit 2 after the segment is already committed, if the recomputed report does not match the sha256 the ledger
  recorded. The ledger is correct and the day is done; do not rerun it (it reports "already processed"). Recover with
  `report --store <dir> --week <YYYY-Www>`: it checks or regenerates the report file against the ledger and prints it, followed by the
  sensitivity file (labelled "诊断，不入账") if present. Exit 2 from `report` or `verify` on a report means the file was changed.

## LLM proposer and human proposals (E4)

- Plain `daily` starts no process. The proposer's preset hash is computed in-process from the worker's 7 preset files
  (`apps/research-worker/lib/preset-hash.mjs`) and pinned on the ledger: the first `daily` writes a `PROPOSER_PIN` notice
  (a manual segment of the previous day, effective that day) with the preset hash and the model (`--model`, default
  `deepseek-flash`). There is no pin file; `verify` reads the pin in force on each day from the ledger.
- `daily --live-proposer` runs the worker at most once a day, before the day's segment is written, and only with
  `DEEPSEEK_API_KEY` set, the preset files unchanged since the pin, a signed price for the model and room in the daily
  budget. Each refusal is a notice in the day's segment: `PROPOSER_NO_CREDENTIAL`, `PROPOSER_PRESET_CHANGED`,
  `LLM_NO_PRICE`, `LLM_BUDGET`, `PROPOSER_WORKER_REFUSED` (the worker refused, crashed, timed out or left no usable
  recording; nothing is stored and the day is still written).
- After a change to any preset file (or to change the model) run `repin --store <dir> --by <name> [--model <m>]`. It
  takes effect on the next trading day; earlier days keep their pin and their recordings still verify.
- Recordings: `<store>/evolution/<ns>/llm/<inputHash>/{input,drafts,run}.json`. `verify` re-reads them and never runs the
  worker; deleting one is a verify error (`LLM_RECORDING`).
- Run directories: `<store>/evolution/<ns>/llm-runs/<date>-…` (mode 0700) and its `.input.json` are kept after every run.
  They hold the worker's private `dsh-home`, whose session logs contain model prose; they are never copied into the
  recordings and never cleaned automatically. They also mark the day as tried: a second live attempt the same day is
  refused (`LLM_BUDGET`, spend unknown). `--live-proposer` refuses a store inside a git work tree, so this prose cannot be
  committed by accident; keep the store outside any repository for live runs.
- Human proposals: `propose --store <dir> --file <draft.json> --by <name>` checks the draft against the proposal-draft
  contract and refuses any hidden-role date; it does not check `basis.passages` (only LLM drafts are checked against the
  passages their run was given). The proposal is HUMAN / NO_REPLAY and is judged at G0 by the next day's `daily`.
- No step creates a scheduled task: run `daily` by hand after each day's capture.
- Before the first live run, the addendum chain `r1` -> `r1-e3` -> `r1-e4` must be signed, `llm.prices` in `r1-e4` filled by the user from the official price page, the store moved outside the git repository, and `npm --prefix apps/research-worker audit` run with network (see the sign-off file's open items).
- Cost: only the proposer spends the daily budget (`llm.dailyBudgetCny`, suggested CNY 10 per day); a run is skipped when it would not fit, and `costOf` is null (run refused) while the price is empty.
- Offline recompute: `verify` rebuilds every day from the recordings and the ledger's pins, never runs the worker, and passes without `DEEPSEEK_API_KEY`.
- Weekly report location: `<store>/evolution/<ns>/reports/<isoWeek>.md` (`<isoWeek>.sensitivity.md` beside it).

## Agent phase (E5 Task 7)

- Two segments a day when the day needs an agent phase (the agent layer is on, or an agent-scope proposal is in G1/G2):
  `<date>.jsonl` (the main segment, which then has no `ExecutionRef`) and `<date>.agent.jsonl` (snapshot archive, recorded
  reviews, the final budget instruction and its `ExecutionRef`). On every other day nothing changes.
- **r1-e5:** a day that needs an agent phase needs a signed `r1-e5` (`rulers/r1-e5.json` and `r1-e5.signature.json`); `daily`
  refuses it before writing anything otherwise. Days without an agent phase run without `r1-e5`. A present but unsigned
  `r1-e5.json` counts as unsigned; a signature that does not cover the file or its parent `r1-e4` stops every command.
  The agent layer is switched on only through an `agent_patch` passing the gates (E5 Task 9); E5 Task 12 produces the
  `r1-e5` sign-off.
- Plain `daily` starts no reviewer: an incumbent without a recording is `AgentUnavailable{NO_RECORDING}` with a WARN
  `AGENT_UNAVAILABLE` notice, and the day's instruction vetoes every entry (`unavailablePolicy` `VETO_ALL`); such a day is
  incomplete in the agent-versus-rule comparison.
- `daily --live-agent` runs the reviewer (`apps/research-worker/reviewer/cli.mjs`) after the main segment and before the
  agent segment, in the budget order of `r1-e5`: the incumbent first (the budget never stops it; it needs
  `DEEPSEEK_API_KEY` and a signed price for its model unless the batch is empty), then each G2 agent challenger's forward
  review, only while the day's spend plus the run's ceiling fits `llm.dailyBudgetCny`. The proposer ranks after them: a
  `--live-proposer` run leaves room for the live agent work ahead of it. Archive replay reviews (`CHALLENGER_ARCHIVE`)
  are not part of `daily` (E5 Task 9). An empty batch never starts the harness, needs no key and costs 0.
- The model is the agent configuration's `requestedModel` only. `--model` and `LUNHUI_MODEL` never reach the reviewer
  (its environment is PATH, LANG and the key); `--model` sets the proposer's pin, nothing else.
- Refusals and failures are `AgentUnavailable` rows in the agent segment, with a fixed detail code in the notice:
  `NO_CREDENTIAL`, `BUDGET` (`LLM_NO_PRICE` without a price), `ERROR` with `WORKER_REFUSED` (crash, timeout, exit 2),
  `UNUSABLE_RECORDING` (missing files, wrong input, model or preset hash) or `ALREADY_TRIED` (an earlier attempt the same
  day left a trace without a recording). The day is written either way.
- Recordings: `<store>/evolution/<ns>/llm/agent/<configHash>/<snapshotHash>/{input,reviews,run}.json`; the reviewer's preset
  hash must equal `reviewerPresetHashOf(configHash)`, computed in-process. Snapshots:
  `<store>/evolution/<ns>/agent-snapshots/<snapshotHash>.json` (content-addressed; the ledger stores the path relative to
  the namespace). Run directories and their input files stay in `<ns>/llm-runs/<date>-agent-…`; `--live-agent` refuses a
  store inside a git work tree.
- A crash between the two segments: run `daily --date <same date>` again; it writes only the missing agent segment. Until
  then the next day, `propose`, `repin` and `freeze` refuse.
- `verify` replays agent segments from the recordings and never runs the reviewer, needs a key or writes a file; the archived snapshot is checked read-only (missing or changed: `AGENT_SNAPSHOT`). A recorded run whose
  recording is now missing or unreadable is `AGENT_RECORDING` (exit 2); a missing or unexpected agent segment is `LOGIC`.
- With the agent layer on, the `AGENT_VS_RULE` monitor judges the agent against the rule arm (see "Operating the agent layer"
  below for the automatic switch-off and recovery).

## Agent-scope gates (E5 Task 9)

- **An agent G1 waits until you run `agent-g1`.** An `agent_patch` (or `ablate` of a prompt section) in the WITH_REPLAY
  lane gets `GateVerdict{G1, CONTINUE, AWAITING_RECORDINGS}` (stats `waiting`: archived snapshots still unreviewed; not a
  trial) every day until the challenger's archive reviews are on the ledger. `daily` never makes them. Run
  `npm run evolution -- agent-g1 --store <dir> --proposal <id>` to see planned / ledgered / stored / missing, then
  `... agent-g1 --store <dir> --proposal <id> --live` (with `DEEPSEEK_API_KEY` and a signed price) after a day's `daily`:
  it reviews missing snapshots while the last runner day's spend plus each run's ceiling fits `llm.dailyBudgetCny`
  (any `llm-runs` trace without a stored recording stops it), refuses a store inside a git work tree, and writes the runs
  as a manual segment of that day (`AGENT_ARCHIVE_REVIEWS`; a failed run is `AGENT_ARCHIVE_UNAVAILABLE`, that day is
  unavailable in G1 and never retried). It may take several days; the next `daily` judges G1 once nothing is missing.
- NO_REPLAY agent proposals (human ones, or too little clean archive) go straight to G2: their forward reviews run in the
  agent phase. After a promotion the replaced configuration keeps reviewing (CHALLENGER, under the proposal id) through the
  observation period; if `AGENT_VS_RULE` switches the agent off, the observation ends at once (`ROLLBACK MONITOR_ROLLBACK`).
- `LUNHUI_REVIEWER_CLI` exists only so tests can point the runner at a stub reviewer script; never set it in real runs
  (likewise `LUNHUI_PROPOSER_CLI`, `LUNHUI_PRESET_ROOT`, `LUNHUI_RULERS_DIR` and `LUNHUI_PLAYBOOK_DIR`).
- No step creates a scheduled task.

## Operating the agent layer (E5 Task 12)

Read `docs/ruler/r1-e5-signoff.md` first: it lists what is still open before signing and before the first live agent run. The reviewer is a stand-in for the M2 decision agent (plan decision 9); nothing here is evidence about M2.

- **Two-stage daily run.** Stage one is the main segment `<date>.jsonl` (rule arm, gates, allocation). Stage two is the agent segment `<date>.agent.jsonl` (snapshot archive, recorded reviews, the final budget instruction and its `ExecutionRef`). Stage two exists only on days that need an agent phase. Live reviewer calls happen between the two, never inside either segment's recompute. A crash between them is resumed by running `daily` again for the same date.
- **`--live-agent`.** `daily --live-agent` is the only way `daily` calls a model for the agent layer. It needs `DEEPSEEK_API_KEY`, a signed price for the model in `r1-e4` (`LLM_NO_PRICE` otherwise), a store outside any git work tree, and a signed `r1-e5`. Budget order is the signed one: incumbent, challenger forward, challenger archive, proposer; each later step runs only if `llm.dailyBudgetCny` still has room (the incumbent is never stopped by the budget). An empty review batch starts nothing and costs 0. Plain `daily`, `verify`, `npm test` and `npm --prefix apps/research-worker test` never call a model.
- **`agent-g1`.** `evolution agent-g1 --store S --proposal <id>` reports the archive reviews an agent proposal's G1 still waits for (`AWAITING_RECORDINGS` until none is missing). Add `--live` to record them within the daily budget; it may take several days. `daily` never makes archive reviews.
- **`agent-rerun`.** `evolution agent-rerun --store S --config <hash> --from D --to D [--live]` calls a configuration again on its archived snapshots and reports how many reviews changed (the drift report in the weekly report). It is a new experiment: it appends nothing to the ledger, so no gate, score or `verify` result can depend on it, and its recordings go to `<ns>/llm/agent-rerun/<date>/`. Failed runs are lines in `<date>/failures.jsonl`.
- **`LUNHUI_REVIEWER_CLI` is test-only.** It lets tests point the runner at a stub reviewer script. Never set it in a real run (likewise `LUNHUI_PROPOSER_CLI`, `LUNHUI_PRESET_ROOT`, `LUNHUI_RULERS_DIR`, `LUNHUI_PLAYBOOK_DIR`). The model is the agent config's `requestedModel` only; `--model` and `LUNHUI_MODEL` never reach the reviewer.
- **Where things live** (all under `<store>/evolution/<ns>/`):
  - Snapshots: `agent-snapshots/<snapshotHash>.json` (content-addressed; the ledger stores the path relative to `<ns>`). Never edit or delete one; `verify` reports `AGENT_SNAPSHOT`.
  - Recordings: `llm/agent/<configHash>/<snapshotHash>/{input,reviews,run}.json`. `verify` replays from these; deleting one is `AGENT_RECORDING` (exit 2).
  - Run directories with model prose: `llm-runs/<date>-agent-...` (kept, never cleaned automatically, which is why a store inside a git work tree is refused).
  - Reruns: `llm/agent-rerun/<date>/...`.
- **Contamination rule.** Only snapshots dated after the model's training cutoff count as evidence for an LLM-involved evaluation. The agent config carries `modelCutoff` (`null` when unknown); with `null`, only snapshots archived after the system went live count. Switching to a model with a later cutoff makes the earlier archive unclean for it. This is structural (G1 and G2 inputs are filtered by it), not a guideline. The first reviewer config has `modelCutoff null`.
- **Automatic switch-off.** When the agent arm is significantly worse than the rule arm over the monitor window, `AGENT_VS_RULE` registers a version with the agent scope set to null from the next trading day, writes `Notice{WARN, AGENT_LAYER_OFF}`, and (if the agent came from a proposal still in observation) ends that observation with a `MONITOR` rollback. The instruction then falls back to the rule arm. The window restarts at each agent config change, so a new agent is not judged on its predecessor's days.
- **Recovery.** There is no un-switch-off command and none should be made by editing the ledger. The only way back on is a new `agent_patch` proposal through the gates (G0, G1 or G2, observation); the previously switched-off config can be re-proposed but gets no shortcut. After a model-only change the config hash is new, so it also needs the gates.
- **No scheduled tasks.** Nothing here creates a cron job, scheduled agent or background loop. Running `daily` (with or without `--live-agent`) is the operator's decision, by hand, after each day's capture.
- **First reviewer config.** `configs/agent/reviewer-v1.json` is a draft; it is submitted with `evolution propose ... --file configs/agent/reviewer-v1.json --by <name>` only after the user has signed `r1-e5` and is present. A real `npm run freeze-addendum-e5` refuses until `r1-e4.json` exists; it never writes a signature.

## Failures that end one proposal, not the day (final review fixes)

- **Evidence errors.** When one proposal's evidence cannot be assembled (a diff that no longer applies, a bad definition that
  throws while it is replayed or scored), that proposal ends with a whitelisted reason and the day goes on: G1
  `VETO EVIDENCE_ERROR`, G2 `REJECT EVIDENCE_ERROR`, observation `ROLLBACK EVIDENCE_ERROR` (the rollback is applied as for any
  observation rollback), each followed by `Notice{WARN, EVIDENCE_FAILURE}` (text: proposal id, gate, reason and the error's
  class name, never its message). A G1 veto of this kind carries the trial index when hidden data may have been read (a grant
  was written or the port archived the failure). Ledger, archive, grant and missing-port errors still stop `daily`.
- **Interrupted G1 replay.** A G1 replay writes its replay ledgers into `<ns>/g1/<proposalId>.staging/` and renames the
  directory to `<ns>/g1/<proposalId>/` together with `evidence.json` in one step. If `daily` finds leftovers without
  `evidence.json` (a crash mid-replay, or a pre-fix `g1/<proposalId>/` without it), it never replays again — that would be a
  second, unrecorded read of SEALED — but archives `failure.json` (`REPLAY_INTERRUPTED`) and the next `daily` vetoes the
  proposal G1 `VETO REPLAY_INTERRUPTED`. A replay that throws is archived as `EVIDENCE_ERROR` the same way. Never delete or
  edit anything under `<ns>/g1/`: `verify` reads the archive (or the failure marker) back, and a changed or unreadable one is
  `G1_ARCHIVE` (exit 2), not a crash.
- **Corrupt proposer recording.** A recording under `llm/<inputHash>/` that cannot be read or does not check is never run over:
  the day writes `PROPOSER_NO_RECORDING` and `Notice{WARN, PROPOSER_RECORDING_CORRUPT}` and goes on. A recording that a day
  did record (`LlmRunRecorded`) and that is later missing or corrupt is `verify`'s `LLM_RECORDING`.
- **Agent proposals without r1-e5.** While `r1-e5` is unsigned, G0 vetoes every agent-scope proposal
  `AGENT_ADDENDUM_UNSIGNED` (so no day ever needs the agent phase it could not run), and `propose` refuses an agent-scope
  draft up front.
- **Addendum drift.** Every `SegmentStarted` binds `r1-e3` (`addendumHash`), `r1-e4` (`addendum4Hash`) and `r1-e5`
  (`addendum5Hash`, null while unsigned). `verify` against other signed addenda stops at the first segment written under the
  old ones with `ADDENDUM_DRIFT` (exit 2), before comparing any logic. Days written while `r1-e5` was unsigned still verify
  after it is signed (they are recomputed with `r1-e5` absent).
- **AWAITING_RECORDINGS has no deadline.** An agent proposal in the WITH_REPLAY lane stays in G1 `CONTINUE
  AWAITING_RECORDINGS` until `agent-g1 --live` has recorded its archive reviews; nothing times it out. It never blocks a day,
  but it holds the agent scope (a second agent proposal is vetoed `IN_FLIGHT`). Run `agent-g1 --store <dir> --proposal <id>`
  weekly to see what is missing; if the reviews cannot be made (no price, no key, budget), the proposal waits. There is no
  withdraw command (see Known gaps).
- **State rules.** A `state_rule_patch` is range-checked (`stateRulesProblem`): `warmupDays` an integer in 1..250,
  `minWindowDays` and `confirmDays` integers in 1..warmupDays + 1, counts ≥ 0, return thresholds in [−1, 1], rates in [0, 1].
  Out of range is a G0 veto (`CONTRACT`, and `OPERATOR:` from the operator itself).
- **Config values that would hang.** Loading the calibrated `r1-stats.json`, freezing `r1` and loading the signed `r1` refuse a
  `checkInterval`, window, minimum / maximum day count or bootstrap `blockLength` / `resamples` of zero or below
  (`StatsConfigError`).

## Known gaps

What the design asks for and this branch does not implement, stated precisely so it is not mistaken for done:

- **§8.7 revision recompute.** A change to `r1` or `r1-e3`/`r1-e4`/`r1-e5` after days were written has no path that recomputes
  history as revisions under the new ruler. `verify` reports `ADDENDUM_DRIFT` (a changed `r1` shows as `LOGIC`); the only
  supported way to change a signed ruler or addendum is a new namespace started with `init`.
- **§16 M and E forward archiving.** "M 层和 E 层的前向归档也从接入之日开始" is not built: there is no minute-bar (M) or
  event/announcement (E) capture, store layout or certification, and no data source has been chosen for either. Only D-tier
  ingest exists (`tools/ingest`). Every M/E-tier playbook stays at `research`.
- **The `extreme` slippage tier.** `ruler.slippageBps.extreme` (120 bps) exists and `npm run replay -- --profile extreme` can
  replay with it, but no gate, scan or report reads it (G1 uses base and conservative only). The design names "三档滑点重复检验"
  as a mitigation (§21) without saying which gate decides on the third tier, so it is left unwired rather than guessed.
- **No withdraw / deadline for a waiting agent G1** (above). A proposal stuck in `AWAITING_RECORDINGS` holds the agent scope
  until its reviews are recorded.
- **Attributor, workbench "进化" page, DIVERGENCE / PAPER_RISK_GATE monitors** remain as the spec defers them (optional or
  waiting for M3).
