// Seed sweep of the E5 drill (`npm run drill:e5:sweep [-- --variant]`; not part of `npm test`). Runs the drill unchanged —
// same world, thresholds and timeline — over 20 consecutive seeds from SEED_E5 and prints how often each assertion of the
// brief holds, for comparison with the E2 power table (docs/calibration/r1-power-table.md). `--variant` sweeps the test-only
// PATHS_VARIANT instead. It reports; it never feeds back into the drill's design, seed or thresholds. All data is synthetic.
import { BRIEF, PATHS_VARIANT, SEED_E5, dayIndex, drillE5Result, runDrillE5Records } from "./drill-e5.ts";

const SEEDS = 20;
const variant = process.argv.includes("--variant");
const options = variant ? PATHS_VARIANT : BRIEF;
const NAMES = ["skilled promoted", "value-add OK", "harmful off ≤ day 180", "model-only PASS then CONTINUE", "incumbent every day", "challenger skipped", "verify ok"] as const;
const count = new Map<string, number>(NAMES.map((n) => [n, 0]));
let all = 0, modelOnlyDiffs = 0;
const rows: string[] = [];
const yn = (b: boolean): string => (b ? "yes" : "no");
for (let k = 0; k < SEEDS; k++) {
  const seed = SEED_E5 + k;
  const d = runDrillE5Records(seed, options);
  const r = drillE5Result(d);
  const holds: Record<(typeof NAMES)[number], boolean> = {
    "skilled promoted": r.skilledPromotedOn !== null,
    "value-add OK": r.valueAdd.status === "OK" && r.valueAdd.lower !== null && r.valueAdd.upper !== null,
    "harmful off ≤ day 180": r.harmfulSwitchedOffOn !== null && dayIndex(r.harmfulSwitchedOffOn) <= 180,
    "model-only PASS then CONTINUE": r.modelOnlyPatchVerdicts[0] === "PASS" && r.modelOnlyPatchVerdicts.includes("CONTINUE"),
    "incumbent every day": r.incumbentReviewDays === r.tradingDays,
    "challenger skipped": r.challengerSkippedDays >= 1,
    "verify ok": r.verifyOk,
  };
  for (const n of NAMES) count.set(n, count.get(n)! + +holds[n]);
  const brief = NAMES.every((n) => holds[n]);
  // Whether the skilled-pro patch was a requestedModel-only diff (skilled in force) or a full configuration (an activation).
  const sub = d.records.find((x) => x.type === "ProposalSubmitted" && x.payload.proposal.proposalId === d.modelOnlyId);
  const onlyModel = sub?.type === "ProposalSubmitted" && JSON.stringify(sub.payload.proposal.diff) === JSON.stringify({ config: { requestedModel: "deepseek-v4-pro" } });
  modelOnlyDiffs += +onlyModel;
  all += +brief;
  // Diagnostics: p funded (tables with a positive applied share), the skilled patch's last G2 verdict, verify's mismatch.
  const funded = d.records.filter((x) => x.type === "AllocationFrozen" && (Object.values(x.payload.applied.shares)[0]?.REPAIR ?? 0) > 0).length;
  const last = d.records.findLast((x) => x.type === "GateVerdict" && x.payload.proposalId === d.skilledId && x.payload.gate === "G2");
  const g2 = last?.type === "GateVerdict" ? `${last.payload.outcome} d${dayIndex(last.payload.date)}` : "—";
  const fmt = (x: string | null): string => (x === null ? "—" : String(dayIndex(x)));
  const va = r.valueAdd.mean === null ? "—" : `${(r.valueAdd.mean * 100).toFixed(2)}% [${((r.valueAdd.lower ?? NaN) * 100).toFixed(2)}, ${((r.valueAdd.upper ?? NaN) * 100).toFixed(2)}] n=${r.valueAdd.n}`;
  rows.push(`| ${seed} | ${funded}/240 | ${g2} | ${fmt(r.skilledPromotedOn)} | ${va} | ${fmt(r.harmfulSwitchedOffOn)} | ${r.modelOnlyPatchVerdicts[0] ?? "—"} (${onlyModel ? "model only" : "full config"}, d${d.modelOnlyDay ?? "—"}) | ${r.incumbentReviewDays}/${r.tradingDays} | ${r.challengerSkippedDays} | ${yn(r.verifyOk)}${r.verifyOk ? "" : ` (${d.verify.reason} d${fmt(d.verify.firstMismatch)})`} | ${yn(brief)} |`);
  process.stderr.write(`seed ${seed} done\n`);
}
const pct = (n: number): string => `${n}/${SEEDS}`;
process.stdout.write([
  `${variant ? "PATHS_VARIANT" : "BRIEF"} (${JSON.stringify(options)})`,
  "",
  "| seed | p funded | skilled last G2 | skilled promoted (day) | value-add [interval] | harmful off (day) | model-only G0 | incumbent days | challenger skipped days | verify ok | brief holds |",
  "|---|---|---|---|---|---|---|---|---|---|---|",
  ...rows,
  "",
  NAMES.map((n) => `${n} ${pct(count.get(n)!)}`).join("; ") + `; all brief assertions ${pct(all)}; model-only patch a requestedModel-only diff ${pct(modelOnlyDiffs)}.`,
  "",
].join("\n"));
