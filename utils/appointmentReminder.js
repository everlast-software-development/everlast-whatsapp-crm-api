// The appointment reminders: 48 hours (h48) and 24 hours (h24) before each
// appointment in Dok32, only for those marked "Confirmed - D", one per
// phone per day (utils/clinicAppointments.js decides who). Each reminder has
// its own switch, Utility template and blanks. The patient's Confirm /
// Reschedule tap comes back through the webhook (handleTap).
//
// When: a reminder is due at (start − 48h / 24h). If that moment falls in
// quiet hours (21:00–09:00), it's sent earlier — the last minute before quiet
// hours begin. The job looks every 10 minutes; a due reminder can still go up
// to 6 hours late (a restart), never later. The 24-hour one is skipped when
// the patient already answered the 48-hour one.
//
// Safety:
//   - at most one of each reminder per appointment, ever: a row is claimed
//     (SENDING) under a unique key before sending — a second run or server
//     skips it; a send cut off half-way is never retried. Only an admin's
//     Reset (reset) lets one go again, and only by hand: the job skips it;
//   - "test" mode only sends to appointments whose phone is a staff test phone;
//   - patients who opted out on the line are skipped;
//   - sending never writes to Dok32. A Confirm tap does: Confirmed - D becomes
//     Confirmed - Hr (utils/dok32.js confirmByPatient).
// Settings: AppSetting "appointmentReminder" (Automated messages page).

const prisma = require("../config/prisma");
const AppError = require("./AppError");
const numbers = require("./whatsappNumbers");
const logAudit = require("./audit");
const { getSetting } = require("./appSettings");
const { sendWhatsAppMessage } = require("./whatsappClient");
const { emitToNumber } = require("./socket");
const { botReplied, handedToTeam } = require("./followUp");
const { saveHandoffAlert, announceHandoff } = require("./handoffAlert");
const { logError } = require("./errorLog");
const { groupButtons } = require("./templateValidation");
const { fillBlanks } = require("./reminderFields");
const { isQuietHours } = require("./quietHours");

const TZ = "Asia/Dubai";
const KINDS = { h48: { hours: 48, label: "48 hours before" }, h24: { hours: 24, label: "24 hours before" } };
const LATE_MS = 6 * 60 * 60 * 1000; // a due reminder still goes this late (after a restart), not later
const TICK_MS = 10 * 60 * 1000;
const PAYLOAD_RE = /^reminder:(\d+):(confirm|reschedule)$/;

// The settings: one template and its blanks for both reminders (each saved
// before that had its own: the 24-hour one's, else the 48-hour one's, is used).
function conf() {
  const s = { ...(getSetting("appointmentReminder") || {}) };
  if (!s.templateId) {
    const legacy = [s.h24, s.h48].find((k) => k && k.templateId);
    if (legacy) {
      s.templateId = legacy.templateId;
      if (!(s.blanks || []).length) s.blanks = legacy.blanks || [];
    }
  }
  s.blanks = s.blanks || [];
  s.h48 = { enabled: s.h48?.enabled === true };
  s.h24 = { enabled: s.h24?.enabled === true };
  return s;
}
const dayInClinic = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: TZ });
function addDays(day, n) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const tomorrowInClinic = () => addDays(dayInClinic(), 1);
const digitsOf = (phone) => String(phone || "").replace(/\D/g, "");
const numberedBlanks = (text) => {
  const nums = [...String(text || "").matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1]));
  return nums.length ? Math.max(...nums) : 0;
};
const fillBody = (body, values) => String(body || "").replace(/\{\{\s*(\d+)\s*\}\}/g, (m, n) => values[Number(n) - 1] ?? m);
const isUtility = (t) => (t.metaCategory ? t.metaCategory === "UTILITY" : ["UTILITY", "GENERAL"].includes(t.category));

