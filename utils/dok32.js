// Access to the clinic system (Dok32). It is a live, shared database we don't
// own: every query() runs inside a READ ONLY transaction that is always rolled
// back. Only two functions write, each to one appointment and only after
// checking it: confirmByPatient and moveAppointment. Only Everlast's schema
// ("196") is used.
//
// Connection: DOK32_DATABASE_URL (Postgres 10 behind PgBouncer, reached
// through the Cloudflare tunnel). Unset = the clinic pages say the clinic
// system isn't connected.

const { Pool } = require("pg");

const SCHEMA = '"196"';
let pool = null;

const isConfigured = () => Boolean(process.env.DOK32_DATABASE_URL);

function getPool() {
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DOK32_DATABASE_URL,
      max: 3,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 8_000,
    });
    // An idle connection dropped by the tunnel must not crash the server.
    pool.on("error", (err) => console.error("[Dok32] idle connection error:", err.message));
  }
  return pool;
}

class Dok32Unavailable extends Error {
  constructor(cause) {
    super(`The clinic system can't be reached right now (${cause?.message || cause})`);
    this.code = "DOK32_UNAVAILABLE";
  }
}

/** One read-only query. `sql` may use the {schema} placeholder. */
async function query(sql, params = []) {
  if (!isConfigured()) throw new Dok32Unavailable("not configured");
  let client;
  try {
    client = await getPool().connect();
  } catch (err) {
    throw new Dok32Unavailable(err);
  }
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    // PgBouncer refuses startup parameters, so the timeout is per transaction.
    await client.query("SET LOCAL statement_timeout = '15s'");
    const { rows } = await client.query(sql.replaceAll("{schema}", SCHEMA), params);
    return rows;
  } catch (err) {
    throw new Dok32Unavailable(err);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

// ── Write 1: a patient confirmed ────────────────────────────────────────────
// A patient tapped Confirm on an appointment reminder: the appointment's
// status becomes "Confirmed - Hr" (76), with a status-history line, as Dok32
// writes for a status change. Only when it is Confirmed - D (70, the ones that
// get the reminder; approved by the clinic 2026-12-30), Unconfirmed (31) or No
// answer (60), and still at the time the reminder was about; anything else
// (already Confirmed - Hr or - W, cancelled, moved, arrived) is left alone. One
// transaction that rolls back unless exactly that one appointment changed.
// The clinic chose Confirmed - Hr on 2026-12-30; before, it was Confirmed - W.
const CONFIRMED_HR = 76;
const ASKING = [70, 31, 60];
const CONFIRMED = { [CONFIRMED_HR]: "Confirmed - Hr", 707: "Confirmed - W" };
async function confirmByPatient(appointmentId, appointmentAt) {
  if (!isConfigured()) throw new Dok32Unavailable("not configured");
  let client;
  try {
    client = await getPool().connect();
  } catch (err) {
    throw new Dok32Unavailable(err);
  }
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL statement_timeout = '15s'");
    const { rows } = await client.query(
      `SELECT statusid::int AS status, deleted, starttime::text AS starttime FROM ${SCHEMA}.clinic_patient_appointment WHERE id = $1 FOR UPDATE`,
      [appointmentId],
    );
    const a = rows[0];
    const leave = (reason) => client.query("ROLLBACK").then(() => ({ changed: false, reason }));
    if (!a || a.deleted) return await leave("the appointment no longer exists in Dok32");
    if (appointmentAt && Number(a.starttime) !== new Date(appointmentAt).getTime()) return await leave("the appointment was moved to another time");
    if (CONFIRMED[a.status]) return { ...(await leave(`already ${CONFIRMED[a.status]}`)), already: CONFIRMED[a.status] };
    if (!ASKING.includes(a.status)) return await leave(`left as it is: its status in Dok32 is #${a.status}`);

    const upd = await client.query(
      `UPDATE ${SCHEMA}.clinic_patient_appointment SET statusid = $2, modifieddate = (now() AT TIME ZONE 'UTC') WHERE id = $1 AND statusid = ANY($3::bigint[]) AND deleted IS NOT TRUE`,
      [appointmentId, CONFIRMED_HR, ASKING],
    );
    if (upd.rowCount !== 1) return await leave(`expected to change 1 appointment, would have changed ${upd.rowCount}`);
    await client.query(
      `INSERT INTO ${SCHEMA}.clinic_patient_appointment_status_history (createddate, modifieddate, deleted, modifiedmemberid, appointmentid, statusid, moved, comment)
       VALUES ((now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'), false, NULL, $1, $2, false, $3)`,
      [appointmentId, CONFIRMED_HR, "Confirmed by the patient on WhatsApp (CRM appointment reminder)"],
    );
    await client.query("COMMIT");
    return { changed: true, from: a.status, to: CONFIRMED_HR };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw new Dok32Unavailable(err);
  } finally {
    client.release();
  }
}

