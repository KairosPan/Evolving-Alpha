// npm run verify-m -- --m-store <dir> --d-store <dir> --date YYYY-MM-DD [--tolerance 0.01]
// Compares each code's minute volumes summed (M archive) with its D1 daily volume of the same day. Prints per-board
// median ratios and every mismatch with a unit hint (x100 / x0.01 = 股 vs 手). Exit 0 all within tolerance, 1 mismatches,
// 2 usage or missing data. Read-only; no network.
import { loadM1Day } from "#data/m1.ts";
import { verifyM1AgainstD1 } from "#data/m1-verify.ts";
import { loadStore } from "#data/store.ts";
import { isIsoDate } from "#data/format.ts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const mStore = arg("m-store");
const dStore = arg("d-store");
const date = arg("date");
const tolerance = Number(arg("tolerance") ?? "0.01");
if (!mStore || !dStore || !date || !isIsoDate(date) || !(tolerance >= 0)) {
  console.error("usage: verify-m --m-store <dir> --d-store <dir> --date YYYY-MM-DD [--tolerance 0.01]");
  process.exit(2);
}
const day = loadM1Day(mStore, date);
if (!day) {
  console.error(`no archived M day ${date} under ${mStore}`);
  process.exit(2);
}
let d1;
try {
  d1 = loadStore(dStore, { from: date, to: date });
} catch (e) {
  console.error(`D1 store ${dStore}: ${(e as Error).message}`);
  process.exit(2);
}
if (d1.availability(date) === undefined) {
  console.error(`D1 store ${dStore} has no day file for ${date}; run the D1 ingest for that day first`);
  process.exit(2);
}
const r = verifyM1AgainstD1(day, d1, tolerance);
console.log(`M day ${date}: ${day.bars.size} codes, source ${day.manifest.source} ${day.manifest.source_version}`);
console.log(`compared ${r.compared}, within ±${(tolerance * 100).toFixed(1)}%: ${r.withinTolerance}, mismatches: ${r.mismatches.length}`);
console.log(`no D1 row: ${r.noDailyRow.length}; suspended in D1: ${r.suspendedDaily.length}`);
for (const [b, s] of Object.entries(r.byBoard)) console.log(`  ${b}: compared ${s.compared}, within ${s.within}, median ratio ${s.medianRatio.toFixed(4)}`);
for (const m of r.mismatches.slice(0, 50)) {
  console.log(`  ${m.code} ${m.board}: minutes ${m.minuteSum} vs daily ${m.dailyVolume} (ratio ${m.ratio.toFixed(4)}, ${m.hint})`);
}
process.exit(r.mismatches.length === 0 ? 0 : 1);
