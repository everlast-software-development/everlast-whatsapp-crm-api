// Free times to MOVE one Dok32 appointment to: same doctor or therapist, same
// calendar column and device, and room for that appointment's own length.
// Read-only (the move itself is utils/dok32.js moveAppointment).
//
// How Dok32 holds a schedule (studied on the live data):
//   - The real shifts are BLOCKED time around them: "11:00 till 21:00" is saved
//     as blocks 07:00–11:00 and 21:00–23:59 on that person; a day off is one
//     block over the whole day. The working-hours tables are placeholders.
//   - A person with no block on a day has no schedule entered yet: that is
//     "unknown", never "free".
//   - Doctors may see patients in several columns (dentalpointid) at once;
//     others see one at a time (member.allowappointmentoverlap).
//   - Breaks are booked as appointments (category 562) and take time.
//   - Cancelled / missed bookings don't take time.
//
// Dates are clinic-local "YYYY-MM-DD", times "HH:MM" (Asia/Dubai: UTC+4, no
// daylight saving). Patients see and type ONE format: DD/MM/YYYY HH:MM.

const dok32 = require("./dok32");
const { STATUS_GROUP } = require("./clinicAppointments");

const MIN = 60 * 1000;
const DAY_MS = 24 * 60 * MIN;
const TZ_OFFSET_MS = 4 * 60 * MIN;

const STEP_MINUTES = 30; // offered start times: :00 and :30
const TYPED_STEP_MINUTES = 15; // a typed time may also be :15 or :45
const MIN_LEAD_MINUTES = 120; // nothing starting within the next 2 hours
const HORIZON_DAYS = 30; // how far ahead a patient can pick
const DAY_FROM = 7 * 60 * MIN; // Dok32's day: 07:00–23:59
const DAY_TO = 24 * 60 * MIN - MIN;
// Visits end by 22:00: some evening shifts have no closing block in Dok32.
const LAST_END = 22 * 60 * MIN;

const RESCHEDULED = 56;
const FREED_STATUSES = [...Object.keys(STATUS_GROUP).filter((id) => STATUS_GROUP[id] === "cancelled").map(Number), RESCHEDULED];
const PARKING_POINT = 179; // where cancelled bookings are parked
const BREAK_CATEGORY = 562;
const WEEKDAYS = ["SUNDAY", "MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY"];
const CLOSED_WEEKDAYS = ["SATURDAY"];

// ── Dates ──
const pad = (n) => String(n).padStart(2, "0");
const localDay = (date = new Date()) => new Date(new Date(date).getTime() + TZ_OFFSET_MS).toISOString().slice(0, 10);
const localTime = (date) => new Date(new Date(date).getTime() + TZ_OFFSET_MS).toISOString().slice(11, 16);
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const dayStartMs = (day) => Date.parse(`${day}T00:00:00Z`) - TZ_OFFSET_MS;
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
const weekdayOf = (day) => WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()];
const timeToMs = (time) => { const [h, m] = time.split(":").map(Number); return (h * 60 + m) * MIN; };
const hhmm = (ms) => `${pad(Math.floor(ms / (60 * MIN)))}:${pad(Math.floor((ms % (60 * MIN)) / MIN))}`;
/** The instant a clinic-local date and time happens, in ms. */
const instantOf = (date, time) => dayStartMs(date) + timeToMs(time);
/** "2027-01-04" → "04/01/2027" */
const showDate = (day) => day.split("-").reverse().join("/");

// ── What the patient types: one format, DD/MM/YYYY HH:MM ──
const WHEN_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2})$/;
/**
 * @returns { date, time } or { error }: FORMAT (not DD/MM/YYYY HH:MM), or
 *   NO_SUCH_DATE (32/01, 30/02, 25:00). Arabic digits are read too.
 */
function parseWhen(text) {
  const raw = String(text || "")
    .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0))
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const m = WHEN_RE.exec(raw);
  if (!m) return { error: "FORMAT" };
  const [d, mo, y, h, mi] = m.slice(1).map(Number);
  const date = `${y}-${pad(mo)}-${pad(d)}`;
  const real = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(real.getTime()) || real.getUTCDate() !== d || real.getUTCMonth() + 1 !== mo || h > 23 || mi > 59) return { error: "NO_SUCH_DATE" };
  return { date, time: `${pad(h)}:${pad(mi)}` };
}

