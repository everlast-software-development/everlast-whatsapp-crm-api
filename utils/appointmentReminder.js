// The appointment reminder: every day at the set time (Dubai), tomorrow's
// appointments from Dok32 get the reminder template — those still Unconfirmed
// or No answer, one per phone (utils/clinicAppointments.js decides who). The
// patient's Confirm / Reschedule tap comes back through the webhook (handleTap).
//
// Safety:
//   - at most one reminder per appointment, ever: a row is claimed (SENDING)
//     before the send, under a unique key — a second run, or a second server,
//     skips it; a send cut off half-way is never retried (FAILED, not resent);
//   - "test" mode only sends to appointments whose phone is a staff test phone
//     (Settings → Campaign safety), so it can be tried on a dummy appointment;
//   - patients who opted out on the line are skipped;
//   - nothing is written to Dok32.
// Settings: AppSetting "appointmentReminder" (Automated messages page).

const prisma = require("../config/prisma");
const AppError = require("./AppError");
const numbers = require("./whatsappNumbers");
const logAudit = require("./audit");
const { getSetting, saveSetting } = require("./appSettings");
const { sendWhatsAppMessage } = require("./whatsappClient");
const { emitToNumber, emitToNumberStaff } = require("./socket");
const { botReplied, handedToTeam } = require("./followUp");
const { logError } = require("./errorLog");
const { groupButtons } = require("./templateValidation");
const { fillBlanks } = require("./reminderFields");

const TZ = "Asia/Dubai";
const LATEST_SEND = "20:00"; // never start a day's reminders later than this
const PAYLOAD_RE = /^reminder:(\d+):(confirm|reschedule)$/;

