const express = require("express");
const protect = require("../../middleware/auth");
const requirePermission = require("../../middleware/permissions");
const { resolveNumber } = require("../../middleware/whatsappNumber");
const {
  getAllConversations,
  getConversationCounts,
  getConversationMessages,
  markConversationRead,
  sendConversationTyping,
  getConversationProfile,
  getAiHandoff,
  assignConversation,
  changeConversationStatus,
  createOrGetConversation,
  getLineCounts,
  getHandoffAlerts,
} = require("./conversation.controller");
const { optOut, liftOptOut } = require("./optout.controller");
const { setOutcome, listNotes, addNote, deleteNote } = require("./outcome.controller");

const router = express.Router();

router.use(protect, resolveNumber());

router.get("/", requirePermission("conversation:read"), getAllConversations);
router.get("/counts", requirePermission("conversation:read"), getConversationCounts);
// Unread / waiting on every line (for the line switcher).
router.get("/line-counts", requirePermission("conversation:read"), getLineCounts);
// Patients on any line who asked for a person and still wait (alert cards).
router.get("/handoff-alerts", requirePermission("conversation:write"), getHandoffAlerts);
router.post("/", requirePermission("conversation:write"), createOrGetConversation);
router.get("/:id/messages", requirePermission("conversation:read"), getConversationMessages);
router.get("/:id/profile", requirePermission("conversation:read"), getConversationProfile);
// The store's AI's latest hand-over (banner at the top of the chat).
router.get("/:id/ai-handoff", requirePermission("conversation:read"), getAiHandoff);
router.post("/:id/read", requirePermission("conversation:write"), markConversationRead);
router.post("/:id/typing", requirePermission("conversation:write"), sendConversationTyping);
router.put("/:id/assign", requirePermission("conversation:assign"), assignConversation);
router.put("/:id/status", requirePermission("conversation:write"), changeConversationStatus);
// Opt-out: any agent records one; only an admin lifts one.
router.post("/:id/opt-out", requirePermission("conversation:write"), optOut);
router.delete("/:id/opt-out", requirePermission("optout:lift"), liftOptOut);
// The chat's outcome: a follow-up date, or cleared.
router.put("/:id/outcome", requirePermission("conversation:write"), setOutcome);
// Staff-only notes on the chat.
router.get("/:id/notes", requirePermission("conversation:read"), listNotes);
router.post("/:id/notes", requirePermission("conversation:write"), addNote);
router.delete("/:id/notes/:noteId", requirePermission("conversation:write"), deleteNote);

module.exports = router;
