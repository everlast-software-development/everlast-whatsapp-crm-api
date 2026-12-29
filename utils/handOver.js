// People giving chats to people. One chat (setOwner), and all of someone's open
// chats at once (handOver): to a colleague, or back to everyone, where patients
// who still need an answer go to the agents online. Used at the end of a shift,
// by a supervisor covering an absence, and when an account is deactivated or
// loses inbox access — so no patient is left with an owner who isn't there.
// Chats given automatically: utils/autoAssign.js.

const prisma = require("../config/prisma");
const AppError = require("./AppError");
const logAudit = require("./audit");
const { emitToNumber } = require("./socket");
const { isAssignable } = require("./conversationAssignment");
const { rememberReleased, shareWaiting, tellAgent } = require("./autoAssign");

const nameOf = (person) => person?.name || person?.username || null;

/**
 * A person gives a chat to someone (`to`), or lets it go (null). Only if it
 * still belongs to whoever it did when `chat` was read: returns false, changing
 * nothing, when someone got there first. Who may do it is the caller's to check.
 * @param chat     needs id, whatsappNumberId, assignedAgentId, assignedAgent { username }
 * @param details  more for the history
 */
async function setOwner(chat, to, actor, details = {}) {
  const { id: conversationId, whatsappNumberId, assignedAgentId: from } = chat;
  const { count } = await prisma.conversation.updateMany({
    where: { id: conversationId, assignedAgentId: from },
    data: { assignedAgentId: to?.id ?? null, assignedAt: to ? new Date() : null, assignedAuto: false },
  });
  if (!count) return false;
  // Given to a person: the store's AI stops in this chat.
  if (to) require("./aiAssistant").stop(conversationId, "assigned to a person");
  // Let go: another agent gets it if the patient is waiting, not the same one.
  else rememberReleased([conversationId], from);

  emitToNumber(whatsappNumberId, "conversation.assigned", { conversationId, agentId: to?.id ?? null, agentUsername: to?.username || null });
  // So the tabs re-evaluate whether this row still belongs.
  emitToNumber(whatsappNumberId, "conversation.updated", { conversationId });
  logAudit({
    action: "conversation.assigned",
    actor,
    targetType: "conversation",
    targetId: conversationId,
    details: {
      agentId: to?.id ?? null, agentUsername: to?.username || null,
      previousAgentId: from, previousAgentUsername: chat.assignedAgent?.username || null,
      ...details,
    },
  });
  return true;
}

/** "New chat for you" to the person `actor` just gave these chats: one alert, however many. */
async function tellNewOwner(to, chats, actor) {
  if (!chats.length || to.id === actor?.id) return;
  // The signed-in user carries only a username (middleware/auth.js).
  const by = actor?.id ? await prisma.user.findUnique({ where: { id: actor.id }, select: { name: true, username: true } }).catch(() => null) : null;
  tellAgent(to.id, chats[0], { reason: "by hand", by: nameOf(by || actor), count: chats.length });
}

async function handOver(fromUserId, toUserId, actor, { reason = "hand over" } = {}) {
  let to = null;
  if (toUserId !== null && toUserId !== undefined && toUserId !== "") {
    to = await prisma.user.findUnique({ where: { id: parseInt(toUserId) }, select: { id: true, username: true, name: true, role: true, isActive: true } });
    if (!to || !isAssignable(to)) throw new AppError("That person can't take chats (inactive, or no inbox access)", 400, "NOT_ASSIGNABLE");
    if (to.id === fromUserId) throw new AppError("Choose someone else to hand over to", 400);
  }

  const chats = await prisma.conversation.findMany({
    where: { assignedAgentId: fromUserId, status: { not: "RESOLVED" } },
    select: { id: true, whatsappNumberId: true, customer: { select: { name: true, phone: true } } },
    orderBy: { awaitingReplySince: { sort: "asc", nulls: "last" } },
  });

  await prisma.conversation.updateMany({
    where: { id: { in: chats.map((c) => c.id) }, assignedAgentId: fromUserId },
    data: { assignedAgentId: to ? to.id : null, assignedAt: to ? new Date() : null, assignedAuto: false },
  });

  if (to) for (const c of chats) require("./aiAssistant").stop(c.id, "handed to a person");
  else rememberReleased(chats.map((c) => c.id), fromUserId);
  for (const c of chats) {
    emitToNumber(c.whatsappNumberId, "conversation.assigned", { conversationId: c.id, agentId: to ? to.id : null, agentUsername: to ? to.username : null });
    emitToNumber(c.whatsappNumberId, "conversation.updated", { conversationId: c.id });
  }
  if (chats.length) {
    logAudit({
      action: "user.handed_over",
      actor,
      targetType: "user",
      targetId: fromUserId,
      details: { to: to ? { id: to.id, username: to.username } : null, chats: chats.length, reason },
    });
    if (to) tellNewOwner(to, chats, actor);
    // Back to everyone: patients still waiting go to the agents who are online.
    else shareWaiting();
  }
  return { chats: chats.length, to: to ? { id: to.id, name: to.name, username: to.username } : null };
}

// Anything this person has done that history points at — such an account is
// deactivated, never deleted (deleting would blank who replied, who set an
// outcome…).
async function hasHistory(userId) {
  const checks = await Promise.all([
    prisma.message.count({ where: { senderId: userId } }),
    prisma.conversation.count({ where: { OR: [{ assignedAgentId: userId }, { outcomeById: userId }] } }),
    prisma.conversationNote.count({ where: { authorId: userId } }),
    prisma.campaign.count({ where: { OR: [{ createdById: userId }, { submittedById: userId }, { reviewedById: userId }] } }),
    prisma.flow.count({ where: { createdById: userId } }),
  ]);
  return checks.some((n) => n > 0);
}

module.exports = { handOver, setOwner, tellNewOwner, hasHistory };