const conf = () => getSetting("appointmentReminder");
const todayInClinic = () => new Date().toLocaleDateString("en-CA", { timeZone: TZ });
const nowHHMM = () => new Date().toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
function tomorrowInClinic() {
  const d = new Date(`${todayInClinic()}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
const digitsOf = (phone) => String(phone || "").replace(/\D/g, "");
const numberedBlanks = (text) => {
  const nums = [...String(text || "").matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1]));
  return nums.length ? Math.max(...nums) : 0;
};
const fillBody = (body, values) => String(body || "").replace(/\{\{\s*(\d+)\s*\}\}/g, (m, n) => values[Number(n) - 1] ?? m);

// The template and line, checked: approved, on the line's WhatsApp account,
// and every numbered blank given a meaning.
async function loadSetup(cfg) {
  if (!cfg.templateId || !cfg.numberId) throw new AppError("Choose the line and the template first", 400);
  const [template, number] = await Promise.all([
    prisma.template.findUnique({ where: { id: cfg.templateId } }),
    numbers.getById(cfg.numberId),
  ]);
  if (!number) throw new AppError("That WhatsApp line no longer exists", 400);
  if (!template || !template.isActive) throw new AppError("The reminder template no longer exists", 400);
  if (template.approvalStatus !== "APPROVED" || !template.metaTemplateName) throw new AppError(`"${template.name}" isn't approved by Meta (yet)`, 400);
  numbers.assertTemplateUsable(template, number);
  const need = numberedBlanks(template.body);
  if (cfg.blanks.length < need) throw new AppError(`Say what fills each blank: the template has ${need}, ${cfg.blanks.length} are set`, 400);
  return { template, number };
}

// Who'd get tomorrow's reminder (or `date`'s): the appointments, their values,
// and who is left out and why. No sending.
async function plan(date, cfg = conf()) {
  const { appointmentsOn } = require("./clinicAppointments");
  const day = await appointmentsOn(date);
  const testPhones = new Set((getSetting("testPhones")?.phones || []).map(digitsOf));
  const ids = day.appointments.map((a) => a.id);
  const existing = ids.length
    ? await prisma.appointmentReminder.findMany({ where: { appointmentId: { in: ids } }, select: { appointmentId: true, appointmentAt: true, status: true } })
    : [];
  const done = new Map(existing.map((r) => [`${r.appointmentId}|${r.appointmentAt.toISOString()}`, r.status]));
  const rows = day.appointments.map((a) => {
    let skip = a.willBeSent ? null : a.whyNot;
    if (!skip && cfg.mode === "test" && !testPhones.has(digitsOf(a.phone))) skip = "Test mode: not a staff test phone";
    const prev = done.get(`${a.id}|${new Date(a.startsAt).toISOString()}`);
    // Already reminded wins over every other reason: it's the one a person can't override.
    if (prev) skip = `Reminder already ${prev.toLowerCase()}`;
    return { appointment: a, values: cfg.blanks.length ? fillBlanks(cfg.blanks, a) : [], send: !skip, skip, already: prev || null };
  });
  return { date, mode: cfg.mode, rows, toSend: rows.filter((r) => r.send).length };
}

/**
 * Send the reminders for `date` (default tomorrow). Returns the counts.
 * @param opts.trigger "schedule" | "manual" | "single" (for the audit log)
 * @param opts.appointmentId  only this appointment — picked by a person to
 *   test on one row: sent whatever its Dok32 status or the test mode, but
 *   still never twice, never without a phone, never to an opted-out patient.
 */
async function run({ date = tomorrowInClinic(), trigger = "schedule", actor = null, appointmentId = null } = {}) {
  const cfg = conf();
  const { template, number } = await loadSetup(cfg);
  const credentials = await numbers.getCredentials(number.id);
  const p = await plan(date, cfg);
  if (appointmentId) {
    const row = p.rows.find((r) => r.appointment.id === String(appointmentId));
    if (!row) throw new AppError("That appointment isn't on this day", 404);
    if (!row.appointment.phone) throw new AppError("That appointment has no phone number", 400);
    if (row.already) throw new AppError(`This appointment's reminder was already ${row.already.toLowerCase()}: each appointment gets one at most`, 409);
    p.rows = [{ ...row, send: true, skip: null }];
  }
  const result = { date, mode: appointmentId ? "single" : cfg.mode, sent: 0, failed: 0, skipped: 0, considered: p.rows.length };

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

      // Claim it: the unique key lets exactly one run send this appointment's reminder.
      let reminder;
      try {
        reminder = await prisma.appointmentReminder.create({
          data: {
            appointmentId: a.id, appointmentAt, customerId: customer.id, whatsappNumberId: number.id, phone,
            status: optedOut ? "SKIPPED" : "SENDING", error: optedOut ? "Opted out on this line" : null,
            details: { name: a.name, treatment: a.session, date: a.date, time: a.time, provider: a.provider, dok32Status: a.status, values: row.values },
            test: cfg.mode === "test",
          },
        });
      } catch (err) {
        if (err.code === "P2002") continue; // another run has it
        throw err;
      }
      if (optedOut) { result.skipped++; continue; }

      const conversation = await prisma.conversation.upsert({
        where: { customerId_whatsappNumberId: { customerId: customer.id, whatsappNumberId: number.id } },
        update: {},
        create: { customerId: customer.id, whatsappNumberId: number.id },
      });
      const body = fillBody(template.body, row.values);
      const buttonParams = qrIndexes.slice(0, 2).map((index, k) => ({
        type: "button", sub_type: "quick_reply", index: String(index),
        parameters: [{ type: "payload", payload: `reminder:${reminder.id}:${k === 0 ? "confirm" : "reschedule"}` }],
      }));
      const content = JSON.stringify({ headerType: template.headerType, header: template.header || undefined, headerMediaUrl: template.headerMediaUrl || undefined, body, footer: template.footer || undefined, buttons: ordered.length ? ordered : undefined });
      let message = await prisma.message.create({
        data: { conversationId: conversation.id, senderType: "BOT", senderId: null, origin: "REMINDER", content, messageType: "TEMPLATE", status: "PENDING" },
      });
      try {
        const { whatsappMessageId } = await sendWhatsAppMessage({
          number: credentials, to: phone, content: body, messageType: "TEMPLATE",
          templateName: template.metaTemplateName, language: template.language,
          templateVariables: row.values, buttonParams,
          headerType: template.headerType, headerMediaUrl: template.headerMediaUrl || null,
        });
        message = await prisma.message.update({ where: { id: message.id }, data: { whatsappMessageId, status: "SENT" } });
        await prisma.appointmentReminder.update({ where: { id: reminder.id }, data: { status: "SENT", messageId: message.id, conversationId: conversation.id } });
        result.sent++;
      } catch (err) {
        const meta = err.response?.data?.error;
        const why = meta ? `Meta error ${meta.code}: ${meta.error_user_msg || meta.message}` : err.message;
        message = await prisma.message.update({ where: { id: message.id }, data: { status: "FAILED", errorCode: Number(meta?.code) || null, errorTitle: String(why).slice(0, 500) } });
        await prisma.appointmentReminder.update({ where: { id: reminder.id }, data: { status: "FAILED", error: String(why).slice(0, 500), messageId: message.id, conversationId: conversation.id } });
        result.failed++;
      }
      await prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessage: body.slice(0, 200), lastMessageAt: new Date(), lastSenderType: "BOT" } });
      emitToNumber(number.id, "message.created", { message, conversationId: conversation.id });
      emitToNumber(number.id, "conversation.updated", { conversationId: conversation.id });
      await new Promise((r) => setTimeout(r, 250)); // gentle on Meta
    } catch (err) {
      console.error(`[Reminder] appointment ${a.id} failed:`, err.message);
      result.failed++;
    }
  }

  logAudit({ action: "appointment_reminder.run", actor, targetType: "automation", targetId: 0, details: { trigger, ...result } });
  return result;
}

