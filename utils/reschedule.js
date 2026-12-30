// SWITCHED OFF: no appointment may be moved by the CRM (dok32.canMove), so every
// Reschedule goes to an agent.
//
// The chat after a patient taps Reschedule on an appointment reminder: they
// choose a new day and time, the CRM checks Dok32 has room for that
// appointment's own length (utils/clinicSlots.js), they confirm, and it is
// moved in Dok32 (utils/dok32.js moveAppointment). No AI: they tap from lists,
// or type ONE format, DD/MM/YYYY HH:MM.
//
//   Reschedule → days → times → "Move it?" → Yes → checked once more, moved
//
// It goes to an agent, as every Reschedule did before, when: the appointment
// may not be moved by the CRM (dok32.canMove), Dok32 can't be reached or has no
// room, the patient has other appointments that day, asks for the team, gets
// the format wrong twice, or stops answering for an hour.
//
// Where the chat is lives on the reminder: details.reschedule = { open, step:
// day | time | confirm | moving, tries, turns, date, time, startedAt, lastAt,
// from, movedTo?, ended? }. Taps carry what they mean in their id
// (resched:<reminder id>:d.<date> | t.<date>.<time> | y.<date>.<time> | days | team).

const prisma = require("../config/prisma");
const slots = require("./clinicSlots");
const dok32 = require("./dok32");
const logAudit = require("./audit");
const { logError } = require("./errorLog");

const TAP_RE = /^resched:(\d+):(days|team|d\.\d{4}-\d{2}-\d{2}|[ty]\.\d{4}-\d{2}-\d{2}\.\d{2}:\d{2})$/;
const LIST_ROWS = 10; // WhatsApp's limit
const MAX_TRIES = 2; // answers in the wrong format before an agent takes over
const MAX_TURNS = 15; // bot messages in one reschedule before an agent takes over
const IDLE_MS = 60 * 60 * 1000;
// Dok32 statuses that mean the visit already started or is over.
const STARTED = ["arrived", "done", "cancelled"];

const AR_DAYS = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
const EN_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const weekday = (day) => new Date(`${day}T00:00:00Z`).getUTCDay();
const when = (day, time) => `${slots.showDate(day)} ${time}`;
const twelve = (time) => { const [h, m] = time.split(":").map(Number); return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`; };

// What's said before the list when an answer couldn't be used.
const WHY = {
  FORMAT: (x) => [`Please write the day and time exactly like this: ${x}`, `يرجى كتابة اليوم والوقت بهذا الشكل تماماً: ${x}`],
  NO_SUCH_DATE: (x) => [`That date or time doesn't exist. Please write it like this: ${x}`, `هذا التاريخ أو الوقت غير صحيح. يرجى كتابته بهذا الشكل: ${x}`],
  PAST: () => ["That time has already passed.", "هذا الموعد قد مضى."],
  TOO_FAR: () => [`We can only book up to ${slots.HORIZON_DAYS} days ahead.`, `يمكننا الحجز خلال ${slots.HORIZON_DAYS} يوماً القادمة فقط.`],
  CLOSED: () => ["There are no appointments on that day.", "لا توجد مواعيد في هذا اليوم."],
  NOT_SCHEDULED: () => ["That day isn't open for booking yet.", "لم يُفتح الحجز لهذا اليوم بعد."],
  FULL: () => ["That day is fully booked.", "هذا اليوم محجوز بالكامل."],
  NOT_FREE: () => ["That time isn't available.", "هذا الوقت غير متاح."],
  TAKEN: () => ["Sorry, that time was just taken.", "عذراً، تم حجز هذا الوقت للتو."],
};
const both = (en, ar) => `${en}\n\n${ar}`;

// ── State ──
const stateOf = (reminder) => reminder.details?.reschedule || null;
async function save(reminder, patch) {
  const fresh = await prisma.appointmentReminder.findUnique({ where: { id: reminder.id }, select: { details: true } });
  const details = { ...(fresh?.details || {}), reschedule: { ...(fresh?.details?.reschedule || {}), ...patch, lastAt: new Date().toISOString() } };
  await prisma.appointmentReminder.update({ where: { id: reminder.id }, data: { details } });
  reminder.details = details;
}

// ── What the patient sees ──
const tap = (reminder, what) => `resched:${reminder.id}:${what}`;
async function say(ctx, reminder, message) {
  await require("./flowEngine").sendBot({ conversation: ctx.conversation, customer: ctx.customer, numberId: ctx.number.id }, message);
  await save(reminder, { turns: (stateOf(reminder)?.turns || 0) + 1 });
}

const teamRow = (reminder) => ({ id: tap(reminder, "team"), title: "Our team · فريقنا", description: "Talk to a person · التحدث مع موظف" });