// ── Write 2: a patient chose a new time ─────────────────────────────────────
// ONLY the appointments listed here may be moved by the CRM; Reschedule on any
// other goes to an agent (utils/reschedule.js). Empty = every Reschedule goes to
// an agent, as the clinic asked (2026-12-30). Adding one needs its approval.
const MOVABLE_APPOINTMENTS = new Set([]);
const canMove = (appointmentId) => MOVABLE_APPOINTMENTS.has(String(appointmentId));

/**
 * Move `appt` (utils/clinicSlots.js loadAppointment) to start at `startsAt`
 * (ms); its length, doctor, column and status stay. One transaction that rolls
 * back unless the appointment is exactly as it was read, nothing has taken the
 * new time, and exactly one row changed.
 * @returns { moved: true } | { taken: true } | { moved: false, reason }
 */
async function moveAppointment(appt, startsAt) {
  if (!canMove(appt.id)) return { moved: false, reason: "the CRM may not move this appointment" };
  if (!isConfigured()) throw new Dok32Unavailable("not configured");
  const { FREED_STATUSES, BREAK_CATEGORY, PARKING_POINT } = require("./clinicSlots");
  const endsAt = startsAt + appt.length;
  let client;
  try {
    client = await getPool().connect();
  } catch (err) {
    throw new Dok32Unavailable(err);
  }
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL statement_timeout = '15s'");
    const leave = (result) => client.query("ROLLBACK").then(() => result);
    const { rows } = await client.query(
      `SELECT statusid::int AS status, deleted, starttime::text AS starttime, dentistid::text AS member, dentalpointid::text AS point
         FROM ${SCHEMA}.clinic_patient_appointment WHERE id = $1 FOR UPDATE`,
      [appt.id],
    );
    const a = rows[0];
    if (!a || a.deleted) return await leave({ moved: false, reason: "the appointment no longer exists in Dok32" });
    if (Number(a.starttime) !== appt.start || a.member !== appt.member || a.point !== appt.point || a.status !== appt.status) {
      return await leave({ moved: false, reason: "the appointment was changed in Dok32 meanwhile" });
    }
    const clash = await client.query(
      `SELECT count(*)::int AS n FROM ${SCHEMA}.clinic_patient_appointment
        WHERE deleted IS NOT TRUE AND id <> $1
          AND coalesce(statusid, 0) <> ALL($2::bigint[]) AND coalesce(dentalpointid, 0) <> ${PARKING_POINT}
          AND starttime < $4 AND coalesce(endtime, starttime + duration) > $3
          AND (dentalpointid = $6 OR machineid = $7 OR patientkey = $8 OR companytemppatientid = $9
               OR (dentistid = $5 AND (categoryid = ${BREAK_CATEGORY} OR NOT $10::boolean)))`,
      [appt.id, FREED_STATUSES, startsAt, endsAt, appt.member, appt.point, appt.machine, appt.patient, appt.tempPatient, appt.overlap],
    );
    if (clash.rows[0].n > 0) return await leave({ taken: true });

    // Exactly what Dok32 saves for a move (studied on its own moves, 2026-12-29):
    // `date` is the start time too, and the history keeps the old and new times.
    const upd = await client.query(
      `UPDATE ${SCHEMA}.clinic_patient_appointment
          SET starttime = $2, endtime = $3, date = $2, modifieddate = (now() AT TIME ZONE 'UTC')
        WHERE id = $1 AND starttime = $4 AND deleted IS NOT TRUE`,
      [appt.id, startsAt, endsAt, appt.start],
    );
    if (upd.rowCount !== 1) return await leave({ moved: false, reason: `expected to move 1 appointment, would have moved ${upd.rowCount}` });
    await client.query(
      `INSERT INTO ${SCHEMA}.clinic_patient_appointment_status_history (createddate, modifieddate, deleted, modifiedmemberid, appointmentid, statusid, moved, comment,
              beforestarttime, beforeendtime, afterstarttime, afterendtime)
       VALUES ((now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'), false, NULL, $1, $2, true, $3, $4, $5, $6, $7)`,
      [appt.id, appt.status, "Rescheduled by the patient on WhatsApp (CRM appointment reminder)", appt.start, appt.end, startsAt, endsAt],
    );
    await client.query("COMMIT");
    return { moved: true };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw new Dok32Unavailable(err);
  } finally {
    client.release();
  }
}

module.exports = { query, confirmByPatient, canMove, moveAppointment, isConfigured, Dok32Unavailable };
