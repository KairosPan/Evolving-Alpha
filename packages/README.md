# packages

Engine packages (data, features, playbooks, evaluation, ledger, replay). Run `npm test` and `npm run typecheck` from the repository root.

## Environment

- `LUNHUI_PLAYBOOK_DIR`: directory holding playbook batch files (`<id>.json`) and freeze locks (`<id>.lock.json`) for the `replay --batch`, `shadow` and `freeze-playbooks` commands. Defaults to `packages/playbooks/data`. It exists only so tests can use a scratch directory; leave it unset in real runs.

## M3 integration contract (execution port)

`packages/evolution/src/execution-port.ts` defines `ExecutionPort`; only the shadow implementation exists today. The header comment of that file is canonical.

- M3 implements `PaperExecutionPort` and receives a `BudgetInstruction` (frozen applied shares plus top-K entries with `slotShare = share / K`).
- Lot size, per-stock, theme and gross exposure limits, daily-loss and drawdown gates are decided entirely by M3's risk kernel; the allocation layer only gives shares.
- The drawdown high-water mark is keyed by `highWaterMarkKey` (`accountId`, `rulerHash`, `riskPolicyVersion`). The key has no strategy version and the interface has no reset method, so promotions and rollbacks cannot reset it. A reset is a manual L0 action inside M3.
- M3's orders and fills are written to the execution ledger; the evolution ledger records only `ExecutionRef`.
- Connecting M3 is an L0 change: the `stats.divergence` threshold is set in the same change and signed by the user.

## E3: shadow runner runbook

The evolution layer (`packages/evolution`) runs the playbook lifecycle (shadow, activation, allocation, rollback) over the real store, daily, in `env = "shadow"`. It writes no `paper` events. Real runs refuse an unsigned ruler (`r1`) or an unsigned addendum (`r1-e3`); sign-off material is produced by `npm run freeze-ruler` and `npm run freeze-addendum` (see `docs/ruler/r1-e3-signoff.md`). Signature files are created by the user only.

### Directory layout

`<store>/evolution/<namespace>/` (default namespace `main`):

- `segments/<date>.jsonl`: the evolution ledger, one segment per trading day (hash chain across segments, `seq` continuous). Manual freezes are extra segments of the same day. A committed segment is never rewritten.
- `g1/<proposalId>/`: the archived G1 replay ledgers and `evidence.json`. Sealed data is read once per proposal; later runs and `verify` read this archive.

### Commands

All take `--store <dir>` and `--namespace` (default `main`).