// ── The daily job ──
let running = false;
let lastErrorAt = 0;
async function tick() {
  const cfg = conf();
  if (!cfg.enabled || running) return;
  const today = todayInClinic();
  const now = nowHHMM();
  if (cfg.lastRunDay === today || now < cfg.sendAt || now > LATEST_SEND) return;
  running = true;
  try {
    const result = await run({ trigger: "schedule" });
    await saveSetting("appointmentReminder", { lastRunDay: today }, null);
    console.log("[Reminder] daily run:", JSON.stringify(result));
  } catch (err) {
    // Dok32 down, template unapproved…: try again next minute; say so once an hour.
    if (Date.now() - lastErrorAt > 60 * 60 * 1000) {
      lastErrorAt = Date.now();
      console.error("[Reminder] daily run failed:", err.message);
      logError({ source: "reminder", message: `The appointment reminders couldn't go out: ${err.message}`, error: err });
    }
  } finally {
    running = false;
  }
}
function startReminderJob() {
  setInterval(() => tick().catch(() => {}), 60 * 1000).unref?.();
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
  if (reminder.response === action) return true; // a second tap on the same button: already answered
  await prisma.appointmentReminder.update({ where: { id: reminder.id }, data: { response: action, respondedAt: new Date() } });

  const cfg = conf();
  const text = action === "CONFIRMED" ? cfg.confirmReply : cfg.rescheduleReply;
  try {
    const credentials = await numbers.getCredentials(number.id);
    let message = await prisma.message.create({
      data: { conversationId: conversation.id, senderType: "BOT", senderId: null, origin: "REMINDER", content: text, messageType: "TEXT", status: "PENDING" },
    });
    try {
      const { whatsappMessageId } = await sendWhatsAppMessage({ number: credentials, to: digitsOf(customer.phone), content: text, messageType: "TEXT" });
      message = await prisma.message.update({ where: { id: message.id }, data: { whatsappMessageId, status: "SENT" } });
    } catch (err) {
      const meta = err.response?.data?.error;
      message = await prisma.message.update({ where: { id: message.id }, data: { status: "FAILED", errorCode: Number(meta?.code) || null, errorTitle: (meta?.message || err.message).slice(0, 500) } });
    }
    await prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessage: text.slice(0, 200), lastMessageAt: new Date(), lastSenderType: "BOT" } });
    emitToNumber(number.id, "message.created", { message, conversationId: conversation.id });
  } catch (err) {
    console.error("[Reminder] reply failed:", err.message);
  }

  const d = reminder.details || {};
  const what = [d.treatment, d.date && `on ${d.date}`, d.time && `at ${d.time}`].filter(Boolean).join(" ");
  if (action === "CONFIRMED") {
    await botReplied(conversation.id); // answered: nobody needs to reply
  } else {
    // A person must find a new time: waiting, a note, and an agent.
    await handedToTeam(conversation.id);
    const note = `Asked to reschedule ${what || "their appointment"} (appointment reminder).`;
    await prisma.conversationNote.create({ data: { conversationId: conversation.id, authorId: null, body: note } }).catch(() => {});
    const agent = await require("./autoAssign").autoAssign(conversation.id, { reason: "Reschedule request", note });
    if (!agent) {
      emitToNumberStaff(number.id, "flow.handoff", {
        conversationId: conversation.id, customerName: customer.name || null, customerPhone: customer.phone,
        agentId: null, agentUsername: null, flowName: "Appointment reminder", interest: note, at: new Date().toISOString(),
      });
    }
  }
  emitToNumber(number.id, "conversation.updated", { conversationId: conversation.id });
  logAudit({ action: "appointment_reminder.answered", actor: null, targetType: "conversation", targetId: conversation.id, details: { reminderId: reminder.id, appointmentId: reminder.appointmentId, response: action } });
  return true;
}

module.exports = { run, plan, tick, startReminderJob, handleTap, loadSetup, numberedBlanks, fillBody, tomorrowInClinic, todayInClinic };