async function askDay(ctx, reminder, appt, why) {
  const days = await slots.openDays(appt, { count: LIST_ROWS - 1 });
  if (!days.length) return toTeam(ctx, reminder, "no free time in the next 30 days");
  const example = when(days[0].date, days[0].slots[0]);
  const [en, ar] = why ? WHY[why](example) : ["", ""];
  const lead = (line) => (line ? `${line}\n` : "");
  const type = why === "FORMAT" || why === "NO_SUCH_DATE" ? ["Or pick a day below.", "أو اختر يوماً من القائمة."] : [
    `Which day suits you? Pick one below, or write the day and time like this: ${example}`,
    `ما اليوم المناسب لك؟ اختر من القائمة، أو اكتب اليوم والوقت بهذا الشكل: ${example}`,
  ];
  await say(ctx, reminder, {
    kind: "list",
    text: both(`${lead(en)}${type[0]}`, `${lead(ar)}${type[1]}`),
    list: {
      buttonLabel: "Days · الأيام",
      rows: [
        ...days.map((d) => ({ id: tap(reminder, `d.${d.date}`), title: `${EN_DAYS[weekday(d.date)]} ${slots.showDate(d.date)}`, description: `${AR_DAYS[weekday(d.date)]} · from ${d.slots[0]}` })),
        teamRow(reminder),
      ],
    },
  });
  await save(reminder, { step: "day", date: null, time: null });
  return true;
}

// Up to 8 times of the day: spread over it, or the nearest to the one they wanted.
function pickTimes(list, near) {
  const n = LIST_ROWS - 2;
  if (list.length <= n) return list;
  if (!near) return Array.from({ length: n }, (_, i) => list[Math.round((i * (list.length - 1)) / (n - 1))]);
  const mins = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  return [...list].sort((a, b) => Math.abs(mins(a) - mins(near)) - Math.abs(mins(b) - mins(near))).slice(0, n).sort();
}

async function askTime(ctx, reminder, day, { why, near } = {}) {
  const [en, ar] = why ? WHY[why]() : ["", ""];
  const example = when(day.date, day.slots[0]);
  await say(ctx, reminder, {
    kind: "list",
    text: both(
      `${en ? `${en}\n` : ""}Free times on ${EN_DAYS[weekday(day.date)]} ${slots.showDate(day.date)}. Pick one below, or write it like this: ${example}`,
      `${ar ? `${ar}\n` : ""}الأوقات المتاحة يوم ${AR_DAYS[weekday(day.date)]} ${slots.showDate(day.date)}. اختر من القائمة، أو اكتب الوقت بهذا الشكل: ${example}`,
    ),
    list: {
      buttonLabel: "Times · الأوقات",
      rows: [
        ...pickTimes(day.slots, near).map((t) => ({ id: tap(reminder, `t.${day.date}.${t}`), title: t, description: twelve(t) })),
        { id: tap(reminder, "days"), title: "Another day · يوم آخر" },
        teamRow(reminder),
      ],
    },
  });
  await save(reminder, { step: "time", date: day.date, time: null });
  return true;
}

async function askConfirm(ctx, reminder, appt, date, time) {
  const d = reminder.details || {};
  const treatment = [d.treatment, `${Math.round(appt.length / 60000)} min · دقيقة`].filter(Boolean).join(", ");
  await say(ctx, reminder, {
    kind: "message",
    text: `This time is available. Move your appointment?\nهذا الوقت متاح. هل ننقل موعدك؟\n\n${treatment}\nFrom · من: ${when(slots.localDay(appt.start), slots.localTime(appt.start))}\nTo · إلى: ${when(date, time)}`,
    buttons: [
      { id: "y", title: "Yes · نعم", waId: tap(reminder, `y.${date}.${time}`) },
      { id: "days", title: "Change · تغيير", waId: tap(reminder, "days") },
      { id: "team", title: "Our team · فريقنا", waId: tap(reminder, "team") },
    ],
  });
  await save(reminder, { step: "confirm", date, time });
  return true;
}

// ── Ends ──
/** An agent takes it from here. `quiet`: nothing is sent to the patient. */
async function toTeam(ctx, reminder, reason, { quiet = false } = {}) {
  await save(reminder, { open: false, ended: `to an agent: ${reason}` });
  await require("./appointmentReminder").passToAgent({ ...ctx, reminder, reason, reply: !quiet });
  return true;
}

