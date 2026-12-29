const express = require("express");
const protect = require("../../middleware/auth");
const requirePermission = require("../../middleware/permissions");
const { resolveNumber } = require("../../middleware/whatsappNumber");
const openChat = require("../../middleware/openChat");
const {
  getAllConversations,
  getConversation,
  getConversationCounts,
  getConversationMessages,
  markConversationRead,
  sendConversationTyping,
  getConversationProfile,
  getAiHandoff,
  getJourney,
  getFilterOptions,
  resolveMany,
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
// A chat in Waiting can't be opened by an agent it isn't theirs.
router.param("id", openChat);

router.get("/", requirePermission("conversation:read"), getAllConversations);
router.get("/counts", requirePermission("conversation:read"), getConversationCounts);
router.get("/filter-options", requirePermission("conversation:read"), getFilterOptions);
// Resolve several chats at once (the ticked ones in My chats).
router.post("/resolve", requirePermission("conversation:write"), resolveMany);
// Unread / waiting on every line (for the line switcher).
router.get("/line-counts", requirePermission("conversation:read"), getLineCounts);
// Patients on any line who asked for a person and still wait (alert cards).
router.get("/handoff-alerts", requirePermission("conversation:write"), getHandoffAlerts);
router.post("/", requirePermission("conversation:write"), createOrGetConversation);
router.get("/:id", requirePermission("conversation:read"), getConversation);
router.get("/:id/messages", requirePermission("conversation:read"), getConversationMessages);
router.get("/:id/profile", requirePermission("conversation:read"), getConversationProfile);
// The store's AI's latest hand-over (banner at the top of the chat).
router.get("/:id/ai-handoff", requirePermission("conversation:read"), getAiHandoff);
// What the patient tapped and when they asked for an agent (top of the chat).
router.get("/:id/journey", requirePermission("conversation:read"), getJourney);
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
