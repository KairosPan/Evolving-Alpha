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
