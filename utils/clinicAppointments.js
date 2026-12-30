// One day's appointments from the clinic system (Dok32), read-only, shaped
// for the Appointments page: who is coming, when, with whom, their status in
// Dok32 — and whether the appointment confirmation message would go to them.
//
// Dok32 facts this relies on (studied 2026-11-26):
//   - "196".clinic_patient_appointment; starttime/endtime are epoch ms (UTC).
//   - The phone is on the patient file (private_patient by patientkey); the
//     appointment's own copy is mostly empty. Temporary patients have theirs
//     on company_temp_patient.
//   - Confirmation is the status (statusid → reference_value), not a column.
//   - categoryid 562 = a break, not a patient. Bookings of ≤ 5 minutes in the
//     "Public Point" column are placeholders.
// Nothing is sent from here and nothing is written to Dok32.

const prisma = require("../config/prisma");
const dok32 = require("./dok32");

const TZ = "Asia/Dubai";
const BREAK_CATEGORY = 562;

// Dok32 status ids (reference_value, parentcode _APPOINTMENT_STATUS).
const STATUS_GROUP = {
  31: "unconfirmed",
  60: "no_answer", 61: "no_answer",
  70: "confirmed", 76: "confirmed", 707: "confirmed",
  33: "arrived", 34: "arrived", 117: "arrived", 81: "arrived", 41: "arrived",
  36: "done",
  37: "cancelled", 72: "cancelled", 73: "cancelled", 74: "cancelled", 75: "cancelled",
  778: "cancelled", 779: "cancelled", 780: "cancelled", 797: "cancelled", 798: "cancelled",
  799: "cancelled", 800: "cancelled", 801: "cancelled", 1416: "cancelled", 1417: "cancelled",
  1418: "cancelled", 1419: "cancelled", 1420: "cancelled", 1421: "cancelled",
};
// Who the reminder goes to: only the ones the clinic marked "Confirmed - D".
const REMIND_STATUSES = new Set([70]);

const SELECT_FROM = `
  SELECT
    a.id::text AS id,
    a.starttime::text AS starttime,
    a.endtime::text AS endtime,
    coalesce(pp.firstname, tp.firstname, a.patientfirstname) AS first_name,
    coalesce(pp.lastname, tp.lastname, a.patientlastname) AS last_name,
    coalesce(nullif(pp.mobilephonenumberclear, ''), nullif(a.patientmobilephonenumberclear, ''), nullif(tp.mobilephonenumberclear, '')) AS mobile,
    pp.smslanguagecode AS language,
    trim(concat_ws(' ', m.firstname, m.lastname)) AS provider,
    cat.name AS session,
    dp.name AS room,
    st.name AS status,
    a.statusid::int AS status_id
  FROM {schema}.clinic_patient_appointment a
  LEFT JOIN {schema}.private_patient pp ON pp.key = a.patientkey
  LEFT JOIN {schema}.company_temp_patient tp ON tp.id = a.companytemppatientid
  LEFT JOIN {schema}.member m ON m.id = a.dentistid
  LEFT JOIN {schema}.reference_value cat ON cat.id = a.categoryid
  LEFT JOIN {schema}.reference_value st ON st.id = a.statusid
  LEFT JOIN {schema}.dental_point dp ON dp.id = a.dentalpointid`;
const SQL = `${SELECT_FROM}
  WHERE a.starttime >= (extract(epoch FROM ($1::date)::timestamp AT TIME ZONE '${TZ}') * 1000)::bigint
    AND a.starttime <  (extract(epoch FROM ($1::date + 1)::timestamp AT TIME ZONE '${TZ}') * 1000)::bigint
    AND a.deleted IS NOT TRUE
    AND a.categoryid IS DISTINCT FROM ${BREAK_CATEGORY}
    AND (a.patientkey IS NOT NULL OR a.companytemppatientid IS NOT NULL)
  ORDER BY a.starttime, last_name`;

// "*VIP* Butti", "**ADNOC** Mohammed", invisible direction marks → "Butti", "Mohammed".
function cleanName(s) {
  return String(s || "")
    .replace(/[‎‏‪-‮⁦-⁩]/g, "")
    .replace(/\*+[^*]*\*+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(^|\s)(\p{Ll})/gu, (m, sp, c) => sp + c.toUpperCase());
}

