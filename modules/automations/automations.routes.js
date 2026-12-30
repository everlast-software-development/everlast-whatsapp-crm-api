const express = require("express");
const protect = require("../../middleware/auth");
const requirePermission = require("../../middleware/permissions");
const AppError = require("../../utils/AppError");
const prisma = require("../../config/prisma");
const logAudit = require("../../utils/audit");
const { getSetting, saveSetting } = require("../../utils/appSettings");
const { REMINDER_FIELDS } = require("../../utils/reminderFields");
const reminder = require("../../utils/appointmentReminder");
const { Dok32Unavailable } = require("../../utils/dok32");

// Automated messages (admins). For now: the appointment reminders, 48 and 24
// hours before (utils/appointmentReminder.js).
const router = express.Router();
router.use(protect, requirePermission("settings:write"));

const dok32Error = (err) =>
  err instanceof Dok32Unavailable
    ? new AppError("Can't reach the clinic system (Dok32) right now, so the appointments can't be read.", 503, "DOK32_UNAVAILABLE")
    : err;
const readDate = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
const readKind = (v) => {
  const k = String(v || "h24");
  if (!reminder.KINDS[k]) throw new AppError('Reminder must be "h48" or "h24"', 400);
  return k;
};

// GET /api/automations/appointment-reminder — settings, what can fill a blank,
// the approved Utility templates, and the last 30 days of reminders.
router.get("/appointment-reminder", async (req, res, next) => {
  try {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [templates, recent, lines] = await Promise.all([
      prisma.template.findMany({
        where: { approvalStatus: "APPROVED", isActive: true, websiteEvent: null, metaTemplateName: { not: null } },
        select: { id: true, name: true, language: true, body: true, footer: true, buttons: true, wabaId: true, category: true, metaCategory: true },
        orderBy: { name: "asc" },
      }),
      prisma.appointmentReminder.findMany({ where: { createdAt: { gte: since } }, orderBy: { createdAt: "desc" }, take: 300 }),
      prisma.whatsAppNumber.findMany({ where: { isActive: true }, select: { id: true, label: true, displayPhoneNumber: true, wabaId: true }, orderBy: { id: "asc" } }),
    ]);
    const count = (f) => recent.filter(f).length;
    res.status(200).json({
      success: true,
      data: {
        settings: reminder.conf(),
        kinds: Object.entries(reminder.KINDS).map(([key, k]) => ({ key, hours: k.hours, label: k.label })),
        testPhones: getSetting("testPhones")?.phones || [],
        fields: Object.entries(REMINDER_FIELDS).map(([key, f]) => ({ key, label: f.label, sample: f.sample })),
        // Reminders are Utility only.
        templates: templates.filter(reminder.isUtility).map((t) => ({ ...t, blanks: reminder.numberedBlanks(t.body) })),
        lines,
        stats: {
          sent: count((r) => r.status === "SENT"),
          failed: count((r) => r.status === "FAILED"),
          skipped: count((r) => r.status === "SKIPPED"),
          confirmed: count((r) => r.response === "CONFIRMED"),
          reschedule: count((r) => r.response === "RESCHEDULE"),
        },
        recent,
      },
    });
  } catch (err) {
    next(err);
  }
});

// PUT /api/automations/appointment-reminder — save settings.
router.put("/appointment-reminder", async (req, res, next) => {
  try {
    const body = req.body || {};
    const saved = await saveSetting("appointmentReminder", body, req.user);
    // A reminder switched on must be ready to send: template approved, Utility, every blank set.
    for (const kind of Object.keys(reminder.KINDS)) {
      if (saved[kind]?.enabled) {
        try {
          await reminder.loadSetup(saved, kind);
        } catch (err) {
          await saveSetting("appointmentReminder", { [kind]: { enabled: false } }, req.user);
          throw err;
        }
      }
    }
    logAudit({ action: "appointment_reminder.settings", actor: req.user, targetType: "automation", targetId: 0, details: body });
    res.status(200).json({ success: true, data: reminder.conf() });
  } catch (err) {
    next(err);
  }
});

// POST /api/automations/appointment-reminder/preview { date?, kind? } — who'd
// get that reminder for that day's appointments, and when. Sends nothing.
router.post("/appointment-reminder/preview", async (req, res, next) => {
  try {
    const kind = readKind(req.body?.kind);
    const p = await reminder.plan(readDate(req.body?.date) || reminder.tomorrowInClinic(), kind);
    res.status(200).json({
      success: true,
      data: {
        date: p.date,
        kind,
        mode: p.mode,
        toSend: p.toSend,
        rows: p.rows.map((r) => ({
          id: r.appointment.id, name: r.appointment.name, phone: r.appointment.phone, time: r.appointment.time,
          session: r.appointment.session, status: r.appointment.status, values: r.values, send: r.send, skip: r.skip,
          already: r.already, reminderId: r.reminderId, dueAt: r.dueAt,
        })),
      },
    });
  } catch (err) {
    next(dok32Error(err));
  }
});

// POST /api/automations/appointment-reminder/run { date, kind, appointmentId } —
// send one chosen appointment's reminder now, to test (never twice, unless reset).
router.post("/appointment-reminder/run", async (req, res, next) => {
  try {
    const appointmentId = req.body?.appointmentId ? String(req.body.appointmentId) : null;
    if (!appointmentId) return next(new AppError("Choose the appointment to send to", 400));
    const result = await reminder.run({
      date: readDate(req.body?.date) || reminder.tomorrowInClinic(),
      kind: readKind(req.body?.kind),
      trigger: "single",
      actor: req.user,
      appointmentId,
    });
    res.status(200).json({ success: true, data: result });
  } catch (err) {
    next(dok32Error(err));
  }
});

// POST /api/automations/appointment-reminder/:id/reset — let this reminder be
// sent once more, by hand. Sends nothing.
router.post("/appointment-reminder/:id/reset", async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return next(new AppError("Choose the reminder to reset", 400));
    res.status(200).json({ success: true, data: await reminder.reset(id, req.user) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
