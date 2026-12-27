const express = require("express");
const protect = require("../../middleware/auth");
const requirePermission = require("../../middleware/permissions");
const { resolveNumber } = require("../../middleware/whatsappNumber");
const { getResendOptions, resendCampaign } = require("./campaignResend");
const { exportCampaign } = require("./campaignExport");
const { getCampaignActivity } = require("./campaignActivity");
const { saveClickedList } = require("./campaignClickedList");
const {
  getCampaigns,
  getActiveCampaignProgress,
  getQuietHours,
  getCampaign,
  getCampaignRecipients,
  getCampaignNameAvailability,
  getCampaignReplies,
  createCampaign,
  updateCampaign,
  deleteCampaign,
  bulkDeleteCampaigns,
  sendCampaignNow,
  cancelCampaign,
  pauseCampaign,
  resumeCampaign,
  submitCampaign,
  approveCampaign,
  rejectCampaign,
  testSendTemplate,
  getTestPhones,
  refreshCampaignAudience,
  setCampaignFlow,
  getCampaignCapacity,
  getPendingApprovals,
} = require("./campaign.controller");

const router = express.Router();

router.use(protect, resolveNumber());

// Permission model: role x status, not role alone.
//
//   Whoever holds campaign:write but not campaign:send (today: MARKETING;
//   agents have no campaign permissions) may build and submit — create a
//   DRAFT, edit or delete a DRAFT, attach a flow while it's a DRAFT, test-send
//   to the staff test numbers, and hand it over for review. The controller
//   enforces the stage rules, since they depend on the row.
//
//   Only an ADMIN (campaign:send) may authorize a send: approve, reject, send
//   directly or schedule. Pausing, cancelling and bulk-delete are
//   campaign:control. Approving is itself the send authorization, so a
//   campaign is frozen from PENDING_APPROVAL onward and its recipient list
//   and flow can't change after review.

// ── Reads: open, so the inbox has campaign context for a reply ─────────────
router.get("/", requirePermission("campaign:read"), getCampaigns);
// Must come before "/:id" — otherwise Express would match "active-progress"
// as an :id param and route it to getCampaign instead.
router.get("/active-progress", requirePermission("campaign:read"), getActiveCampaignProgress);
router.get("/quiet-hours", requirePermission("campaign:read"), getQuietHours);
// Whether a campaign name is free (names are unique among non-deleted
// campaigns) — the wizard uses it to suggest a default that doesn't clash.
router.get("/name-available", requirePermission("campaign:read"), getCampaignNameAvailability);
// Waiting for approval, all numbers — admins (campaign:send) only.
router.get("/pending-approval", requirePermission("campaign:send"), getPendingApprovals);

// ── Collection-level writes (must precede "/:id") ──────────────────────────
// Must come before "/:id" so "bulk-delete" isn't captured as an :id param.
router.post("/bulk-delete", requirePermission("campaign:control"), bulkDeleteCampaigns);
// Likewise "test-send" — it takes no campaign id, it sends one template to one
// number. Open to campaign builders: building a campaign you can't preview is
// the problem this exists to solve. Only to the staff test numbers in
// Settings → Campaign safety, rate-limited, and every call is audited.
router.post("/test-send", requirePermission("campaign:write"), testSendTemplate);
router.get("/test-phones", requirePermission("campaign:write"), getTestPhones);

// Flow builder (campaign automations). Before "/:id" so "flows" isn't an id.
router.use("/flows", require("../flows/flow.routes"));

router.get("/:id", requirePermission("campaign:read"), getCampaign);
router.get("/:id/replies", requirePermission("campaign:read"), getCampaignReplies);
// The recipient table, a page at a time (the campaign itself no longer carries them all).
router.get("/:id/recipients", requirePermission("campaign:read"), getCampaignRecipients);
// Meta daily messaging limit vs. what this campaign still needs.
router.get("/:id/capacity", requirePermission("campaign:read"), getCampaignCapacity);

// ── Building: campaign:write, stage-checked in the controller ──────────────
router.post("/", requirePermission("campaign:write"), createCampaign);
// Everything about one campaign, one row per recipient (campaignExport.js).
router.get("/:id/export", requirePermission("campaign:read"), exportCampaign);
router.get("/:id/activity", requirePermission("campaign:read"), getCampaignActivity);
// People who clicked but never went to the call center, as a contact list.
router.post("/:id/clicked-list", requirePermission("campaign:read"), requirePermission("list:write"), saveClickedList);
// Resend: a new DRAFT built from a finished campaign's results (campaignResend.js).
router.get("/:id/resend-options", requirePermission("campaign:write"), getResendOptions);
router.post("/:id/resend", requirePermission("campaign:write"), resendCampaign);
router.put("/:id", requirePermission("campaign:write"), updateCampaign);
router.put("/:id/flow", requirePermission("campaign:write"), setCampaignFlow);
router.delete("/:id", requirePermission("campaign:write"), deleteCampaign);
router.post("/:id/submit", requirePermission("campaign:write"), submitCampaign);
// Re-run a DRAFT's segment against current data. DRAFT-only, enforced in the
// controller — after review the audience is what was reviewed.
router.post("/:id/refresh-audience", requirePermission("campaign:write"), refreshCampaignAudience);

// ── Authorizing a send: admin only ────────────────────────────────────────
router.post("/:id/approve", requirePermission("campaign:send"), approveCampaign);
router.post("/:id/reject", requirePermission("campaign:send"), rejectCampaign);
router.post("/:id/send", requirePermission("campaign:send"), sendCampaignNow);
router.post("/:id/cancel", requirePermission("campaign:control"), cancelCampaign);
router.post("/:id/pause", requirePermission("campaign:control"), pauseCampaign);
router.post("/:id/resume", requirePermission("campaign:control"), resumeCampaign);

module.exports = router;