// The appointment in Dok32 now, or why the CRM can't move it.
async function current(reminder) {
  const appt = await slots.loadAppointment(reminder.appointmentId);
  if (!appt) return { reason: "the appointment is no longer in Dok32" };
  if (appt.start !== new Date(reminder.appointmentAt).getTime()) return { reason: "the appointment was already moved in Dok32" };
  if (STARTED.includes(appt.group)) return { reason: "the appointment is cancelled, started or done in Dok32" };
  if (appt.start <= Date.now()) return { reason: "the appointment time has passed" };
  if (appt.sameDay > 0) return { reason: "the patient has other appointments that day" };
  if (!appt.member || !(appt.length > 0)) return { reason: "the appointment has no doctor or length in Dok32" };
  return { appt };
}

async function move(ctx, reminder, date, time) {
  // Only one tap on Yes gets through, before anything else is looked at.
  const claimed = await prisma.appointmentReminder.updateMany({
    where: { id: reminder.id, details: { path: ["reschedule", "step"], equals: "confirm" } },
    data: { details: { ...reminder.details, reschedule: { ...stateOf(reminder), step: "moving", lastAt: new Date().toISOString() } } },
  });
  if (!claimed.count) return true;
  reminder.details = { ...reminder.details, reschedule: { ...stateOf(reminder), step: "moving" } };
  const { appt, reason } = await current(reminder);
  if (!appt) return toTeam(ctx, reminder, reason);
  const day = await slots.dayFor(appt, date);
  if (!day.fits(time)) return day.slots.length ? askTime(ctx, reminder, day, { why: "TAKEN", near: time }) : askDay(ctx, reminder, appt, "TAKEN");

  const startsAt = slots.instantOf(date, time);
  const result = await dok32.moveAppointment(appt, startsAt);
  if (result.taken) return askDay(ctx, reminder, appt, "TAKEN");
  if (!result.moved) return toTeam(ctx, reminder, result.reason);

  // Moved: from here nothing may undo or repeat it, whatever else fails.
  const from = when(slots.localDay(appt.start), slots.localTime(appt.start));
  const to = when(date, time);
  await save(reminder, { open: false, step: "moved", date, time, from, movedTo: to, ended: "moved in Dok32" });
  logAudit({ action: "appointment_reminder.rescheduled", actor: null, targetType: "conversation", targetId: ctx.conversation.id, details: { reminderId: reminder.id, appointmentId: reminder.appointmentId, from, to } });
  await prisma.conversationNote.create({ data: { conversationId: ctx.conversation.id, authorId: null, body: `Rescheduled by the patient on WhatsApp, moved in Dok32: ${from} → ${to}.` } }).catch(() => {});
  try {
    await say(ctx, reminder, { kind: "message", text: both(`Done ✅ Your appointment is now on ${to}. See you then!`, `تم ✅ موعدك الجديد: ${to}. نراك قريباً!`) });
  } catch (err) {
    logError({ source: "reminder", message: `An appointment was moved in Dok32, but the patient couldn't be told on WhatsApp: ${err.message}`, error: err, conversationId: ctx.conversation.id });
    await require("./appointmentReminder").passToAgent({ ...ctx, reminder, reason: `moved to ${to} in Dok32, but the message to the patient failed: please tell them`, reply: false });
  }
  return true;
}

// ── Entry points ──
// Any failure on the way (Dok32 down, WhatsApp refusing) → an agent.
async function guarded(ctx, reminder, work) {
  try {
    return await work();
  } catch (err) {
    console.error("[Reschedule] failed:", err.message);
    logError({ source: "reminder", message: `Rescheduling on WhatsApp stopped, an agent has it now: ${err.message}`, error: err, conversationId: ctx.conversation.id });
    // An unknown end to the move must be looked at, not tried again.
    const unsure = stateOf(reminder)?.step === "moving" ? ". Check the appointment's time in Dok32 first: the move may have gone through" : "";
    return toTeam(ctx, reminder, `it couldn't be finished automatically${unsure}`);
  }
}

/** The Reschedule tap. false = not for the bot: the caller gives it to an agent. */
async function start(ctx, reminder) {
  if (!dok32.canMove(reminder.appointmentId)) return false;
  const now = new Date().toISOString();
  await save(reminder, { open: true, step: "day", tries: 0, turns: 0, startedAt: now, ended: null, movedTo: null });
  return guarded(ctx, reminder, async () => {
    const { appt, reason } = await current(reminder);
    return appt ? askDay(ctx, reminder, appt) : toTeam(ctx, reminder, reason);
  });
}

/**
 * A patient's message while (or after) they reschedule. true = taken: no flow,
 * AI or assignment.
 */
