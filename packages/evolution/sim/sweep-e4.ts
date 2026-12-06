// Seed sweep of the E4 drill (`npm run drill:e4:sweep`; not part of `npm test`). Runs the drill unchanged — same world,
// thresholds and script — over 20 consecutive seeds from SEED_E4 and prints how often each outcome of the brief holds,
// for comparison with the E2 power table (docs/calibration/r1-power-table.md). It reports; it never feeds back into the
// drill's design, seed or thresholds. All data is synthetic.
import { SEED_E4, drillE4Result, runDrillE4Records } from "./drill-e4.ts";

const SEEDS = 20;
const rows: string[] = [];
const count = { better: 0, worse: 0, deferredGlobal: 0, verify: 0, allBrief: 0, allocation: 0, late: 0, betterG1: 0, lateG1: 0 };
for (let k = 0; k < SEEDS; k++) {
  const seed = SEED_E4 + k;
  const d = runDrillE4Records(seed);
  const r = drillE4Result(d.records, d.verifyOk, d.names);
  const deferredGlobal = d.records.some((x) => x.type === "GateVerdict" && x.payload.outcome === "DEFERRED" && x.payload.reasons.includes("GLOBAL_OBSERVATION"));
  const g1Pass = (name: string): boolean => {
    const id = [...d.names].find(([, n]) => n === name)?.[0];
    return d.records.some((x) => x.type === "GateVerdict" && x.payload.proposalId === id && x.payload.gate === "G1" && x.payload.outcome === "PASS");
  };
  const better = r.promoted.includes("better"), worse = r.rejected.includes("worse"), verify = r.verifyOk;
  const brief = better && worse && r.deferred.length >= 1 && verify && r.llmCalls === 0;
  count.better += +better; count.worse += +worse; count.deferredGlobal += +deferredGlobal; count.verify += +verify; count.allBrief += +brief;
  count.allocation += +r.promoted.includes("allocation"); count.late += +r.promoted.includes("late");
  count.betterG1 += +g1Pass("better"); count.lateG1 += +g1Pass("late");
  const yn = (b: boolean): string => (b ? "yes" : "no");
  rows.push(`| ${seed} | ${yn(g1Pass("better"))} | ${yn(better)} | ${yn(worse)} | ${yn(r.promoted.includes("allocation"))} | ${yn(g1Pass("late"))} | ${yn(r.promoted.includes("late"))} | ${r.deferred.join(", ") || "—"} | ${yn(deferredGlobal)} | ${yn(verify)} | ${yn(brief)} |`);
  process.stderr.write(`seed ${seed} done\n`);
}
const pct = (n: number): string => `${n}/${SEEDS}`;
process.stdout.write([
  `| seed | better G1 PASS | better promoted | worse rejected | allocation promoted | late G1 PASS | late promoted | deferred | deferred via GLOBAL_OBSERVATION | verify ok | brief holds |`,
  `|---|---|---|---|---|---|---|---|---|---|---|`,
  ...rows,
  "",
  `better promoted ${pct(count.better)} (G1 PASS ${pct(count.betterG1)}); worse rejected ${pct(count.worse)}; allocation promoted ${pct(count.allocation)}; ` +
    `late promoted ${pct(count.late)} (G1 PASS ${pct(count.lateG1)}); deferred via GLOBAL_OBSERVATION ${pct(count.deferredGlobal)}; verify ok ${pct(count.verify)}; ` +
    `all brief assertions ${pct(count.allBrief)}.`,
  "",
].join("\n"));
