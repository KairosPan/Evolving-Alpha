# Evolution runner runbook (weekly report, LLM proposer)

This file covers the E4 additions (weekly report, proposer, human proposals). The base commands (`init`, `daily`, `status`, `verify`, freezes, exit codes, crash recovery) are in `packages/README.md` (E3 runbook and E4 section); the sign-off material for `r1-e4` is `docs/ruler/r1-e4-signoff.md`, including the open items before signing and before the first live run. The E5 agent layer is covered in the sections "Agent phase", "Agent-scope gates" and "Operating the agent layer" below; its sign-off material is `docs/ruler/r1-e5-signoff.md` and its short summary is the E5 section of `packages/README.md`.

- On the last trading day of an ISO week `daily` writes the segment, then `reports/<isoWeek>.md` (hashed by the ledger's
  `WeeklyReportWritten`) and, best effort, `reports/<isoWeek>.sensitivity.md` (DEV-only diagnostic, not hashed, not in the ledger,
  ignored by `verify`; an error becomes a one-line note inside it).
- `daily` can exit 2 after the segment is already committed, if the recomputed report does not match the sha256 the ledger
  recorded. The ledger is correct and the day is done; do not rerun it (it reports "already processed"). Recover with
  `report --store <dir> --week <YYYY-Www>`: it checks or regenerates the report file against the ledger and prints it, followed by the
  sensitivity file (labelled "诊断，不入账") if present. Exit 2 from `report` or `verify` on a report means the file was changed.

## Codex subscription and migration

Run `npm ci` at the repository root and `npm --prefix apps/research-worker ci` for the worker. Use
`npm run codex:login` to sign in with ChatGPT and `npm run codex:status` to check the project login.
The pinned Codex CLI uses `~/.local/share/evolving-alpha/codex` and `gpt-6.3-astra` with `ultra` reasoning.
The worker inherits only `HOME`, `PATH` and `LANG`. The Codex process has its own home, and neither
the desktop session nor API keys provide a fallback.

The ledger's `costCny` measures incremental API spend for the project. It is zero for subscription runs.
The subscription still has a price and usage limits. Reports retain token counts when available.
The signed `llm.prices` table can stay empty for Codex. Historical price tables, model identities, pins
and recordings stay intact for offline verification. The original sign-off notes about API key setup and
per-token pricing apply only to the old runtime. The signed budget order and limits still apply.
A zero `llm.dailyBudgetCny` blocks new model calls by the proposer, challengers and reruns.
The incumbent retains its signed exception. Unrecorded attempts still block retries.

For an existing store, update the proposer pin with
`npm run evolution -- repin --store <dir> --by <name> --model gpt-6.3-astra`.
The new pin takes effect on the next trading day. Move an existing reviewer to the new model and
effort through an `agent_patch` proposal. Live workers refuse legacy configurations to protect the
identity of previous runs. Keep the original recordings for `verify`.

## LLM proposer and human proposals (E4)

- Plain `daily` starts no process. The proposer's preset hash is computed in-process from the worker's preset files
  (`apps/research-worker/lib/preset-hash.mjs`) and pinned on the ledger: the first `daily` writes a `PROPOSER_PIN` notice
  (a manual segment of the previous day, effective that day) with the preset hash and the model (`--model`, default
  `gpt-6.3-astra`). The ledger supplies each day's pin for `verify`.
- `daily --live-proposer` runs the worker at most once a day, before the day's segment is written, and only with
  a valid project login, an unchanged preset and room in the signed daily budget. Refusal notices include
  `PROPOSER_NO_CREDENTIAL`, `PROPOSER_PRESET_CHANGED`, `LLM_BUDGET` and `PROPOSER_WORKER_REFUSED`.
  Failed preflight or a worker crash leaves no usable recording. The day is still written.
- After a change to any preset file (or to change the model) run `repin --store <dir> --by <name> [--model <m>]`. It
  takes effect on the next trading day; earlier days keep their pin and their recordings still verify.
- Recordings: `<store>/evolution/<ns>/llm/<inputHash>/{input,drafts,run}.json`. `verify` re-reads them and never runs the
  worker; deleting one is a verify error (`LLM_RECORDING`).