async function handleInbound({ number, conversation, customer, replyId, content, rawType, optIntent }) {
  if (optIntent) return false; // STOP / START is never an answer
  const m = TAP_RE.exec(String(replyId || ""));
  if (replyId && !m) return false; // a tap on something else
  const reminder = m
    ? await prisma.appointmentReminder.findUnique({ where: { id: Number(m[1]) } })
    : await prisma.appointmentReminder.findFirst({
        where: { customerId: customer.id, whatsappNumberId: number.id, details: { path: ["reschedule", "open"], equals: true } },
        orderBy: { respondedAt: "desc" },
      });
  if (!reminder || reminder.customerId !== customer.id || !stateOf(reminder)) return false;
  const ctx = { number, conversation, customer };
  const st = stateOf(reminder);
  if (!st.open) {
    // A tap on an old list: say where the appointment is now. With an agent, it's theirs.
    if (m && st.movedTo) await say(ctx, reminder, { kind: "message", text: both(`Your appointment is already moved to ${st.movedTo}.`, `تم نقل موعدك بالفعل إلى ${st.movedTo}.`) }).catch(() => {});
    return Boolean(m && st.movedTo);
  }
  if (st.step === "moving") return true;
  // A person answered in the chat meanwhile: it's theirs.
  const chat = await prisma.conversation.findUnique({ where: { id: conversation.id }, select: { lastAgentReplyAt: true } });
  if (chat?.lastAgentReplyAt && chat.lastAgentReplyAt > new Date(st.startedAt)) {
    await save(reminder, { open: false, ended: "an agent replied" });
    return false;
  }

  return guarded(ctx, reminder, async () => {
    if (m?.[2] === "team") return toTeam(ctx, reminder, "the patient asked for the team");
    // Yes counts only for the time they were last asked about.
    const [, yesDate, yesTime] = /^y\.(.+)\.(.+)$/.exec(m?.[2] || "") || [];
    if (yesDate && st.step === "confirm" && st.date === yesDate && st.time === yesTime) return move(ctx, reminder, yesDate, yesTime);
    if ((st.turns || 0) >= MAX_TURNS) return toTeam(ctx, reminder, "no time chosen after many messages");
    const { appt, reason } = await current(reminder);
    if (!appt) {
      // Moved by their own Yes a moment ago: nothing more to do.
      const now = stateOf(await prisma.appointmentReminder.findUnique({ where: { id: reminder.id }, select: { details: true } }));
      return !now.open || now.step === "moving" ? true : toTeam(ctx, reminder, reason);
    }
    if (m?.[2] === "days" || yesDate) return askDay(ctx, reminder, appt);

    let date;
    let time = null;
    if (m) {
      const [, d, t] = m[2].split(".");
      [date, time] = [d, t || null];
    } else {
      const typed = rawType === "text" ? slots.parseWhen(content) : { error: "FORMAT" };
      if (typed.error) {
        const tries = (st.tries || 0) + 1;
        if (tries >= MAX_TRIES) return toTeam(ctx, reminder, "the day and time weren't written in the right format");
        await save(reminder, { tries });
        return askDay(ctx, reminder, appt, typed.error);
      }
      ({ date, time } = typed);
      await save(reminder, { tries: 0 });
    }
    const day = await slots.dayFor(appt, date);
    if (time && slots.instantOf(date, time) <= Date.now()) return askDay(ctx, reminder, appt, "PAST");
    if (time && day.fits(time)) return askConfirm(ctx, reminder, appt, date, time);
    if (day.status !== "OPEN") return askDay(ctx, reminder, appt, day.status);
    return askTime(ctx, reminder, day, time ? { why: "NOT_FREE", near: time } : {});
  });
}

/** They tapped Confirm after all: the appointment stays where it is. */
async function stop(reminder) {
  if (stateOf(reminder)?.open) await save(reminder, { open: false, ended: "the patient confirmed the appointment instead" });
}

/** Patients who tapped Reschedule and stopped answering: an agent calls them. */
async function closeIdle(now = new Date()) {
  const open = await prisma.appointmentReminder.findMany({ where: { details: { path: ["reschedule", "open"], equals: true } }, take: 100 });
  let closed = 0;
  for (const reminder of open) {
    const st = stateOf(reminder);
    if (now - new Date(st.lastAt) < IDLE_MS || !reminder.conversationId) continue;
    const conversation = await prisma.conversation.findUnique({ where: { id: reminder.conversationId }, include: { customer: true } });
    if (!conversation) continue;
    if (conversation.lastAgentReplyAt && conversation.lastAgentReplyAt > new Date(st.startedAt)) {
      await save(reminder, { open: false, ended: "an agent replied" });
      continue;
    }
    const unsure = st.step === "moving" ? "the move was interrupted: check the appointment's time in Dok32" : "they stopped answering before choosing a time";
    await toTeam({ number: { id: reminder.whatsappNumberId }, conversation, customer: conversation.customer }, reminder, unsure, { quiet: true });
    closed++;
  }
  return closed;
}

module.exports = { start, stop, handleInbound, closeIdle, pickTimes };
