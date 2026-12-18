// The quote tape: every raw quote response the paper watcher got, one jsonl
// file per Beijing trading date in the cache directory (`tape/YYYY-MM-DD.jsonl`).
// It is a cache, so lines are not fsynced. After the close a day is gzipped to
// `.jsonl.gz`; days older than TAPE_DAYS calendar days are deleted, and so is a
// `.jsonl.gz.tmp` a crash left behind once it is that old or its day is closed.
// Lines keep the raw text; whoever reads them parses it (parseTencentBooks).
import * as nodeFs from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

export const TAPE_DAYS = 30;

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TAPE_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl(\.gz)?$/;
// A packed copy a crash left under its temporary name (close writes it, then renames it in).
const TEMP_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl\.gz\.tmp$/;

function checkDate(date) {
  const m = typeof date === "string" ? DATE.exec(date) : null;
  const real = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toISOString().slice(0, 10) === date;
  if (!real) throw new RangeError(`tape date must be a real YYYY-MM-DD: ${JSON.stringify(date)}`);
  return date;
}

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// { v: 1, at, ms, symbols, text } or, for a failed ask, { v: 1, at, ms, symbols, error }.
function isTapeLine(line) {
  if (!isRecord(line) || line.v !== 1) return false;
  if (typeof line.at !== "string" || !Number.isFinite(line.ms)) return false;
  if (!Array.isArray(line.symbols) || !line.symbols.every((s) => typeof s === "string")) return false;
  return (typeof line.text === "string") !== (typeof line.error === "string");
}

function calendarDaysBefore(date, days) {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - days)).toISOString().slice(0, 10);
}

/**
 * @param {{ dir: string, fs?: typeof import("node:fs") }} options `dir` is the
 * tape folder itself (the cache directory's `tape/`).
 */
export function createTape({ dir, fs = nodeFs }) {
  const plainOf = (date) => join(dir, `${checkDate(date)}.jsonl`);
  const gzOf = (date) => join(dir, `${checkDate(date)}.jsonl.gz`);
  const ensureDir = () => fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const readOrNull = (path, encoding) => {
    try {
      return fs.readFileSync(path, encoding);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };
  // True when the file is missing, empty, or its last byte is a newline.
  const endsWithNewline = (path) => {
    let fd;
    try {
      fd = fs.openSync(path, "r");
    } catch (error) {
      if (error.code === "ENOENT") return true;
      throw error;
    }
    try {
      const { size } = fs.fstatSync(fd);
      if (size === 0) return true;
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      return last[0] === 0x0a;
    } finally {
      fs.closeSync(fd);
    }
  };

  return {
    dir,

    append(date, line) {
      const path = plainOf(date);
      if (!isTapeLine(line)) throw new RangeError("tape line must be { v: 1, at, ms, symbols } with exactly one of text or error");
      if (fs.existsSync(gzOf(date))) throw new Error(`tape day ${date} is already closed`);
      ensureDir();
      // A crash can leave a half line; start on a fresh line so only that one is lost.
      const text = `${endsWithNewline(path) ? "" : "\n"}${JSON.stringify(line)}\n`;
      fs.appendFileSync(path, text, { mode: FILE_MODE });
    },

    /** Whether the day is already gzipped (closed after its last look). */
    isClosed(date) {
      return fs.existsSync(gzOf(date));
    },

    read(date) {
      let text = readOrNull(plainOf(date), "utf8");
      if (text === null) {
        const packed = readOrNull(gzOf(date));
        text = packed === null ? null : gunzipSync(packed).toString("utf8");
      }
      const lines = [];
      let damaged = 0;
      if (text === null) return { lines, damaged };
      for (const raw of text.split("\n")) {
        if (!raw.trim()) continue;
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          damaged += 1;
          continue;
        }
        if (isTapeLine(parsed)) lines.push(parsed);
        else damaged += 1;
      }
      return { lines, damaged };
    },

    close(date) {
      const plain = plainOf(date);
      const gz = gzOf(date);
      const text = readOrNull(plain);
      if (text === null) return;
      // Write the packed copy under a temporary name and rename it in, so a crash
      // leaves either the plain day or a whole .gz, never a half .gz.
      const temp = `${gz}.tmp`;
      fs.writeFileSync(temp, gzipSync(text), { mode: FILE_MODE });
      fs.renameSync(temp, gz);
      fs.unlinkSync(plain);
    },

    prune(today) {
      const keepFrom = calendarDaysBefore(checkDate(today), TAPE_DAYS);
      let names;
      try {
        names = fs.readdirSync(dir);
      } catch (error) {
        if (error.code === "ENOENT") return [];
        throw error;
      }
      const removed = [];
      for (const name of names) {
        const temp = TEMP_FILE.exec(name);
        if (temp && (temp[1] < keepFrom || names.includes(`${temp[1]}.jsonl.gz`))) {
          fs.unlinkSync(join(dir, name));
          removed.push(name);
          continue;
        }
        const m = TAPE_FILE.exec(name);
        if (!m || m[1] >= keepFrom) continue;
        fs.unlinkSync(join(dir, name));
        removed.push(name);
      }
      return removed;
    },
  };
}