- Run directories: `<store>/evolution/<ns>/llm-runs/<date>-…` (mode 0700) and its `.input.json` are kept after every run.
  They hold frozen inputs, accepted outputs and diagnostics. Keep these private. The files also mark each attempt
  so a second live attempt on the same day is refused (`LLM_BUDGET`). Live runs require a store outside any Git work tree.
- Human proposals: `propose --store <dir> --file <draft.json> --by <name>` checks the draft against the proposal-draft
  contract and refuses any hidden-role date; it does not check `basis.passages` (only LLM drafts are checked against the
  passages their run was given). The proposal is HUMAN / NO_REPLAY and is judged at G0 by the next day's `daily`.
- No step creates a scheduled task: run `daily` by hand after each day's capture.
- Before the first live run, sign the chain `r1` → `r1-e3` → `r1-e4`, keep the store outside the Git repository and check dependencies with `npm audit` and `npm --prefix apps/research-worker audit`.
- `verify` rebuilds every day offline from recordings and ledger pins without starting a worker or checking login.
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
  the project login unless the batch is empty), then each G2 agent challenger's forward
  review, only while the day's spend plus the run's ceiling fits `llm.dailyBudgetCny`. The proposer ranks after them: a
  `--live-proposer` run leaves room for the live agent work ahead of it. Archive replay reviews (`CHALLENGER_ARCHIVE`)
  are not part of `daily` (E5 Task 9). An empty batch never starts Codex, needs no login and costs 0.
- The model is the agent configuration's `requestedModel` only. `--model` and `LUNHUI_MODEL` never reach the reviewer
  and `--model` only applies to the proposer pin.
- Refusals and failures are `AgentUnavailable` rows in the agent segment, with a fixed detail code in the notice:
  `NO_CREDENTIAL`, `BUDGET`, `ERROR` with `UNSUPPORTED_CONFIG`, `WORKER_REFUSED` (crash, timeout, exit 2),
  `UNUSABLE_RECORDING` (missing files, wrong input, model or preset hash) or `ALREADY_TRIED` (an earlier attempt the same
  day left a trace without a recording). The day is written either way.
- Recordings: `<store>/evolution/<ns>/llm/agent/<configHash>/<snapshotHash>/{input,reviews,run}.json`; the reviewer's preset
  hash must equal `reviewerPresetHashOf(configHash)`, computed in-process. Snapshots:
  `<store>/evolution/<ns>/agent-snapshots/<snapshotHash>.json` (content-addressed; the ledger stores the path relative to
  the namespace). Run directories and their input files stay in `<ns>/llm-runs/<date>-agent-…`; `--live-agent` refuses a
  store inside a git work tree.
- A crash between the two segments: run `daily --date <same date>` again; it writes only the missing agent segment. Until
  then the next day, `propose`, `repin` and `freeze` refuse.
- `verify` replays agent segments from the recordings and never runs the reviewer, checks login or writes a file. The archived snapshot is checked read-only (missing or changed: `AGENT_SNAPSHOT`). A recorded run whose
  recording is now missing or unreadable is `AGENT_RECORDING` (exit 2); a missing or unexpected agent segment is `LOGIC`.
- With the agent layer on, the `AGENT_VS_RULE` monitor judges the agent against the rule arm (see "Operating the agent layer"
  below for the automatic switch-off and recovery).

## Agent-scope gates (E5 Task 9)

