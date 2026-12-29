// Who is looking at a chat.
//
// Live: while someone has a chat open, their browser holds a place in the
// chat's socket room (utils/socket.js, "conversation.view"); everyone in the
// room is told who else is there, so two people don't answer the same patient
// at once. Nothing here is stored.
//
// Kept: when someone opens a chat that belongs to a colleague, it's recorded in
// ChatView — one row per person per chat — for the supervisor's "Seen by" list.
// Opening your own chat, or an unassigned one, isn't recorded.

const prisma = require("../config/prisma");

// Opens closer together than this are the same visit (a reload, switching
// tabs and back), so `visits` counts real visits.
const VISIT_GAP_MS = 30 * 60 * 1000;

const chatRoom = (conversationId) => `chat:${conversationId}`;

// When someone on the team was last writing in a chat. A chat isn't moved to
// another agent while its answer is being typed (utils/autoAssign.js).
const TYPING_MS = 2 * 60 * 1000;
const lastTyped = new Map();
function noteTyping(conversationId) {
  if (lastTyped.size > 1000) for (const [id, at] of lastTyped) if (Date.now() - at > TYPING_MS) lastTyped.delete(id);
  lastTyped.set(conversationId, Date.now());
}
const typedRecently = (conversationId) => Date.now() - (lastTyped.get(conversationId) || 0) < TYPING_MS;

async function recordView({ conversationId, ownerId, userId }) {
  if (!ownerId || ownerId === userId) return;
  const now = new Date();
  const existing = await prisma.chatView.findUnique({
    where: { conversationId_userId: { conversationId, userId } },
    select: { id: true, lastSeenAt: true },
  });
  if (!existing) {
    try {
      await prisma.chatView.create({ data: { conversationId, userId, firstSeenAt: now, lastSeenAt: now } });
      return;
    } catch (err) {
      if (err.code !== "P2002") throw err; // a second tab won the race: update it below
    }
  }
  const newVisit = !existing || now - existing.lastSeenAt >= VISIT_GAP_MS;
  await prisma.chatView.update({
    where: { conversationId_userId: { conversationId, userId } },
    data: { lastSeenAt: now, ...(newVisit && existing ? { visits: { increment: 1 } } : {}) },
  });
}

module.exports = { chatRoom, recordView, noteTyping, typedRecently, VISIT_GAP_MS };
