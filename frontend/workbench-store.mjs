// Local data directory for the workbench's own files (watchlist, themes, trades).
// Reads never create files or directories; the directory appears on first write.
import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const NAME = /^[a-z][a-z0-9-]*\.(json|jsonl)$/;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// True when the file is missing, empty, or its last byte is a newline.
function endsWithNewline(path) {
  let fd;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return true;
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] === 0x0a;
  } finally {
    closeSync(fd);
  }
}

export function resolveDataDir(env = process.env, home = homedir()) {
  return env.LUNHUI_WORKBENCH_DATA || join(home, ".lunhui", "workbench");
}

export function createStore({ dir }) {
  const pathOf = (name) => {
    if (typeof name !== "string" || !NAME.test(name))
      throw new RangeError(`workbench data file name not allowed: ${JSON.stringify(name)}`);
    return join(dir, name);
  };
  const ensureDir = () => mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const readText = (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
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
        writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: FILE_MODE });
        renameSync(temp, path);
      } catch (error) {
        rmSync(temp, { force: true });
        throw error;
      }
    },

    appendLine(name, record) {
      const path = pathOf(name);
      ensureDir();
      // A crash can leave a half-written last line; start on a fresh line so the
      // new record is not glued onto the fragment and lost with it.
      const lead = endsWithNewline(path) ? "" : "\n";
      appendFileSync(path, `${lead}${JSON.stringify(record)}\n`, { mode: FILE_MODE });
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