- `npm run evolution -- init --store S --batch B --date D [--dev-ledger P]`: genesis segment. `D` must be the store's last day. Exit 4 if already initialised.
- `npm run evolution -- daily --store S --date D [--dev-ledger P]`: one trading day (steps the state, writes the day's segment, prints a summary JSON). Days must be run in order (exit 5 otherwise); re-running a processed day writes nothing. Run after that day's capture.
- `npm run evolution -- status --store S`: current version, in-flight proposals, observation, freezes, the frozen allocation table, monitors. The first terminal verdict (G1 `VETO`, or G2 `PROMOTE` / `REJECT` / `INSUFFICIENT`) appears here; "insufficient evidence" is a valid conclusion.
- `npm run evolution -- verify --store S [--dev-ledger P]`: recomputes every day from genesis and compares byte for byte. Exit 0 prints `ok`.

- `npm run evolution -- report --store S --week <YYYY-Www>`: checks or regenerates the weekly report file against the ledger and prints it (exit 2 if the file was changed). `daily` writes it on the last trading day of the ISO week.
- `npm run evolution -- propose --store S --file <draft.json> --by <name>`: a human proposal (HUMAN / NO_REPLAY), judged at G0 by the next day's `daily`.
- `npm run evolution -- repin --store S --by <name> [--model <m>]`: pins a new proposer preset hash / model on the ledger from the next trading day (needed after any change to a worker preset file).
- `npm run evolution -- daily ... --live-proposer`: the only way a model is ever called; see "E4" below.

Daily routine: capture, then `evolution daily`, then `evolution status`. Scheduling is the operator's decision; nothing here creates a scheduled task.

### Freeze and unfreeze

`evolution freeze|unfreeze --store S --kind <SLOW_LOOP|ALLOCATION|PROMOTIONS|GATES> --by <name> --date D` appends a manual segment to the day of the last segment (D must be that day). A freeze stops that part of the evolution; only a person releases it. `GATES` pauses G0/G1/G2/observation verdicts (they are written as `PAUSED`). The incomplete-rate monitor also sets and releases a `GATES` freeze itself, but it auto-releases only a freeze it set (cause `INCOMPLETE_RATE`); a manual `GATES` freeze is never auto-released and needs `unfreeze --kind GATES`.

### Verify exit codes

- 0: `ok`.
- 2: logic mismatch (a recomputed segment differs from the written one).
- 6: data drift. The store's data as of that day changed since the segment was written. This is reported separately from a logic mismatch: it means the inputs moved (a re-fetch or correction), not that the code or ledger is wrong. Investigate the store, do not edit segments.
- 3: playbook lock missing or not matching; 5: days out of order or no ledger; 4: already initialised.

### The development ledger is pinned

`init` records the head of the development ledger (`--dev-ledger`). `daily` and `verify` refuse a different one (they print the pinned and given heads). Always pass the same file as at genesis.

### Crash recovery: G1 archive

A crash between the G1 replays and the write of `g1/<proposalId>/evidence.json` leaves a `g1/<proposalId>/` directory without evidence. Every later day then refuses to run (exit 5, fail-closed): the runner will not replay sealed data twice. **Never delete `g1/` directories.** Recovery: freeze the gates by hand so the stuck proposal's G1 is written `PAUSED` instead of reading sealed data again:

```
npm run evolution -- freeze --store S --kind GATES --by <name> --date <last segment day>
```

then run the days again in order. Lift it with `unfreeze --kind GATES` only after the cause is understood.

### Shadow is not paper-trading P&L

Shadow results are the playbooks' signals settled on daily bars under the ruler's fill model (T+1, one-price limit boards unfillable, cost table). They are evidence for activation and allocation, not an account's profit and loss: no orders, no lot rounding, no position or exposure limits, no risk gates. Do not read shadow returns as what an account would have earned.

### M3 integration contract

`packages/evolution/src/execution-port.ts` defines `ExecutionPort`; only the shadow implementation exists today. The header comment of that file is canonical. The contract is stated in the section above ("M3 integration contract (execution port)"); the monitors that depend on M3 (`PAPER_RISK_GATE`, `DIVERGENCE`) stay unarmed until M3 is connected and `stats.divergence` is set in an L0 change signed by the user.

## E4: the full slow loop (LLM proposer, weekly report)

The full runbook for the proposer, recordings, offline recompute, human proposals and the weekly report is `docs/evolution-runbook.md`; read it before any live run. In short:

- Plain `daily`, `verify`, `npm test` and `npm --prefix apps/research-worker test` need no login and call no model. A real proposer call requires `--live-proposer`, an isolated ChatGPT login, a store outside any Git work tree and room in the signed daily budget.
- Use `npm run codex:login` and `npm run codex:status` from the repository root. The worker uses `gpt-6.3-astra` with `ultra` reasoning. Follow the [migration steps](../docs/evolution-runbook.md#codex-subscription-and-migration) for old proposer pins and reviewer configurations.
- Real runs refuse an unsigned `r1-e4` (addendum chain: `r1` -> `r1-e3` -> `r1-e4`). Sign-off material is produced by `npm run freeze-addendum-e4` (see `docs/ruler/r1-e4-signoff.md`, which also lists the open items before signing and before the first live run). It refuses until `r1-e3.json` exists, never overwrites a signed addendum without `--force`, and never writes a signature file. Only the user signs. Codex subscription usage has zero incremental project API spend and still consumes subscription quota. An empty `llm.prices` table is valid for Codex.
- Recordings under `<store>/evolution/<ns>/llm/<inputHash>/` make `verify` independent of the project login and the worker.
- **No scheduled task is created by any of this.** Running `daily` (with or without `--live-proposer`) is the operator's decision, by hand, after each day's capture.

## E5: the agent layer (reviewer)

The full operating notes are in the sections "Agent phase", "Agent-scope gates" and "Operating the agent layer" of `docs/evolution-runbook.md`; sign-off material is `docs/ruler/r1-e5-signoff.md` (generated by `npm run freeze-addendum-e5`, which refuses until `r1-e4.json` exists, never overwrites a signed addendum without `--force` and never writes a signature file). Drill sweep tables: `docs/calibration/drill-sweeps.md`.

- The agent layer starts off. The first configuration is `configs/agent/reviewer-v1.json` (draft), switched on only through an `agent_patch` that passes the gates, and only after the user signs `r1-e5`. The reviewer is a stand-in for the M2 decision agent.
- A day that needs an agent phase writes two segments: `<date>.jsonl` and `<date>.agent.jsonl`. Plain `daily`, `verify`, `npm test` and `npm --prefix apps/research-worker test` call no model and need no login. A live call needs `daily --live-agent` (or `agent-g1 --live`, `agent-rerun --live`), an isolated subscription login for nonempty batches, a signed `r1-e5` and a store outside any git work tree.
- Snapshots: `<store>/evolution/<ns>/agent-snapshots/`; recordings: `<store>/evolution/<ns>/llm/agent/`; reruns: `llm/agent-rerun/`.
- Only post-cutoff (or, with an unknown cutoff, post-launch) snapshots count as evidence for an LLM evaluation.
- The agent layer is switched off automatically when it is significantly worse than the rule arm (`AGENT_VS_RULE`, `AGENT_LAYER_OFF`); it comes back only through a new `agent_patch` passing the gates.
- `LUNHUI_REVIEWER_CLI` is a test-only stub hook; never set it in a real run.
- **No scheduled task is created by any of this.** Running `daily` is the operator's decision, by hand, after each day's capture.