// The provider as the message would name them — a suggestion until the clinic
// confirms each name: a column that isn't a person → "our specialist";
// "DrMira Gad" → "Dr. Mira Gad"; "SEENU PRASAD" → "Seenu Prasad".
function providerInMessage(raw) {
  const s = String(raw || "").trim();
  if (!s || /^B F\d+$/i.test(s) || /public point/i.test(s)) return "our specialist";
  const dr = s.match(/^Dr\.?\s*(.+)$/i);
  if (dr) return `Dr. ${cleanName(dr[1])}`;
  return cleanName(s.toLowerCase());
}

const fmt = (ms, opts) => new Date(Number(ms)).toLocaleString("en-GB", { timeZone: TZ, ...opts });
// 6:30 pm
const timeOf = (ms) => fmt(ms, { hour: "numeric", minute: "2-digit", hour12: true }).replace(/\s*([ap])\.?m\.?$/i, " $1m").toLowerCase();
// 27/11/2026
const dateOf = (ms) => fmt(ms, { day: "2-digit", month: "2-digit", year: "numeric" });

/** Today in Dubai as YYYY-MM-DD. */
function todayInClinic() {
  return new Date().toLocaleDateString("en-CA", { timeZone: TZ });
}

// The patient's contact (and latest chat) in the CRM, by phone.
async function crmLinks(phones) {
  const digits = [...new Set(phones.filter(Boolean))];
  if (!digits.length) return new Map();
  const customers = await prisma.customer.findMany({
    where: { phone: { in: [...digits, ...digits.map((d) => `+${d}`)] } },
    select: {
      id: true,
      phone: true,
      conversations: { select: { id: true }, orderBy: { lastMessageAt: { sort: "desc", nulls: "last" } }, take: 1 },
    },
  });
  return new Map(customers.map((c) => [c.phone.replace(/^\+/, ""), { customerId: c.id, conversationId: c.conversations[0]?.id ?? null }]));
}

/**
 * @param date YYYY-MM-DD (clinic time)
 * @returns { date, appointments: [...], summary }
 * @throws dok32.Dok32Unavailable when the clinic system can't be reached
 */
async function appointmentsOn(date) {
  const rows = await dok32.query(SQL, [date]);
  const appointments = await shape(rows, { forDay: true });
  const byGroup = {};
  for (const a of appointments) byGroup[a.statusGroup] = (byGroup[a.statusGroup] || 0) + 1;
  return {
    date,
    timezone: TZ,
    fetchedAt: new Date().toISOString(),
    appointments,
    summary: {
      appointments: appointments.length,
      patients: new Set(appointments.map((a) => a.phone || a.id)).size,
      messages: appointments.filter((a) => a.willBeSent).length,
      byGroup,
    },
  };
}

// Dok32 rows → what the Appointments page shows. forDay: work out who the
// confirmation message would go to (one day's view); a search doesn't.
async function shape(rows, { forDay }) {
  const links = await crmLinks(rows.map((r) => r.mobile));
  // The appointment reminder sent for each (utils/appointmentReminder.js). Only
  // a detail: if it can't be read, the appointments still show.
  const reminders = rows.length
    ? await prisma.appointmentReminder
        .findMany({ where: { appointmentId: { in: rows.map((r) => r.id) }, OR: [{ status: { not: "RESET" } }, { response: { not: null } }] }, select: { appointmentId: true, appointmentAt: true, kind: true, status: true, response: true, createdAt: true }, orderBy: { createdAt: "asc" } })
        .catch((err) => { console.warn("[Appointments] reminders not read:", err.message.split("\n").pop()); return []; })
    : [];
  // Two per appointment at most (48h, 24h): the one answered wins, else the latest.
  const reminderOf = new Map();
  for (const x of reminders) {
    const k = `${x.appointmentId}|${x.appointmentAt.getTime()}`;
    const cur = reminderOf.get(k);
    if (!cur || !cur.response) reminderOf.set(k, x); // sorted oldest first: later replaces, unless already answered
  }

  const messagedPhones = new Map(); // phone → time of the appointment its message is for
  const appointments = rows.map((r) => {
    const minutes = Math.round((Number(r.endtime) - Number(r.starttime)) / 60000);
    const group = STATUS_GROUP[r.status_id] || "other";
    let whyNot = null;
    if (!forDay) whyNot = null;
    else if (!r.mobile) whyNot = "No phone number";
    else if (/public point/i.test(r.provider || "") && minutes <= 5) whyNot = "5-minute placeholder";
    else if (!REMIND_STATUSES.has(r.status_id)) whyNot = group === "cancelled" ? "Cancelled or missed" : `${r.status || "No status"}: only Confirmed - D gets it`;
    else if (messagedPhones.has(r.mobile)) whyNot = `Same phone already gets the ${messagedPhones.get(r.mobile)} one`;
    if (forDay && !whyNot) messagedPhones.set(r.mobile, timeOf(r.starttime));

    const link = links.get(r.mobile) || null;
    return {
      id: r.id,
      startsAt: new Date(Number(r.starttime)).toISOString(),
      date: dateOf(r.starttime),
      time: timeOf(r.starttime),
      endTime: timeOf(r.endtime),
      minutes,
      name: cleanName(`${r.first_name || ""} ${r.last_name || ""}`),
      phone: r.mobile ? `+${r.mobile}` : null,
      language: r.language === "ar" ? "ar" : "en",
      provider: r.provider || null,
      providerInMessage: providerInMessage(r.provider),
      session: r.session || null,
      room: r.room || null,
      statusId: r.status_id,
      status: r.status || "Unknown",
      statusGroup: group,
      willBeSent: forDay ? !whyNot : false,
      whyNot,
      reminder: (() => {
        const x = reminderOf.get(`${r.id}|${Number(r.starttime)}`);
        return x ? { status: x.status, response: x.response, kind: x.kind, at: x.createdAt } : null;
      })(),
      customerId: link?.customerId ?? null,
      conversationId: link?.conversationId ?? null,
    };
  });
  return appointments;
}

