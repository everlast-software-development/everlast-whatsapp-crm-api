// Read-only access to the clinic system (Dok32). It is a live, shared
// database we don't own: every query runs inside a READ ONLY transaction that
// is always rolled back, so nothing here can ever change clinic data. Only
// Everlast's schema ("196") is read.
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

// ── The CRM's only write to Dok32 ───────────────────────────────────────────
// A patient tapped Confirm on an appointment reminder: the appointment's
// status becomes "Confirmed - W" (707), with a status-history line, as Dok32
// writes for a status change. Only when it is still Unconfirmed (31) or No
// answer (60) and still at the time the reminder was about; anything else
// (staff already confirmed, cancelled, moved, arrived) is left alone. One
// transaction that rolls back unless exactly that one appointment changed.
const CONFIRMED_W = 707;
const ASKING = [31, 60];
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
    if (!ASKING.includes(a.status)) return await leave(`left as it is: its status in Dok32 is already ${a.status === CONFIRMED_W ? "Confirmed - W" : `#${a.status}`}`);

    const upd = await client.query(
      `UPDATE ${SCHEMA}.clinic_patient_appointment SET statusid = $2, modifieddate = (now() AT TIME ZONE 'UTC') WHERE id = $1 AND statusid = ANY($3::bigint[]) AND deleted IS NOT TRUE`,
      [appointmentId, CONFIRMED_W, ASKING],
    );
    if (upd.rowCount !== 1) return await leave(`expected to change 1 appointment, would have changed ${upd.rowCount}`);
    await client.query(
      `INSERT INTO ${SCHEMA}.clinic_patient_appointment_status_history (createddate, modifieddate, deleted, modifiedmemberid, appointmentid, statusid, moved, comment)
       VALUES ((now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'), false, NULL, $1, $2, false, $3)`,
      [appointmentId, CONFIRMED_W, "Confirmed by the patient on WhatsApp (CRM appointment reminder)"],
    );
    await client.query("COMMIT");
    return { changed: true, from: a.status, to: CONFIRMED_W };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw new Dok32Unavailable(err);
  } finally {
    client.release();
  }
}

module.exports = { query, confirmByPatient, isConfigured, Dok32Unavailable };