- **An agent G1 waits until you run `agent-g1`.** An `agent_patch` (or `ablate` of a prompt section) in the WITH_REPLAY
  lane gets `GateVerdict{G1, CONTINUE, AWAITING_RECORDINGS}` (stats `waiting`: archived snapshots still unreviewed; not a
  trial) every day until the challenger's archive reviews are on the ledger. `daily` never makes them. Run
  `npm run evolution -- agent-g1 --store <dir> --proposal <id>` to see planned / ledgered / stored / missing, then
  `... agent-g1 --store <dir> --proposal <id> --live` (with the project login) after a day's `daily`:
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
- **`--live-agent`.** `daily --live-agent` is the only way `daily` calls a model for the agent layer. It needs a project login for nonempty batches, a store outside any Git work tree and a signed `r1-e5`. Budget order is the signed one: incumbent, challenger forward, challenger archive, proposer; each later step runs only if `llm.dailyBudgetCny` still has room (the incumbent is never stopped by the budget). An empty review batch starts nothing and costs 0. Plain `daily`, `verify`, `npm test` and `npm --prefix apps/research-worker test` never call a model.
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
- **First reviewer config.** Once the user signs `r1-e5`, use the contents of `configs/agent/reviewer-v1.json` as `diff.config` in an `agent_patch` draft that meets `contracts/proposal-draft.schema.json`. Submit the complete draft with `npm run evolution -- propose --store <dir> --file <draft.json> --by <name>`. A real `npm run freeze-addendum-e5` refuses until `r1-e4.json` exists; it never writes a signature.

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
- **Addendum and ruler drift.** Every `SegmentStarted` binds `r1` (`rulerHash`), `r1-e3` (`addendumHash`), `r1-e4`
  (`addendum4Hash`) and `r1-e5` (`addendum5Hash`, null while unsigned). Without a `RulerRevised` covering the change (see
  "Ruler revision" below), `verify` against another signed `r1` stops at the first segment written under the old one with
  `RULER_DRIFT`, and against other signed addenda with `ADDENDUM_DRIFT` (both exit 2), before comparing any logic; `daily`
  refuses to write a day under the changed chain (exit 1, "ruler drift"). Days written while `r1-e5` was unsigned still
  verify after it is signed (they are recomputed with `r1-e5` absent); signing `r1-e5` the first time is not a revision.
- **AWAITING_RECORDINGS has no deadline.** An agent proposal in the WITH_REPLAY lane stays in G1 `CONTINUE
  AWAITING_RECORDINGS` until `agent-g1 --live` has recorded its archive reviews; nothing times it out. It never blocks a day,
  but it holds the agent scope (a second agent proposal is vetoed `IN_FLIGHT`). Run `agent-g1 --store <dir> --proposal <id>`
  weekly to see what is missing; if the reviews cannot be made (login, configuration or budget issues), the proposal waits. There is no
  withdraw command (see Known gaps).
- **State rules.** A `state_rule_patch` is range-checked (`stateRulesProblem`): `warmupDays` an integer in 1..250,
  `minWindowDays` and `confirmDays` integers in 1..warmupDays + 1, counts ≥ 0, return thresholds in [−1, 1], rates in [0, 1].
  Out of range is a G0 veto (`CONTRACT`, and `OPERATOR:` from the operator itself).
- **Config values that would hang.** Loading the calibrated `r1-stats.json`, freezing `r1` and loading the signed `r1` refuse a
  `checkInterval`, window, minimum / maximum day count or bootstrap `blockLength` / `resamples` of zero or below
  (`StatsConfigError`).

## Ruler revision (design §8.7)

The ruler version is the signed chain `r1` → `r1-e3` → `r1-e4` → `r1-e5`. It covers settlement and fill rules, costs and
slippage, the reference pool, `K`, the main metric, tolerances, the statistics procedure, the data split and every gate and
monitor threshold. A change needs the user's signature. It takes effect only through `revise-ruler`, which records it on the
ledger; history is then recomputed as a revision, and no old settlement is rewritten.

**Procedure.**

1. Run `daily` for the last day under the old chain. Replace the files in `rulers/` with the new `r1` and its addenda chain.
   Each file is re-bound to its new parent (`r1-e3.parentRulerHash`, and so on). The user signs every changed file; no
   command writes a signature. Until the change is revised, `daily` refuses it ("ruler drift", exit 1), and `verify` reports
   `RULER_DRIFT` or `ADDENDUM_DRIFT` (exit 2).