/**
 * One person's appointments across all dates (newest first): patients whose
 * name holds every word of `q`, or whose phone ends like it (the last 9
 * digits, so 050…, 971… and +971 … all match). Patients first, then only their
 * appointments — never a scan of every appointment.
 * @returns { q, patients: [{ name, phone, customerId, conversationId, appointments }], truncated }
 */
const MAX_PATIENTS = 30;
const MAX_APPOINTMENTS = 300;
async function searchAppointments(q) {
  const text = String(q || "").trim().slice(0, 80);
  const digits = text.replace(/\D/g, "");
  const byPhone = digits.length >= 6;
  const words = byPhone ? [] : text.split(/\s+/).filter((w) => w.length >= 2).slice(0, 4);
  if (!byPhone && (!words.length || text.replace(/\s/g, "").length < 3)) {
    const err = new Error("Type at least 3 letters of a name, or 6 digits of a phone number");
    err.statusCode = 400;
    throw err;
  }
  const params = byPhone ? [`%${digits.slice(-9)}`] : words.map((w) => `%${w}%`);
  const match = (alias) =>
    byPhone
      ? `${alias}.mobilephonenumberclear LIKE $1`
      : words.map((_, i) => `concat_ws(' ', ${alias}.firstname, ${alias}.lastname) ILIKE $${i + 1}`).join(" AND ");
  const [files, temps] = await Promise.all([
    dok32.query(`SELECT key FROM {schema}.private_patient p WHERE ${match("p")} LIMIT ${MAX_PATIENTS}`, params),
    dok32.query(`SELECT id FROM {schema}.company_temp_patient t WHERE ${match("t")} LIMIT ${MAX_PATIENTS}`, params),
  ]);
  const keys = files.map((x) => x.key);
  const tempIds = temps.map((x) => String(x.id));
  if (!keys.length && !tempIds.length) return { q: text, patients: [], truncated: false };

  const rows = await dok32.query(
    `${SELECT_FROM}
    WHERE a.deleted IS NOT TRUE
      AND a.categoryid IS DISTINCT FROM ${BREAK_CATEGORY}
      AND (a.patientkey = ANY($1::varchar[]) OR a.companytemppatientid = ANY($2::bigint[]))
    ORDER BY a.starttime DESC
    LIMIT ${MAX_APPOINTMENTS + 1}`,
    [keys, tempIds],
  );
  const truncated = rows.length > MAX_APPOINTMENTS;
  const appointments = await shape(rows.slice(0, MAX_APPOINTMENTS), { forDay: false });
  // Grouped by person (phone, else name), most recent appointment first.
  const people = new Map();
  for (const a of appointments) {
    const k = a.phone || a.name;
    if (!people.has(k)) people.set(k, { name: a.name, phone: a.phone, customerId: a.customerId, conversationId: a.conversationId, appointments: [] });
    people.get(k).appointments.push(a);
  }
  return { q: text, patients: [...people.values()], truncated };
}

module.exports = { appointmentsOn, searchAppointments, todayInClinic, cleanName, providerInMessage, STATUS_GROUP };