// An admin reset it (reset): it may be sent once more, by hand.
const RESET = "RESET";
const UNSENT = { response: null, respondedAt: null, deliveryStatus: null, whatsappMessageId: null };

/** When reminder `kind` for an appointment starting at `start` is due (quiet hours moved earlier). */
function dueAt(start, kind) {
  let due = new Date(new Date(start).getTime() - KINDS[kind].hours * 60 * 60 * 1000);
  // Step back to the last minute before quiet hours (at most a day).
  for (let i = 0; i < 24 * 4 && isQuietHours(due); i++) due = new Date(due.getTime() - 15 * 60 * 1000);
  return due;
}

// The template and line for `kind`, checked: approved, Utility, on the line's
// WhatsApp account, every numbered blank given a meaning.
async function loadSetup(cfg, kind) {
  if (!cfg.templateId || !cfg.numberId) throw new AppError(`Choose the line and the reminder template first (needed for "${KINDS[kind].label}")`, 400);
  const [template, number] = await Promise.all([prisma.template.findUnique({ where: { id: cfg.templateId } }), numbers.getById(cfg.numberId)]);
  if (!number) throw new AppError("That WhatsApp line no longer exists", 400);
  if (!template || !template.isActive) throw new AppError("The reminder template no longer exists", 400);
  if (template.approvalStatus !== "APPROVED" || !template.metaTemplateName) throw new AppError(`"${template.name}" isn't approved by Meta (yet)`, 400);
  if (!isUtility(template)) throw new AppError(`"${template.name}" isn't a Utility template: reminders must be Utility`, 400);
  numbers.assertTemplateUsable(template, number);
  const need = numberedBlanks(template.body);
  if (cfg.blanks.length < need) throw new AppError(`Say what fills each blank of "${template.name}": it has ${need}, ${cfg.blanks.length} are set`, 400);
  return { template, number };
}

// Who'd get reminder `kind` for the appointments on `date`, when, and who is
// left out and why. No sending.
async function plan(date, kind, cfg = conf()) {
  const { appointmentsOn } = require("./clinicAppointments");
  const day = await appointmentsOn(date);
  const testPhones = new Set((getSetting("testPhones")?.phones || []).map(digitsOf));
  const ids = day.appointments.map((a) => a.id);
  const existing = ids.length
    ? await prisma.appointmentReminder.findMany({ where: { appointmentId: { in: ids } }, select: { id: true, appointmentId: true, appointmentAt: true, kind: true, status: true, response: true } })
    : [];
  const key = (a) => `${a.id}|${new Date(a.startsAt).toISOString()}`;
  const mine = new Map(existing.filter((r) => r.kind === kind).map((r) => [`${r.appointmentId}|${r.appointmentAt.toISOString()}`, r]));
  const answered = new Set(existing.filter((r) => r.response).map((r) => `${r.appointmentId}|${r.appointmentAt.toISOString()}`));
  const rows = day.appointments.map((a) => {
    let skip = a.willBeSent ? null : a.whyNot;
    if (!skip && cfg.mode === "test" && !testPhones.has(digitsOf(a.phone))) skip = "Test mode: not a staff test phone";
    if (!skip && answered.has(key(a))) skip = "Already answered an earlier reminder";
    const row = mine.get(key(a));
    const already = row && row.status !== RESET ? row.status : null;
    if (already) skip = `Reminder already ${already.toLowerCase()}`; // the one reason a person can't override
    else if (row) skip = "Reset: goes only when someone sends it"; // never by the job
    return { appointment: a, values: cfg.blanks.length ? fillBlanks(cfg.blanks, a) : [], send: !skip, skip, already, reminderId: row?.id ?? null, dueAt: dueAt(a.startsAt, kind) };
  });
  return { date, kind, mode: cfg.mode, rows, toSend: rows.filter((r) => r.send).length };
}

