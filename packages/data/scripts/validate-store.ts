import { loadStore } from "#data/store.ts";
import { findMissingRows } from "#data/validate.ts";
import type { AvailabilityBasis } from "#data/types.ts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const dir = arg("store");
if (!dir) {
  console.error("usage: validate-store.ts --store <dir>");
  process.exit(2);
}

const t0 = performance.now();
const store = loadStore(dir);
const loadMs = performance.now() - t0;

const dataDays = store.tradingDays().filter((d) => store.availability(d) !== undefined);
const byBasis = new Map<AvailabilityBasis, number>();
let rows = 0;
for (const d of dataDays) {
  const basis = store.availability(d) as AvailabilityBasis;
  byBasis.set(basis, (byBasis.get(basis) ?? 0) + 1);
  rows += store.codesOn(d).length;
}
const missing = findMissingRows(store);
const missingCodes = missing.reduce((n, m) => n + m.codes.length, 0);

console.log(`store: ${dir}`);
console.log(`dataset hash: ${store.datasetHash}`);
console.log(`trading days with data: ${dataDays.length} (${store.firstDate} .. ${store.lastDate})`);
console.log(`total rows: ${rows}`);
for (const [basis, n] of [...byBasis].sort()) console.log(`availability_basis ${basis}: ${n} days`);
console.log(`missing rows: ${missingCodes} across ${missing.length} days`);
for (const m of missing.slice(0, 20)) console.log(`  ${m.date}: ${m.codes.length} codes (${m.codes.slice(0, 10).join(", ")}${m.codes.length > 10 ? ", ..." : ""})`);
console.log(`certified: ${store.certified ? "yes" : "no"}`);
console.log(`load time: ${(loadMs / 1000).toFixed(1)} s`);
console.log(`peak resident memory: ${(process.resourceUsage().maxRSS / 1024).toFixed(0)} MiB`);
