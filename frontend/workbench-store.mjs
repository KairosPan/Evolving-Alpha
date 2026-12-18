// Local data directory for the workbench's own files (watchlist, themes, trades).
// Reads never create files or directories; the directory appears on first write.
// A write is flushed to disk (fsync) before it returns, so a recorded trade
// survives a power cut that follows the answer.
import * as nodeFs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const NAME = /^[a-z][a-z0-9-]*\.(json|jsonl)$/;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function resolveDataDir(env = process.env, home = homedir()) {
  return env.LUNHUI_WORKBENCH_DATA || join(home, ".lunhui", "workbench");
}

// Where copies of what the market sources gave are kept (daily bars). They are
// written while pages are only being read, and can be deleted at any time, so
// they stay out of the data directory: a GET never creates that one.
export function resolveCacheDir(env = process.env, home = homedir()) {
  return env.LUNHUI_WORKBENCH_CACHE || join(home, ".lunhui", "workbench-cache");
}

/**
 * @param {{ dir: string, fs?: typeof import("node:fs") }} options `fs` is the
 * file system to use (node:fs unless a test passes a wrapper).
 */
export function createStore({ dir, fs = nodeFs }) {
  const pathOf = (name) => {
    if (typeof name !== "string" || !NAME.test(name))
      throw new RangeError(`workbench data file name not allowed: ${JSON.stringify(name)}`);
    return join(dir, name);
  };
  const ensureDir = () => fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const readText = (path) => {
    try {
      return fs.readFileSync(path, "utf8");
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
  // Opens `path` with `flags`, writes `text`, and flushes it to disk before closing.
  const writeFlushed = (path, flags, text) => {
    const fd = fs.openSync(path, flags, FILE_MODE);
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  };

  return {
    dir,

    readJson(name, fallback) {
      const text = readText(pathOf(name));
      return text === null ? fallback : JSON.parse(text);
    },

    writeJson(name, value) {
      const path = pathOf(name);
      ensureDir();
      const temp = `${path}.tmp-${process.pid}`;
      try {
        // The new content is on disk before it takes the old file's place.
        writeFlushed(temp, "w", `${JSON.stringify(value, null, 2)}\n`);
        fs.renameSync(temp, path);
      } catch (error) {
        fs.rmSync(temp, { force: true });
        throw error;
      }
    },

    appendLine(name, record) {
      const path = pathOf(name);
      ensureDir();
      // A crash can leave a half-written last line; start on a fresh line so the
      // new record is not glued onto the fragment and lost with it.
      const lead = endsWithNewline(path) ? "" : "\n";
      writeFlushed(path, "a", `${lead}${JSON.stringify(record)}\n`);
    },

    // The data files whose names start with `prefix`, sorted; none when the
    // directory is not there yet (which this never creates).
    names(prefix) {
      let entries;
      try {
        entries = fs.readdirSync(dir);
      } catch (error) {
        if (error.code === "ENOENT") return [];
        throw error;
      }
      return entries.filter((name) => NAME.test(name) && name.startsWith(prefix)).sort();
    },

    // Gives the data file `from` the name `to` in one step. An existing `to`
    // is never overwritten (EEXIST); a missing `from` is ENOENT.
    rename(from, to) {
      const fromPath = pathOf(from);
      const toPath = pathOf(to);
      if (fs.existsSync(toPath))
        throw Object.assign(new Error(`workbench data file already there: ${to}`), { code: "EEXIST" });
      fs.renameSync(fromPath, toPath);
    },

    readLines(name) {
      const text = readText(pathOf(name));
      const records = [];
      let damaged = 0;
      if (text === null) return { records, damaged };
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          damaged += 1;
          continue;
        }
        if (isRecord(parsed)) records.push(parsed);
        else damaged += 1;
      }
      return { records, damaged };
    },
  };
}