// ── Reading Dok32 ──
/** The appointment as Dok32 has it now, or null. */
async function loadAppointment(id) {
  const [r] = await dok32.query(
    `SELECT a.id::text AS id, a.starttime::text AS start, coalesce(a.endtime, a.starttime + a.duration)::text AS "end",
            a.dentistid::text AS member, a.dentalpointid::text AS point, a.machineid::text AS machine, a.clinicid::text AS clinic,
            a.patientkey AS patient, a.companytemppatientid::text AS temp_patient, a.statusid::int AS status, a.deleted,
            coalesce(m.allowappointmentoverlap, false) AS overlap,
            (SELECT count(*)::int FROM {schema}.clinic_patient_appointment o
              WHERE o.id <> a.id AND o.deleted IS NOT TRUE AND o.clinicid = a.clinicid
                AND (o.patientkey = a.patientkey OR o.companytemppatientid = a.companytemppatientid)
                AND coalesce(o.statusid, 0) <> ALL($2::bigint[])
                AND (o.starttime + ${TZ_OFFSET_MS}) / ${DAY_MS} = (a.starttime + ${TZ_OFFSET_MS}) / ${DAY_MS}) AS same_day
       FROM {schema}.clinic_patient_appointment a
       LEFT JOIN {schema}.member m ON m.id = a.dentistid
      WHERE a.id = $1`,
    [id, FREED_STATUSES],
  );
  if (!r || r.deleted) return null;
  return {
    id: r.id, start: Number(r.start), end: Number(r.end), length: Number(r.end) - Number(r.start),
    member: r.member, point: r.point, machine: r.machine, clinic: r.clinic, patient: r.patient, tempPatient: r.temp_patient,
    status: r.status, group: STATUS_GROUP[r.status] || "other", overlap: r.overlap === true, sameDay: r.same_day,
  };
}

// The doctor's blocked time, and every booking that could be in the way: the
// doctor's, the column's, the device's and the patient's own.
async function readRange(appt, from, to) {
  const [blocks, visits] = await Promise.all([
    dok32.query(
      `SELECT b.recurrencetypecode AS rec, b.weekdays AS weekdays, b.startdate::date::text AS start_day, b.enddate::date::text AS end_day,
              b.starttime::text AS from_ms, b.endtime::text AS to_ms, coalesce(b.excludeddates, '') AS excluded, coalesce(b.repeatcount, 1) AS every
         FROM {schema}.clinic_blocked_time_slot b
         JOIN {schema}.clinic_blocked_time_slot_member bm ON bm.clinicblockedtimeslotid = b.id
        WHERE b.deleted IS NOT TRUE AND bm.memberid = $1 AND b.enddate >= $2::date AND b.startdate < ($3::date + 1)`,
      [appt.member, from, to],
    ),
    dok32.query(
      `SELECT dentistid::text AS member, dentalpointid::text AS point, machineid::text AS machine, patientkey AS patient,
              companytemppatientid::text AS temp_patient, categoryid::int AS category,
              starttime::text AS start, coalesce(endtime, starttime + duration)::text AS "end"
         FROM {schema}.clinic_patient_appointment
        WHERE deleted IS NOT TRUE AND id <> $1
          AND coalesce(statusid, 0) <> ALL($2::bigint[]) AND coalesce(dentalpointid, 0) <> ${PARKING_POINT}
          AND starttime < $4 AND coalesce(endtime, starttime + duration) > $3
          AND (dentistid = $5 OR dentalpointid = $6 OR machineid = $7 OR patientkey = $8 OR companytemppatientid = $9)`,
      [appt.id, FREED_STATUSES, dayStartMs(from), dayStartMs(addDays(to, 1)), appt.member, appt.point, appt.machine, appt.patient, appt.tempPatient],
    ),
  ]);
  return {
    blocks: blocks.map((b) => ({ ...b, from_ms: Number(b.from_ms), to_ms: Number(b.to_ms), every: Math.max(1, Number(b.every) || 1) })),
    visits: visits.map((v) => ({ ...v, start: Number(v.start), end: Number(v.end) })),
  };
}

