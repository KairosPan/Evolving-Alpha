# Evolution runner runbook (weekly report, LLM proposer)

This file covers the E4 additions (weekly report, proposer, human proposals). The base commands (`init`, `daily`, `status`, `verify`, freezes, exit codes, crash recovery) are in `packages/README.md` (E3 runbook and E4 section); the sign-off material for `r1-e4` is `docs/ruler/r1-e4-signoff.md`, including the open items before signing and before the first live run.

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