/**
 * Send reminder `kind` for the given plan rows. Returns the counts.
 * @param opts.appointmentId  only this appointment — a person testing on one
 *   row: sent whatever its Dok32 status or the test mode, but still never
 *   twice, never without a phone, never to an opted-out patient.
 * @param opts.due  the scheduled path: only rows whose time has come.
 */
async function run({ date = tomorrowInClinic(), kind = "h24", trigger = "schedule", actor = null, appointmentId = null, due = false, now = new Date() } = {}) {
  if (!KINDS[kind]) throw new AppError("Unknown reminder", 400);
  const cfg = conf();
  const { template, number } = await loadSetup(cfg, kind);
  const credentials = await numbers.getCredentials(number.id);
  const p = await plan(date, kind, cfg);
  if (appointmentId) {
    const row = p.rows.find((r) => r.appointment.id === String(appointmentId));
    if (!row) throw new AppError("That appointment isn't on this day", 404);
    if (!row.appointment.phone) throw new AppError("That appointment has no phone number", 400);
    if (row.already) throw new AppError(`This appointment's "${KINDS[kind].label}" reminder was already ${row.already.toLowerCase()}: each appointment gets one at most`, 409);
    p.rows = [{ ...row, send: true, skip: null }];
  } else if (due) {
    // Only what's due now: its moment has come, it isn't more than LATE_MS late, the appointment is still ahead.
    p.rows = p.rows.filter((r) => r.send && r.dueAt <= now && now - r.dueAt <= LATE_MS && new Date(r.appointment.startsAt) > now);
  }
  const result = { date, kind, mode: appointmentId ? "single" : cfg.mode, sent: 0, failed: 0, skipped: 0, considered: p.rows.length };

  // Quick replies in the order Meta approved them: 1st = Confirm, 2nd = Reschedule.
  const ordered = groupButtons(Array.isArray(template.buttons) ? template.buttons : []);
  const qrIndexes = ordered.map((b, i) => ((b.type || "QUICK_REPLY") === "QUICK_REPLY" ? i : -1)).filter((i) => i >= 0);

  for (const row of p.rows) {
    if (!row.send) continue;
    const a = row.appointment;
    const phone = digitsOf(a.phone);
    const appointmentAt = new Date(a.startsAt);
    try {
      let customer = await prisma.customer.findFirst({ where: { phone: { in: [phone, `+${phone}`] } } });
      if (!customer) customer = await prisma.customer.create({ data: { phone, name: a.name || null } });
      const optedOut = customer.optedOut || (await prisma.customerOptOut.count({ where: { customerId: customer.id, whatsappNumberId: number.id } })) > 0;

      // Claim it: the unique key lets exactly one run send this reminder.
      let reminder;
      const data = {
        customerId: customer.id, whatsappNumberId: number.id, phone,
        status: optedOut ? "SKIPPED" : "SENDING", error: optedOut ? "Opted out on this line" : null,
        details: { name: a.name, treatment: a.session, date: a.date, time: a.time, provider: a.provider, dok32Status: a.status, values: row.values },
        test: !appointmentId && cfg.mode === "test",
      };
      try {
        reminder = await prisma.appointmentReminder.create({ data: { appointmentId: a.id, appointmentAt, kind, ...data } });
      } catch (err) {
        if (err.code !== "P2002") throw err;
        // There is one already. A person may send it again after a Reset (exactly
        // one click gets it); otherwise another run has it.
        if (!appointmentId) continue;
        const { count } = await prisma.appointmentReminder.updateMany({
          where: { appointmentId: a.id, appointmentAt, kind, status: RESET },
          data: { ...data, ...UNSENT, createdAt: new Date() },
        });
        if (!count) continue;
        reminder = await prisma.appointmentReminder.findUnique({ where: { appointmentId_appointmentAt_kind: { appointmentId: a.id, appointmentAt, kind } } });
      }
      if (optedOut) { result.skipped++; continue; }

      // Not added to the inbox: no chat is made and nothing is saved in one.
      // The patient's existing chat (if any) is only linked, for the history.
      const conversation = await prisma.conversation.findUnique({
        where: { customerId_whatsappNumberId: { customerId: customer.id, whatsappNumberId: number.id } },
        select: { id: true },
      });
      const body = fillBody(template.body, row.values);
      const buttonParams = qrIndexes.slice(0, 2).map((index, i) => ({
        type: "button", sub_type: "quick_reply", index: String(index),
        parameters: [{ type: "payload", payload: `reminder:${reminder.id}:${i === 0 ? "confirm" : "reschedule"}` }],
      }));
      try {
        const { whatsappMessageId } = await sendWhatsAppMessage({
          number: credentials, to: phone, content: body, messageType: "TEMPLATE",
          templateName: template.metaTemplateName, language: template.language,
          templateVariables: row.values, buttonParams,
          headerType: template.headerType, headerMediaUrl: template.headerMediaUrl || null,
        });
        // Delivery reports for it come back to this record (recordDelivery).
        await prisma.appointmentReminder.update({
          where: { id: reminder.id },
          data: { status: "SENT", whatsappMessageId: whatsappMessageId || null, deliveryStatus: "SENT", conversationId: conversation?.id ?? null },
        });
        result.sent++;
      } catch (err) {
        const meta = err.response?.data?.error;
        const why = meta ? `Meta error ${meta.code}: ${meta.error_user_msg || meta.message}` : err.message;
        await prisma.appointmentReminder.update({
          where: { id: reminder.id },
          data: { status: "FAILED", deliveryStatus: "FAILED", error: String(why).slice(0, 500), conversationId: conversation?.id ?? null },
        });
        result.failed++;
      }
      await new Promise((r) => setTimeout(r, 250)); // gentle on Meta
    } catch (err) {
      console.error(`[Reminder] appointment ${a.id} (${kind}) failed:`, err.message);
      result.failed++;
    }
  }

  if (result.considered || trigger !== "schedule") {
    logAudit({ action: "appointment_reminder.run", actor, targetType: "automation", targetId: 0, details: { trigger, ...result } });
  }
  return result;
}