/** Does this (possibly repeating) block apply on `day`? */
function blockOn(block, day) {
  if (day < block.start_day || day > block.end_day) return false;
  if (block.excluded.includes(day)) return false;
  if (block.rec === "WEEKLY") return String(block.weekdays || "").toUpperCase().split("|").includes(weekdayOf(day));
  if (block.rec === "DAILY") return daysBetween(block.start_day, day) % block.every === 0;
  return true; // a one-off block covering its date range
}

/** [from, to) local-ms windows left after removing `blocked` from Dok32's day. */
function freeWindows(blocked) {
  const sorted = blocked.map((b) => [Math.max(DAY_FROM, b.from_ms), Math.min(DAY_TO, b.to_ms)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const windows = [];
  let cursor = DAY_FROM;
  for (const [a, b] of sorted) {
    if (a > cursor) windows.push([cursor, a]);
    cursor = Math.max(cursor, b);
  }
  if (cursor < DAY_TO) windows.push([cursor, DAY_TO]);
  return windows;
}

// Would `visit` be in the way of `appt` (they overlap in time)?
function inTheWay(appt, visit) {
  if (appt.patient && visit.patient === appt.patient) return true;
  if (appt.tempPatient && visit.temp_patient === appt.tempPatient) return true;
  if (appt.point && visit.point === appt.point) return true;
  if (appt.machine && visit.machine === appt.machine) return true;
  return visit.member === appt.member && (visit.category === BREAK_CATEGORY || !appt.overlap);
}

/**
 * One day for this appointment: { date, status, slots, fits(time) }. status is
 * OPEN, or why not: PAST, TOO_FAR, CLOSED, NOT_SCHEDULED, FULL.
 */
function evaluateDay(appt, day, { blocks, visits }, now = new Date()) {
  const none = (status) => ({ date: day, status, slots: [], fits: () => false });
  const today = localDay(now);
  if (day < today) return none("PAST");
  if (daysBetween(today, day) > HORIZON_DAYS) return none("TOO_FAR");
  if (CLOSED_WEEKDAYS.includes(weekdayOf(day))) return none("CLOSED");
  const mine = blocks.filter((b) => blockOn(b, day));
  if (!mine.length) return none("NOT_SCHEDULED");
  const windows = freeWindows(mine).filter(([a, b]) => b + MIN - a >= appt.length);
  if (!windows.length) return none("CLOSED");

  const start = dayStartMs(day);
  const earliest = now.getTime() + MIN_LEAD_MINUTES * MIN;
  const busy = visits.filter((v) => v.end > start && v.start < start + DAY_MS && inTheWay(appt, v));
  const fitsAt = (t) => {
    const at = start + t;
    return (
      at >= earliest && at !== appt.start && t + appt.length <= LAST_END &&
      windows.some(([a, b]) => t >= a && t + appt.length <= b + MIN) && // a block "until 23:59" ends at midnight
      !busy.some((v) => v.start < at + appt.length && v.end > at)
    );
  };
  const slots = [];
  for (let t = DAY_FROM; t + appt.length <= LAST_END; t += STEP_MINUTES * MIN) if (fitsAt(t)) slots.push(hhmm(t));
  return { date: day, status: slots.length ? "OPEN" : "FULL", slots, fits: (time) => timeToMs(time) % (TYPED_STEP_MINUTES * MIN) === 0 && fitsAt(timeToMs(time)) };
}

/** The next days with room for it, soonest first. */
async function openDays(appt, { count = 9, now = new Date() } = {}) {
  const from = localDay(now);
  const to = addDays(from, HORIZON_DAYS);
  const data = await readRange(appt, from, to);
  const days = [];
  for (let d = from; d <= to && days.length < count; d = addDays(d, 1)) {
    const day = evaluateDay(appt, d, data, now);
    if (day.status === "OPEN") days.push(day);
  }
  return days;
}

/** One day, read fresh. */
async function dayFor(appt, date, now = new Date()) {
  const today = localDay(now);
  if (date < today || daysBetween(today, date) > HORIZON_DAYS) return evaluateDay(appt, date, { blocks: [], visits: [] }, now);
  return evaluateDay(appt, date, await readRange(appt, date, date), now);
}

module.exports = { parseWhen, loadAppointment, openDays, dayFor, evaluateDay, freeWindows, blockOn, instantOf, localDay, localTime, showDate, addDays, HORIZON_DAYS, FREED_STATUSES, BREAK_CATEGORY, PARKING_POINT };
