// Every flash headline kept by day (title, time, link only), for the words a
// line's reasons are looked up by. Kept apart from the news tab: no "about" marks.
const DAY = /^(\d{4}-\d{2}-\d{2}) \d{2}:\d{2}/;
const FILE = (date) => `flash-${date}.json`;
const FILE_RE = /^flash-(\d{4}-\d{2}-\d{2})\.json$/;
const DAY_MS = 86_400_000;
const MAX_TITLE = 200;

// Beijing calendar date of an instant (the machine runs in New York time).
const beijingDate = (date) => new Date(date.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
const shiftDate = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

export function createFlashArchive({ getStore, now = () => new Date(), keepDays = 45 }) {
  const emptied = new Set();
  // The days read so far, by file name. This archive is the only writer of flash-*.json,
  // so what it holds stays current as add() and prune() update it. Never changed by callers.
  const held = new Map();
  const readDay = (store, date) => {
    const name = FILE(date);
    if (held.has(name)) return held.get(name);
    // Damaged JSON counts as empty, so the next write replaces it. Any other read
    // error (permissions, disk) gives null: the day is left alone, never written over,
    // and not remembered, so the next ask tries the file again.
    try {
      const saved = store.readJson(name, null);
      const items = Array.isArray(saved?.items) ? saved.items : [];
      held.set(name, items);
      return items;
    } catch (error) {
      if (!(error instanceof SyntaxError)) return null;
      held.set(name, []);
      return [];
    }
  };

  const cutoffOf = () => shiftDate(beijingDate(now()), -keepDays);

  function add(entries) {
    try {
      const store = getStore();
      const byDay = new Map();
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (!entry || typeof entry.id !== "string" || !entry.id || typeof entry.title !== "string" || typeof entry.time !== "string") continue;
        const match = DAY.exec(entry.time);
        if (!match) continue;
        const item = { id: entry.id, time: entry.time, title: entry.title.slice(0, MAX_TITLE), url: typeof entry.url === "string" ? entry.url : "" };
        if (!byDay.has(match[1])) byDay.set(match[1], []);
        byDay.get(match[1]).push(item);
      }
      let added = 0;
      for (const [date, fresh] of byDay) {
        if (date < cutoffOf()) continue;
        const saved = readDay(store, date);
        if (!saved) continue;
        const items = [...saved];
        const seen = new Set(items.map((item) => item.id));
        let changed = false;
        for (const item of fresh) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          items.push(item);
          changed = true;
          added += 1;
        }
        if (changed) {
          held.delete(FILE(date));
          store.writeJson(FILE(date), { v: 1, items });
          held.set(FILE(date), items);
        }
      }
      prune(store);
      return added;
    } catch {
      return 0;
    }
  }

  // Files older than keepDays are emptied (the store has no delete); one that is
  // already empty is left alone.
  function prune(store) {
    const cutoff = cutoffOf();
    for (const name of store.names("flash-")) {
      const match = FILE_RE.exec(name);
      if (!match || match[1] >= cutoff || emptied.has(name)) continue;
      try {
        const items = readDay(store, match[1]);
        if (!items) continue;
        if (items.length) {
          held.delete(name);
          store.writeJson(name, { v: 1, items: [] });
          held.set(name, []);
        }
        emptied.add(name);
      } catch {
        // kept as it is
      }
    }
  }

  // `newest`: when more than `max` match, keep the newest ones (still returned oldest first).
  function find({ dates, words, max = 40, newest = false } = {}) {
    try {
      const keys = (Array.isArray(words) ? words : []).filter((word) => typeof word === "string" && word.length >= 2);
      if (!keys.length) return [];
      const store = getStore();
      const out = [];
      for (const date of new Set(Array.isArray(dates) ? dates : [])) {
        if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
        for (const item of readDay(store, date) ?? []) if (keys.some((word) => item.title.includes(word))) out.push({ id: item.id, time: item.time, title: item.title, url: item.url });
      }
      out.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : a.id < b.id ? -1 : 1));
      const cap = Math.max(0, max);
      return newest ? out.slice(Math.max(0, out.length - cap)) : out.slice(0, cap);
    } catch {
      return [];
    }
  }

  // The headlines of the newest day that holds any, as copies; none when nothing is kept.
  function latest() {
    try {
      const store = getStore();
      for (const name of store.names("flash-").reverse()) {
        const match = FILE_RE.exec(name);
        const items = match ? readDay(store, match[1]) : null;
        if (items?.length) return items.map((item) => ({ ...item }));
      }
    } catch {
      // nothing to give
    }
    return [];
  }

  function status() {
    let days = 0;
    let items = 0;
    let oldest = null;
    try {
      const store = getStore();
      for (const name of store.names("flash-")) {
        const match = FILE_RE.exec(name);
        if (!match) continue;
        const count = readDay(store, match[1])?.length ?? 0;
        if (!count) continue;
        days += 1;
        items += count;
        if (!oldest || match[1] < oldest) oldest = match[1];
      }
    } catch {
      // nothing to report
    }
    return { days, items, oldest };
  }

  return { add, find, latest, status };
}