2. `npm run evolution -- revise-ruler --store <dir> --by <name> [--dev-ledger <path>] [--namespace main]`. It loads the new
   chain with the usual signed loaders, so anything unsigned or changed after signing is refused. Loading also refuses an
   `r1` whose screens lack the account-level fields of the 2026-11-28 tail-screen revision (or still carry the retired
   `absCvarMin` / `absMaxDrawdown`), and an `r1` whose screens disagree with the risk policy its `r1-e3` names:
   `accountTailMin` must be −0.9 × `dailyLossGate`, `accountMaxDrawdown` 0.9 × `drawdownGate`, `playbookWeightCap` at most
   `grossExposureCap`, and the calibrated `r1-stats.json` `shareCap` at most `playbookWeightCap ÷ grossExposureCap`
   (`StatsConfigError` / `RiskPolicyError`; a revision that lowers `playbookWeightCap` therefore needs a recalibrated
   `r1-stats.json` first). It also refuses when:
   - the new chain equals the chain in force and nothing is pending (signing `r1-e5` the first time is not a revision);
   - the chain in force is not archived;
   - the new `r1` changes the data split (see "Spec deviation" below);
   - a stored playbook definition no longer compiles under the new `r1` (`maxHoldDays`);
   - the allocation config in force has a `shareCap` above the new chain's `playbookWeightCap ÷ grossExposureCap`: lower it
     first through an `allocation_config_patch` under the ruler in force, then revise;
   - an in-flight `allocation_config` proposal could still bring such a config into force: one in G1 or G2 whose proposed
     `shareCap` is above the new bound (by promotion), or one in OBSERVATION whose rollback target has a `shareCap` above it
     (by rollback). Wait for it to finish, or withdraw it, then revise. Promotions and rollbacks themselves are never blocked.

   Each of these refusals writes nothing.

   Otherwise it archives the new chain and writes one
   `RulerRevised{date, from, to, signatureRef, effectiveFrom, by, devLedgerHead}` as a manual segment of the last runner
   day. `effectiveFrom` is the next trading day. The archive is `<ns>/rulers/<chainKey>.json`: the bodies plus the signature
   files' content. `signatureRef` names it.

   **The development ledger.** Allocation priors, the activation and revival scans, the proposer's view and the
   testability λ concatenate the pinned development (DEV) replay ledger with the forward records, so it must always be of
   the `r1` in force. `stepDay` refuses a DEV ledger whose outcomes are of another ruler (`CaliberError`), from the genesis
   on, with no exemption.
   - **At `init`.** A DEV ledger of another caliber (`npm run replay` writes one under `r0-draft`) is replayed under the
     `r1` in force before it is pinned. `init` reports this on stderr and prints the pinned `devLedgerHead`. One already
     of that `r1` is pinned as given.
   - **At `revise-ruler`.** When `r1` changes, the DEV ledger in force is replayed under the new `r1` with the same run
     parameters (range, profile, environment, sources, arms, state rules), and its head is pinned in `devLedgerHead`.
   - **How the replay reads the store.** It loads from the warm-up before the range up to the settlement horizon: up to
     `maxHoldDays + 1` trading days after the range's last signal day, stopping before the first day of a hidden role. Tail
     signals therefore settle as in the original replay, and DEV is visible data, so no hidden role is ever read.
   - **Where it is kept.** Every DEV ledger is stored as `<ns>/dev-ledgers/<head>.jsonl`. `daily`, `verify` and `report`
     read from there the ledger the segment pins, so `--dev-ledger` may be omitted. If it is given, it must end at the
     pinned head.
   - **verify.** It checks each day against the head in force on that day. An altered or broken copy is a mismatch
     (exit 2).

   **A pending revision can be superseded.** Run `revise-ruler` again with other signed files before `effectiveFrom`, and
   the last `RulerRevised` wins. Signing the chain in force again withdraws the pending change: the output shows
   `withdrawn: true`, and the next `daily` writes a `RULER_REVISION` notice with zero counts. Rerunning an identical
   revision prints `alreadyRevised` and writes nothing. A segment dated before a pending revision's `effectiveFrom` is
   refused rather than allowed to drop it.
3. Run `daily` for `effectiveFrom` as usual. Its segment runs under the new chain. If `r1` changed, step 1c (after
   `SegmentStarted` and any relabels) writes a `Notice{RULER_REVISION}` with counts, followed by the revision records:
   - an `OutcomeSettled` (new `rulerHash`) for every forward signal that was settled before, settled again over the full
     history;
   - a `PlaybookDayScored` for every (playbook, decision day) that was scored before;
   - an `ArmDayScored` for every reference-pool day that was scored before.

   An addendum-only revision writes the notice with zero counts and nothing else.

**One caliber per series.** A scoring record has the caliber of the `r1` it was computed under. For `OutcomeSettled` that is
its own `rulerHash`. For a day score it is the `rulerHash` of its segment's `SegmentStarted`. Scoring records written before
the last `RulerRevised` that changed `r1` belong to an earlier epoch and are never read, even when a later revision returns
to the same `r1`. `stepDay`, the agent phase and
the weekly report fold only the caliber of the ruler in force (`calibrated`). This covers arms, gates, monitors, allocation,
scans and the proposer's archive. `assertSingleCaliber` checks every day's view, so a series cannot mix calibers.

