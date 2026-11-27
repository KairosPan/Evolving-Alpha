# packages

Engine packages (data, features, playbooks, evaluation, ledger, replay). Run `npm test` and `npm run typecheck` from the repository root.

## Environment

- `LUNHUI_PLAYBOOK_DIR`: directory holding playbook batch files (`<id>.json`) and freeze locks (`<id>.lock.json`) for the `replay --batch`, `shadow` and `freeze-playbooks` commands. Defaults to `packages/playbooks/data`. It exists only so tests can use a scratch directory; leave it unset in real runs.
