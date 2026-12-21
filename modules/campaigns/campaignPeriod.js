// A date period on one campaign ("from the start until today", "yesterday",
// …) so marketing can follow it day by day. Days are Dubai days (UTC+4, no
// daylight saving). Used by the activity endpoint, the replies list and the
// Excel export.

const DAY_MS = 24 * 60 * 60 * 1000;
const OFFSET_MS = 4 * 60 * 60 * 1000; // Dubai

const isDay = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
// 2026-12-21 → the instant that day starts in Dubai.
const dayStart = (d) => new Date(Date.parse(`${d}T00:00:00Z`) - OFFSET_MS);
// An instant → its Dubai day, "2026-12-21".
const dubaiDay = (t) => new Date(new Date(t).getTime() + OFFSET_MS).toISOString().slice(0, 10);

// ?from=&to= (either may be missing) → { from, to, gte, lt } or null when
// neither is given. `to` is inclusive (the whole day).
function periodOf(query) {
  const from = isDay(query.from) ? query.from : null;
  const to = isDay(query.to) ? query.to : null;
  if (!from && !to) return null;
  const gte = from ? dayStart(from) : new Date(0);
  const lt = to ? new Date(dayStart(to).getTime() + DAY_MS) : new Date(Date.now() + DAY_MS);
  if (lt <= gte) return null;
  return { from, to, gte, lt };
}

module.exports = { periodOf, dubaiDay, dayStart, DAY_MS };