// ── Reset: an admin lets one reminder be sent again ──
// Sends nothing. The row stays (its buttons keep working) but no longer counts
// as sent or answered; only a person can send it again, never the job. What it
// was is kept in the audit log.
const SENDING_MS = 10 * 60 * 1000; // a send still under way can't be reset
async function reset(id, actor = null) {
  const r = await prisma.appointmentReminder.findUnique({ where: { id } });
  if (!r) throw new AppError("That reminder no longer exists", 404);
  const { reschedule, dok32, reply, ...details } = r.details || {};
  const { count } = await prisma.appointmentReminder.updateMany({
    where: { id, OR: [{ status: { in: ["SENT", "FAILED", "SKIPPED"] } }, { status: "SENDING", updatedAt: { lt: new Date(Date.now() - SENDING_MS) } }] },
    data: { ...UNSENT, status: RESET, error: null, details },
  });
  if (!count) throw new AppError(r.status === RESET ? "This reminder was already reset" : "This reminder is being sent right now. Try again in 10 minutes.", 409);
  logAudit({
    action: "appointment_reminder.reset", actor, targetType: "automation", targetId: id,
    details: { appointmentId: r.appointmentId, kind: r.kind, sentAt: r.createdAt, status: r.status, deliveryStatus: r.deliveryStatus, whatsappMessageId: r.whatsappMessageId, response: r.response, dok32 },
  });
  return { id, status: RESET };
}

