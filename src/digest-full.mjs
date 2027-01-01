// Backfill every level in order: one day at a time, oldest first. After each day's daily digest, the weekly, monthly, quarterly and yearly
// passes run as if it were the following morning, so each writes only periods that are by then complete. Stops at the first failure, so a
// higher level is never built over a gap; running it again carries on (the digest files and the ledger are the state).
import { writerDays, ownedWriters, runNightly, recoverSealing, noteIgnoreProblem } from "./digest.mjs";
import { runWeekly } from "./weekly.mjs";
import { runMonthly } from "./monthly.mjs";
import { quarterly } from "./quarterly.mjs";
import { yearly } from "./yearly.mjs";
import { currentMap } from "./vault-map.mjs";
import { runRecords } from "./entity-records.mjs";

const after = (date) => new Date(Date.parse(date + "T00:00:00Z") + 86400e3).toISOString().slice(0, 10);
const LEVELS = [["week", runWeekly], ["month", runMonthly], ["quarter", quarterly.run], ["year", yearly.run]];

export async function runFull({ root, writers, prefix = "", ledger, today, model, routerUrl, map = currentMap(), open, failLog, backoffMs, sleep, onDay = () => {}, entities = false, records = null }) {
  const blocked = noteIgnoreProblem(root, map);
  if (blocked) return { blocked, days: 0, stoppedAt: "start", failures: [] };
  recoverSealing(root, map);
  const seen = writerDays(root, writers, { map, prefix });
  const dates = [...new Set(seen.days.map((d) => d.date))].filter((d) => d < today).sort();
  const out = { unclaimed: seen.unclaimed.length, days: dates.length, day: { written: 0, appended: 0, unchanged: 0, changed: 0, failed: 0 }, stoppedAt: null, failures: [] };
  if (records) out.records = { updated: 0, created: 0, nothing: 0, skipped: 0, failed: 0, moved: 0 };
  for (const [level] of LEVELS) out[level] = { written: 0, appended: 0, unchanged: 0, failed: 0 };
  const common = { root, writers, prefix, model, routerUrl, map, ...(open ? { open } : {}), failLog, backoffMs, sleep };
  const take = (level, r) => {
    for (const k of Object.keys(out[level])) out[level][k] += r[k] ?? 0;
    out.failures.push(...r.failures.map((f) => ({ level, ...f })));
    return r.failed === 0;
  };
  const rollups = async (asOf) => {
    for (const [level, run] of LEVELS) if (!take(level, await run({ ...common, writers: ownedWriters(root, writers, prefix, map), prefix: "", today: asOf, all: true }))) return false;
    return true;
  };
  for (const [i, date] of dates.entries()) {
    let ok = take("day", await runNightly({ ...common, ledger, today: after(date), date, entities })) && (await rollups(after(date)));
    // entity pages follow the day's digest, so later days build on them. `records`: { done, save, limit?, pageLines? }
    if (ok && records) {
      const r = await runRecords({ limit: Infinity, ...records, root, today: after(date), model, routerUrl, map, ...(open ? { open } : {}) });
      for (const k of Object.keys(out.records)) out.records[k] += r[k] ?? 0;
      ok = r.failed === 0 && r.left === 0;
    }
    onDay({ date, n: i + 1, of: dates.length, ok });
    if (!ok) { out.stoppedAt = date; return out; }
  }
  // periods that ended after the last day with a transcript
  if (!(await rollups(today))) out.stoppedAt = today;
  return out;
}
