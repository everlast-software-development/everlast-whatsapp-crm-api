const express = require("express");
const protect = require("../../middleware/auth");
const requirePermission = require("../../middleware/permissions");
const AppError = require("../../utils/AppError");
const { appointmentsOn, searchAppointments, todayInClinic } = require("../../utils/clinicAppointments");
const { Dok32Unavailable } = require("../../utils/dok32");

// The clinic's appointments, read from Dok32 (read-only) — the Appointments
// page. Supervisors and admins (appointment:read).
const router = express.Router();
router.use(protect, requirePermission("appointment:read"));

// GET /api/appointments/search?q= — one person's appointments across all
// dates, by name or phone (utils/clinicAppointments.js searchAppointments).
router.get("/search", async (req, res, next) => {
  try {
    res.status(200).json({ success: true, data: await searchAppointments(req.query.q) });
  } catch (err) {
    if (err.statusCode === 400) return next(new AppError(err.message, 400));
    if (err instanceof Dok32Unavailable) {
      console.warn("[Appointments] search:", err.message);
      return next(new AppError("Can't reach the clinic system (Dok32) right now. Try again in a minute; if it keeps happening, the connection to Dok32 is down.", 503, "DOK32_UNAVAILABLE"));
    }
    next(err);
  }
});

// GET /api/appointments?date=YYYY-MM-DD (clinic time; default today)
router.get("/", async (req, res, next) => {
  try {
    const date = req.query.date ? String(req.query.date) : todayInClinic();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
      return next(new AppError("Pick a date like 2026-11-27", 400));
    }
    res.status(200).json({ success: true, data: await appointmentsOn(date) });
  } catch (err) {
    // Never a 502: behind Cloudflare that becomes its own "Bad gateway" page.
    if (err instanceof Dok32Unavailable) {
      console.warn("[Appointments]", err.message);
      return next(new AppError("Can't reach the clinic system (Dok32) right now. Try again in a minute; if it keeps happening, the connection to Dok32 is down.", 503, "DOK32_UNAVAILABLE"));
    }
    next(err);
  }
});

module.exports = router;