// ── The job: every 10 minutes, what's due for each switched-on reminder ──
let running = false;
let lastErrorAt = 0;
async function tick(now = new Date()) {
  const cfg = conf();
  const kinds = Object.keys(KINDS).filter((k) => cfg[k]?.enabled);
  if (!kinds.length || running || isQuietHours(now)) return [];
  running = true;
  const results = [];
  try {
    // Appointments up to ~3 days ahead cover a 48-hour reminder moved before quiet hours.
    const today = dayInClinic(now);
    for (const kind of kinds) {
      for (const date of [0, 1, 2, 3].map((n) => addDays(today, n))) {
        const r = await run({ date, kind, due: true, now, trigger: "schedule" });
        if (r.considered) results.push(r);
      }
    }
    if (results.length) console.log("[Reminder]", JSON.stringify(results));
  } catch (err) {
    // Dok32 down, template unapproved…: next round tries again; say so once an hour.
    if (Date.now() - lastErrorAt > 60 * 60 * 1000) {
      lastErrorAt = Date.now();
      console.error("[Reminder] run failed:", err.message);
      logError({ source: "reminder", message: `The appointment reminders couldn't go out: ${err.message}`, error: err });
    }
  } finally {
    running = false;
  }
  return results;
}
function startReminderJob() {
  setInterval(() => {
    tick().catch(() => {});
    // Whoever stopped halfway through choosing a new time goes to an agent.
    require("./reschedule").closeIdle().catch((err) => console.error("[Reschedule] idle check failed:", err.message));
  }, TICK_MS).unref?.();
}

// ── The patient's tap ──
/**
 * A tap on Confirm / Reschedule of a reminder. Returns true when handled (the
 * webhook then leaves the message alone: no flow, AI or assignment).
 */
async function handleTap({ number, conversation, customer, buttonPayload }) {
  const m = PAYLOAD_RE.exec(String(buttonPayload || ""));
  if (!m) return false;
  const reminder = await prisma.appointmentReminder.findUnique({ where: { id: Number(m[1]) } });
  if (!reminder || reminder.customerId !== customer.id) return false;
  const action = m[2] === "confirm" ? "CONFIRMED" : "RESCHEDULE";
  const reschedule = require("./reschedule");
  const again = reminder.response === action;
  // A second tap on the same button: already answered (still choosing a new time: asked again).
  if (again && !(action === "RESCHEDULE" && reminder.details?.reschedule?.open)) return true;
  await prisma.appointmentReminder.update({ where: { id: reminder.id }, data: { response: action, respondedAt: new Date(), conversationId: conversation.id } });

  if (action === "CONFIRMED") {
    await reschedule.stop(reminder);
    const d = await sendReply({ number, conversation, customer, reminder }, conf().confirmReply);
    await botReplied(conversation.id); // answered: nobody needs to reply
    // Nothing for an agent to do: the tap doesn't count as unread work.
    await prisma.conversation.update({ where: { id: conversation.id }, data: { unreadCount: 0 } }).catch(() => {});
    // In Dok32 it becomes "Confirmed - Hr" (utils/dok32.js confirmByPatient).
    let dok32Result;
    try {
      dok32Result = await require("./dok32").confirmByPatient(reminder.appointmentId, reminder.appointmentAt);
    } catch (err) {
      dok32Result = { changed: false, reason: `couldn't reach Dok32: ${err.message}` };
      logError({ source: "reminder", message: `A patient confirmed on WhatsApp, but Dok32 couldn't be updated (appointment ${reminder.appointmentId}): ${err.message}`, error: err });
    }
    await prisma.appointmentReminder
      .update({ where: { id: reminder.id }, data: { details: { ...d, dok32: { ...dok32Result, at: new Date().toISOString() } } } })
      .catch(() => {});
  } else if (!(await reschedule.start({ number, conversation, customer }, reminder))) {
    // The patient can't choose a new time themselves: an agent finds one.
    await passToAgent({ number, conversation, customer, reminder });
  }
  emitToNumber(number.id, "conversation.updated", { conversationId: conversation.id });
  if (!again) logAudit({ action: "appointment_reminder.answered", actor: null, targetType: "conversation", targetId: conversation.id, details: { reminderId: reminder.id, appointmentId: reminder.appointmentId, kind: reminder.kind, response: action } });
  return true;
}