On the effective day the old arm rows leave the view. The arm scorers then rescore every past decision day from the revised
playbook day scores and the historical allocation tables (cash, literal, reference, incumbent, adaptive, static, rule, and
each in-flight challenger arm). The old records stay on the ledger and are readable under their own caliber. A revised
history equals a ledger that had the new `r1` from the start, for settlements and playbook day scores
(`ruler-revision.test.ts`).

**In-flight challengers.** A proposal in G2 or OBSERVATION continues on the revision. Its pair is refolded from the revised
day scores, or its challenger arm is rescored. It gets `EvidenceRecomputed{reason RULER_REVISION, days}` on the effective
day, after the arms and before the monitors and gates; `days` is the number of decision days its pair now counts. **G1 is
never rerun.** A G1 verdict already issued is ruler-stamped history and stays, so a revision never re-reads SEALED: no new
`HiddenReplayGranted` or `SealedAccessed`, and `verify` keeps reading G1 from the archive. A proposal still waiting for its
G1 is judged under the new chain when its G1 runs, which is its first sealed read.

**Monitors.** The revised series is the monitors' warm window; nothing is re-anchored. On the effective day, a trigger on a
decision day that had been scored before the revision is historical. It writes a
`Notice{WARN, MONITOR_HISTORICAL_TRIGGER}` with the monitor, the day and the statistic, and it takes no automatic action:
no version, no freeze and no allocation switch. Only triggers on decision days first scored on or after `effectiveFrom`
act.

**Versions.** `VersionRegistered.rulerHash` is the genesis stamp: the `r1` the version lineage was founded under, copied to
every child version. A revision changes no scope definition, so it registers no version. The ruler in force is the one
`SegmentStarted.rulerHash` binds.

**verify.** Each runner and agent segment is recomputed under the chain its `SegmentStarted` binds. That is the signed chain
in `rulers/`, or, for history that a `RulerRevised` revised from, the archived chain under `<ns>/rulers/`. The effective
day's revision records are recomputed by `stepDay` from the ledger and the store like any other event. A missing or altered
archive of a revised chain is `RULER_ARCHIVE` (exit 2). A segment that does not run the chain the ledger has in force (a
change without `RulerRevised`, or a `RulerRevised` not honoured) is `RULER_DRIFT`. A `RulerRevised` whose `from` is not the
chain in force is `CHAIN`. `r1-e5` is compared against the last non-null `r1-e5` the ledger bound since the last revision
took effect, so signed X, then unsigned, then another signed Y needs a `RulerRevised`. An effective revision sets the
`r1-e5` in force to its `to`, including none. After that, signing an `r1-e5` is a first signing: `revise-ruler` prints
`revisionNeeded: false`, and the next `daily` binds it. `init` and `daily` archive the chain they run (write-once, checked
on reuse). `report --week` regenerates a pre-revision week under its archived chain.

**A corrupt ruler archive.** If the archive of the chain in force (the one the signed files define) fails its hash check,
`daily` rebuilds it from the signed files, whose hashes are the key the file is filed under. It keeps the bad file as
`<file>.corrupt-<n>` and says so on stderr; nothing is deleted. The archive of a chain that is no longer signed cannot be
rebuilt. `verify` reports it as `RULER_ARCHIVE` and `revise-ruler` refuses; restore it from a backup.

**Spec deviation: data-split changes are refused.** §8.7 counts the data split rule as part of the ruler version, but a
split change would re-designate hidden data, and recomputing history under it would mean reading SEALED again.
`revise-ruler` refuses any `r1` whose split differs. A split change needs a new namespace started with `init`.

**Do not** edit or delete anything under `<ns>/rulers/` or `<ns>/dev-ledgers/`. Do not edit a `RulerRevised`. To undo a revision, revise again:
sign the old chain once more and run `revise-ruler`. A revision back to a chain archived earlier reuses that archive.

## M/E forward archive (design §16)

"M 层和 E 层的前向归档也从接入之日开始，即使暂时没有打法使用." The archive is source-agnostic. M has one adapter on
Tencent public quotes (`tencent-minute`). E has none: the user has not chosen a vendor yet.

