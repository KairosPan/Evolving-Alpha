// Test helpers for the paper account: the 12-18 close auction record, one Tencent look per block.
import { readFileSync } from "node:fs";

const RECORD = readFileSync(
  new URL("./close-auction-2026-12-18.txt", import.meta.url),
  "utf8",
);

/** The quote text of one look in the record, by its block header (HHMMSS). */
export function sample(hhmmss) {
  for (const block of RECORD.split(/^=== /m).slice(1)) {
    const newline = block.indexOf("\n");
    if (block.slice(0, newline).trim() === hhmmss) return block.slice(newline + 1);
  }
  throw new Error(`no look ${hhmmss} in the 12-18 close auction record`);
}
