# Evolution runner runbook (weekly report)

- On the last trading day of an ISO week `daily` writes the segment, then `reports/<isoWeek>.md` (hashed by the ledger's
  `WeeklyReportWritten`) and, best effort, `reports/<isoWeek>.sensitivity.md` (DEV-only diagnostic, not hashed, not in the ledger,
  ignored by `verify`; an error becomes a one-line note inside it).
- `daily` can exit 2 after the segment is already committed, if the recomputed report does not match the sha256 the ledger
  recorded. The ledger is correct and the day is done; do not rerun it (it reports "already processed"). Recover with
  `report --store <dir> --week <YYYY-Www>`: it checks or regenerates the report file against the ledger and prints it, followed by the
  sensitivity file (labelled "诊断，不入账") if present. Exit 2 from `report` or `verify` on a report means the file was changed.