**Getting started: scratch capture first, then daily capture.** The Tencent parser has never seen a live response. It was
written against a fixture authored from the documented format. Do not start the real archive blind:

1. On a trading day after 15:05, run a scratch capture of a few codes into a throwaway directory. Include a main-board, a
   ChiNext and a STAR Market code:
   `npm run capture-m -- --store <dir> --date D --codes sh600519,sz300750,sh688981 --dry-run --out <scratch-dir>`.
2. Inspect `<scratch-dir>/m1/bars/YYYY/D.csv`: about 240 bars per code, minute labels, prices against a chart.
3. Once D1 has day D, run `npm run verify-m -- --m-store <scratch-dir> --d-store <dir> --date D`. Each code's minute
   volumes summed should match its daily volume. A ratio near 100 or 0.01 (`UNIT_x100` / `UNIT_x0.01`) means a 股/手 unit
   error, so fix the adapter before going on.
4. Then start the real daily capture (`--universe` into `<dir>`), every trading day. The source serves only the latest
   bars and the archive never backfills, so from then on each missed trading day is lost for good.

Nothing schedules a capture: no cron, launchd job or scheduled task was created. Running it every trading day, by hand or
with a scheduler the user sets up, is the user's decision.

**Commands.**

```sh
# M: run on day D itself, after 15:05 Asia/Shanghai (refused before then, and refused on any other day)
npm run capture-m -- --store <dir> --date D --universe            # stock codes of the latest D1 day in <dir>
npm run capture-m -- --store <dir> --date D --codes sh600519,sz000001
#   [--dry-run --out <scratch-dir>]  write into a throwaway store instead (--universe still reads D1 from --store)
#   [--max-consecutive-failures 20] [--min-coverage 0.95] [--min-bars 235] [--source tencent-minute] [--delay-ms 300]

# M check against D1 (read-only): exit 0 all within tolerance, 1 mismatches, 2 missing data
npm run verify-m -- --m-store <dir> --d-store <dir> --date D [--tolerance 0.01]

# E: run after day D has ended. Today this exits 2: "no E source configured"
npm run capture-e -- --store <dir> --date D --source <name>
```

Exit codes: 0 written or no-op, 1 refused or failed, 2 usage error or no E source configured. A full-universe M capture
takes on the order of 5,000 requests, one at a time. Budget about half an hour.

**Layout.** One file per day per tier, next to `d1/` in the same store:

| Path | Content |
|---|---|
| `m1/bars/YYYY/YYYY-MM-DD.csv` | `code,minute,open,high,low,close,volume,amount`, sorted by code then minute. Prices and amount in 分, volume in 股. `minute` is the source's `HH:MM` label. `amount` is empty when the source gives none (Tencent gives none). |
| `m1/bars/YYYY/YYYY-MM-DD.json` | Manifest (`contracts/m1-day-manifest.schema.json`): sha256 of the CSV, rows, codes requested and captured, coverage and the floors enforced, the `missing` codes with `kind` (`NETWORK`, `PARSE_ERROR`, `NO_BARS`, `TRUNCATED`, `UNSUPPORTED`, `OTHER`) and reason, source and version, `fetched_at`, `availability_basis = SOURCE_LABEL_RECEIVED_AFTER_CLOSE`, `available_at_rule = label_plus_1min`. |
| `e/events/YYYY/YYYY-MM-DD.jsonl` | One canonical-JSON `e-event/1` record per line (`contracts/e-event.schema.json`): the text and/or a `ref` to the original, `source`, `kind`, `codes`, `availableAt` (the instant the vendor says it became public, with an explicit offset), `firstSeenAt` (when this archive first received it) and `themeSnapshotVersion`. The day is the Asia/Shanghai date of `availableAt`. |
| `e/events/YYYY/YYYY-MM-DD.json` | Manifest (`contracts/e-day-manifest.schema.json`), `availability_basis = VENDOR_AVAILABLE_AT_CAPTURED_NEXT_DAY`. |

**Rules.**

- **Write-once.** The data file is written to a temp file and linked into place, which never replaces an existing file.
  The manifest goes last; its presence commits the day. Re-running an identical capture is a no-op, and the old manifest
  and its `fetched_at` stay. A capture with different content is refused, and nothing changes. A commit interrupted
  between the two files is finished by the next identical capture. Any other inconsistency is refused for inspection by hand.
