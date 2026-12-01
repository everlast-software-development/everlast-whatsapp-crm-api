// What can fill an appointment reminder template's numbered blanks ({{1}},
// {{2}}…), each worked out from one Dok32 appointment (utils/clinicAppointments.js).
// The admin picks one per blank in Automated messages.

const TZ = "Asia/Dubai";
const AR_DIGITS = (s) => s; // Western digits are clearer in Arabic WhatsApp text too ("6:30 م").

const at = (a) => new Date(a.startsAt);
const fmt = (a, opts, locale = "en-GB") => at(a).toLocaleString(locale, { timeZone: TZ, ...opts });

const REMINDER_FIELDS = {
  first_name: { label: "Patient's first name", sample: "Sara", value: (a) => (a.name || "").split(" ")[0] || "there" },
  full_name: { label: "Patient's full name", sample: "Sara Ahmed", value: (a) => a.name || "there" },
  treatment: { label: "Treatment (session)", sample: "HydraFacial", value: (a) => a.session || "your appointment" },
  date: { label: "Date (27/11/2026)", sample: "27/11/2026", value: (a) => a.date },
  day_date: { label: "Day and date (Friday 27 November)", sample: "Friday 27 November", value: (a) => fmt(a, { weekday: "long", day: "numeric", month: "long" }) },
  day_date_ar: { label: "Day and date in Arabic (الجمعة 27 نوفمبر)", sample: "الجمعة 27 نوفمبر", value: (a) => AR_DIGITS(fmt(a, { weekday: "long", day: "numeric", month: "long", numberingSystem: "latn" }, "ar-AE")) },
  time: { label: "Time (6:30 pm)", sample: "6:30 pm", value: (a) => a.time },
  time_ar: { label: "Time in Arabic (6:30 م)", sample: "6:30 م", value: (a) => a.time.replace(/\s*am$/i, " ص").replace(/\s*pm$/i, " م") },
  doctor: { label: "Doctor (as the message names them)", sample: "Dr. Mira Gad", value: (a) => a.providerInMessage || "our specialist" },
};
const REMINDER_FIELD_KEYS = Object.keys(REMINDER_FIELDS);

/** The values for a template's blanks, in order. */
const fillBlanks = (blanks, appointment) =>
  blanks.map((k) => String(REMINDER_FIELDS[k]?.value(appointment) ?? "").replace(/\s+/g, " ").trim() || "—");

module.exports = { REMINDER_FIELDS, REMINDER_FIELD_KEYS, fillBlanks };