// The automatic reply to a tap goes out but isn't added to the chat; whether it
// went is kept on the reminder. Returns the reminder's details with it.
async function sendReply({ number, conversation, customer, reminder }, text) {
  let reply;
  try {
    const credentials = await numbers.getCredentials(number.id);
    await sendWhatsAppMessage({ number: credentials, to: digitsOf(customer.phone), content: text, messageType: "TEXT" });
    reply = { sent: true, at: new Date().toISOString() };
  } catch (err) {
    const meta = err.response?.data?.error;
    reply = { sent: false, error: String(meta?.message || err.message).slice(0, 300) };
    console.error("[Reminder] reply failed:", reply.error);
  }
  reminder.details = { ...(reminder.details || {}), reply };
  await prisma.appointmentReminder.update({ where: { id: reminder.id }, data: { details: reminder.details } }).catch(() => {});
  return reminder.details;
}

/**
 * A person must find the new time: a note, and an online agent (the chat's
 * owner, when it has one). `reason`: why the patient couldn't do it themselves
 * (utils/reschedule.js). `reply: false` sends the patient nothing.
 */
async function passToAgent({ number, conversation, customer, reminder, reason = null, reply = true }) {
  if (reply) await sendReply({ number, conversation, customer, reminder }, conf().rescheduleReply);
  const d = reminder.details || {};
  const what = [d.treatment, d.date && `on ${d.date}`, d.time && `at ${d.time}`].filter(Boolean).join(" ");
  await handedToTeam(conversation.id);
  const note = `Asked to reschedule ${what || "their appointment"} (appointment reminder).${reason ? ` To do by hand: ${reason}.` : ""}`;
  const at = await saveHandoffAlert(conversation.id, { flowName: "Appointment reminder", interest: note });
  await prisma.conversationNote.create({ data: { conversationId: conversation.id, authorId: null, body: note } }).catch(() => {});
  await require("./autoAssign").autoAssign(conversation.id, { reason: "Reschedule request", notify: false });
  const owned = await prisma.conversation.findUnique({ where: { id: conversation.id }, select: { assignedAgent: { select: { id: true, username: true, status: true } } } });
  await announceHandoff(number.id, {
    conversationId: conversation.id, customerName: customer.name || null, customerPhone: customer.phone,
    flowName: "Appointment reminder", interest: note, at,
  }, owned?.assignedAgent);
  emitToNumber(number.id, "conversation.updated", { conversationId: conversation.id });
}

// ── Delivery reports ──
// The reminder isn't saved in a chat, so Meta's sent / delivered / read /
// failed reports are matched by its message id here (webhook). Never goes
// backwards (a late "delivered" after "read"); "failed" always wins.
const DELIVERY_RANK = { SENT: 1, DELIVERED: 2, READ: 3 };
async function recordDelivery(whatsappMessageId, mapped, errors) {
  if (!whatsappMessageId) return false;
  const r = await prisma.appointmentReminder.findFirst({ where: { whatsappMessageId }, select: { id: true, deliveryStatus: true } });
  if (!r) return false;
  const goesBack = mapped !== "FAILED" && (DELIVERY_RANK[r.deliveryStatus] ?? 0) > (DELIVERY_RANK[mapped] ?? 0);
  if (goesBack) return true;
  const e = Array.isArray(errors) && errors[0];
  await prisma.appointmentReminder.update({
    where: { id: r.id },
    data: {
      deliveryStatus: mapped,
      ...(mapped === "FAILED" ? { status: "FAILED", error: `Meta error ${e?.code ?? "?"}: ${e?.title || e?.message || "not delivered"}`.slice(0, 500) } : {}),
    },
  });
  return true;
}

module.exports = { KINDS, run, reset, plan, recordDelivery, tick, dueAt, startReminderJob, handleTap, passToAgent, loadSetup, numberedBlanks, fillBody, isUtility, tomorrowInClinic, conf };