- **Partial days, within limits.** Every miss is recorded with its kind. `PARSE_ERROR` (the body failed the strict parse)
  is kept apart from `NETWORK` (no body), and a code with fewer than `--min-bars` bars is `TRUNCATED`; neither is archived.
  An unclassified failure is `OTHER`, never presumed to be the network. `NETWORK`, `TRUNCATED` and `OTHER` codes get a
  second pass. Codes the source cannot serve (`UNSUPPORTED`, e.g. `bj`) are never requested, and suspended codes
  (`NO_BARS`) had nothing to capture; neither counts toward coverage. The day is committed only if coverage reaches `--min-coverage` (default
  95 %). Otherwise nothing is written and the run can be repeated the same evening.
- **Circuit breaker.** In the first pass, after `--max-consecutive-failures` codes in a row fail (default 20; source down,
  blocked, or a non-trading day), the run aborts at once and writes nothing. It does not apply to the second pass, which
  holds only failures; there the coverage floor decides.
- **Clock.** The run is refused unless it is day D after 15:05. The clock is checked again right before committing, and
  if the run has crossed into the next day, nothing is written (the "latest bars" may already be the next session's).
- **One at a time.** A capture holds `<store>/.capture.lock`, created exclusively, and a second capture is refused. A
  free source has blacklisted parallel sessions before. Inside a capture, requests are strictly sequential, with
  `--delay-ms` between them. If a crash leaves the lock behind, delete it by hand after checking that no capture is running.
- **Network only in adapters** (`packages/data/src/sources/`). Each request has a 15 s timeout and 3 retries with
  2/5/10 s backoff, so a hung socket cannot hang the run. No credentials.
- **Validation on load.** `loadM1Day` and `loadEventsDay` check the schema, sha256, row count, sort order and units. They
  also check that nothing becomes available after the manifest's `fetched_at`.
- **As-of access.** `m1AsOf(store, instant)` and `eventsAsOf(store, instant)` follow the D-tier convention: a record is
  usable only from its availability instant, and asking for a later day or a not-yet-available minute throws
  `FutureDataAccessError`. An M bar labelled `HH:MM` is available from `HH:MM` + 1 minute. An E record is usable from
  `max(availableAt, firstSeenAt)`, so a record captured the next day is not usable before the next day, whatever the
  vendor's `availableAt` says. The same-minute volume baseline
  (同刻量能基线) is derived from earlier archived days only, and is never stored.

**Uncertified until signed.** The archive accumulates data, but no playbook may use it. `AVAILABLE_TIERS` stays `{"D"}`,
and M/E-tier playbooks stay at `research` until the user signs `docs/data-certification/m-e-certification.md`; M and E are
signed separately. That template lists what the first live capture must confirm. The Tencent parser was written against a
fixture authored from the documented format, not against a recorded live response.

## Known gaps

What the design asks for and this branch does not implement, stated precisely so it is not mistaken for done:

- **E source not chosen.** The E forward archive is built (see "M/E forward archive" above), but no E source is configured.
  The vendor is the user's choice. Until one is added to `packages/data/src/sources/registry.ts`, `capture-e` exits 2 with
  "no E source configured", and no E day is being archived.
- **Theme-member snapshots store not built.** E records carry `themeSnapshotVersion`, but there is no store of
  time-versioned theme-member snapshots for that version to point into. Design §16 asks for "题材成员的时点版本". Building it
  depends on the E source the user chooses.
- **The `extreme` slippage tier.** `ruler.slippageBps.extreme` (120 bps) exists and `npm run replay -- --profile extreme` can
  replay with it, but no gate, scan or report reads it (G1 uses base and conservative only). The design names "三档滑点重复检验"
  as a mitigation (§21) without saying which gate decides on the third tier, so it is left unwired rather than guessed.
- **No withdraw / deadline for a waiting agent G1** (above). A proposal stuck in `AWAITING_RECORDINGS` holds the agent scope
  until its reviews are recorded.
- **Attributor, workbench "进化" page, DIVERGENCE / PAPER_RISK_GATE monitors** remain as the spec defers them (optional or
  waiting for M3).
