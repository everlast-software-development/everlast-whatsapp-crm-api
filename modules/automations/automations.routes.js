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

// Automated messages (admins). For now one: the appointment reminder
// (utils/appointmentReminder.js).
const router = express.Router();
router.use(protect);

const dok32Error = (err) =>
  err instanceof Dok32Unavailable
    ? new AppError("Can't reach the clinic system (Dok32) right now, so tomorrow's appointments can't be read.", 503, "DOK32_UNAVAILABLE")
    : err;

// GET /api/automations/appointment-reminder — settings, what can fill a blank,
// the approved templates, and the last 30 days of reminders.
router.get("/appointment-reminder", requirePermission("settings:write"), async (req, res, next) => {
  try {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [templates, recent, lines] = await Promise.all([
      prisma.template.findMany({
        where: { approvalStatus: "APPROVED", isActive: true, websiteEvent: null, metaTemplateName: { not: null } },
        select: { id: true, name: true, language: true, body: true, footer: true, buttons: true, wabaId: true, category: true },
        orderBy: { name: "asc" },
      }),
      prisma.appointmentReminder.findMany({ where: { createdAt: { gte: since } }, orderBy: { createdAt: "desc" }, take: 300 }),
      prisma.whatsAppNumber.findMany({ where: { isActive: true }, select: { id: true, label: true, displayPhoneNumber: true, wabaId: true }, orderBy: { id: "asc" } }),
    ]);
    const count = (f) => recent.filter(f).length;
    res.status(200).json({
      success: true,
      data: {
        settings: getSetting("appointmentReminder"),
        testPhones: getSetting("testPhones")?.phones || [],
        fields: Object.entries(REMINDER_FIELDS).map(([key, f]) => ({ key, label: f.label, sample: f.sample })),
        templates: templates.map((t) => ({ ...t, blanks: reminder.numberedBlanks(t.body) })),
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
router.put("/appointment-reminder", requirePermission("settings:write"), async (req, res, next) => {
  try {
    const body = { ...(req.body || {}) };
    delete body.lastRunDay; // the job's own bookkeeping
    const merged = { ...getSetting("appointmentReminder"), ...body };
    // Switching on (or changing it while on): the template and its blanks must be right.
    if (merged.enabled) await reminder.loadSetup(merged);
    const saved = await saveSetting("appointmentReminder", body, req.user);
    logAudit({ action: "appointment_reminder.settings", actor: req.user, targetType: "automation", targetId: 0, details: { ...body } });
    res.status(200).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
});

// POST /api/automations/appointment-reminder/preview { date? } — who'd get it. Sends nothing.
router.post("/appointment-reminder/preview", requirePermission("settings:write"), async (req, res, next) => {
  try {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.date || "")) ? req.body.date : reminder.tomorrowInClinic();
    const p = await reminder.plan(date);
    res.status(200).json({
      success: true,
      data: {
        date: p.date,
        mode: p.mode,
        toSend: p.toSend,
        rows: p.rows.map((r) => ({
          id: r.appointment.id, name: r.appointment.name, phone: r.appointment.phone, time: r.appointment.time,
          session: r.appointment.session, status: r.appointment.status, values: r.values, send: r.send, skip: r.skip,
        })),
      },
    });
  } catch (err) {
    next(dok32Error(err));
  }
});

// POST /api/automations/appointment-reminder/run { date?, appointmentId? } —
// send now: the day's reminders (respects test mode), or one chosen
// appointment to test on. Never twice per appointment.
router.post("/appointment-reminder/run", requirePermission("settings:write"), async (req, res, next) => {
  try {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.date || "")) ? req.body.date : undefined;
    const appointmentId = req.body?.appointmentId ? String(req.body.appointmentId) : null;
    const result = await reminder.run({ date, trigger: appointmentId ? "single" : "manual", actor: req.user, appointmentId });
    res.status(200).json({ success: true, data: result });
  } catch (err) {
    next(dok32Error(err));
  }
});

module.exports = router;
