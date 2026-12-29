// The gate every message written by a person goes through (text, media and
// templates), so two people can never write to the same patient at the same
// moment, and a chat always ends up with whoever is handling it.
//
// Checked and saved in one transaction that locks the chat's row, so two people
// pressing Send together are handled one after the other, and the second one
// sees what the first one did:
//
//   1. A colleague wrote in this chat after the sender started writing
//      → stopped (COLLEAGUE_REPLIED). They read it first, then decide. This
//      holds for supervisors and admins too. Your own messages never stop you.
//   2. The chat is in Waiting and the sender is an agent it wasn't given to
//      → refused (CHAT_WAITING). A supervisor writing in it takes it.
//   3. Nobody owns the chat, or it was resolved → it becomes the sender's.
//   4. Someone else owns it:
//        an agent writing while the owner is online → refused (OWNER_ONLINE)
//        otherwise → only with an explicit "reply anyway" (ASSIGNED_TO_OTHER)
//
// Answering also makes a chat that was given automatically theirs for good: it
// no longer moves on for not being answered (utils/autoAssign.js).
//
// Admins never own chats (utils/conversationAssignment.js): they send without
// taking it, and a resolved chat they write in stays resolved.
//
// If WhatsApp refuses the message, undoTake() gives the chat back.

const prisma = require("../config/prisma");
const AppError = require("./AppError");
const logAudit = require("./audit");
const { emitToNumber } = require("./socket");
const { ASSIGNEE_SELECT, canOwnChats, leadsTeam, assertMayOpen } = require("./conversationAssignment");
const { assertMayReply } = require("./replyGuards");

// A browser that doesn't say what it last showed (an old tab, the Contacts
// page): a colleague's message this recent still counts as "at the same time".
const SAME_MOMENT_MS = 15 * 1000;

const nameOf = (person) => person?.name || person?.username || "A colleague";

async function assertNoColleagueReplied(tx, conversationId, userId, lastSeenMessageId) {
  const lastSeen = Number(lastSeenMessageId);
  const since = Number.isInteger(lastSeen) && lastSeen > 0 ? { id: { gt: lastSeen } } : { createdAt: { gte: new Date(Date.now() - SAME_MOMENT_MS) } };
  const theirs = await tx.message.findFirst({
    where: {
      conversationId,
      senderType: "AGENT",
      // Written by a person: a campaign or website message has no sender.
      AND: [{ senderId: { not: null } }, { senderId: { not: userId } }],
      status: { not: "FAILED" },
      deletedAt: null,
      ...since,
    },
    orderBy: { id: "desc" },
    select: { id: true, sender: { select: ASSIGNEE_SELECT } },
  });
  if (!theirs) return;
  throw new AppError(
    `${nameOf(theirs.sender)} replied to this patient while you were writing, so yours wasn't sent. Read their message first.`,
    409,
    "COLLEAGUE_REPLIED",
    { messageId: theirs.id, by: theirs.sender ?? null },
  );
}

// "claimed" | "reopened" | "takeover" when this message makes the chat theirs,
// null when the owner doesn't change. Throws when they may not send.
function howItIsTaken(chat, user, confirmed) {
  const ownerId = chat.assignedAgentId;
  const wasResolved = chat.status === "RESOLVED";
  if (ownerId === Number(user.id)) return wasResolved ? "reopened" : null;
  assertMayOpen(chat, user);
  if (!canOwnChats(user.role)) {
    assertMayReply(chat, user, confirmed);
    return null;
  }
  if (!ownerId) return wasResolved ? "reopened" : "claimed";

  const owner = chat.assignedAgent;
  const away = !owner || !owner.isActive || owner.status === "OFFLINE";
  if (away && chat.awaitingReplySince) return "takeover";
  if (owner?.status === "ONLINE" && !leadsTeam(user)) {
    throw new AppError(
      `${nameOf(owner)} is online and has this chat. Ask them to hand it over, or ask a supervisor.`,
      403,
      "OWNER_ONLINE",
      { owner: { id: owner.id, name: owner.name, username: owner.username, status: owner.status } },
    );
  }
  assertMayReply(chat, user, confirmed);
  return null;
}

/**
 * Save a person's message (not sent to WhatsApp yet), taking the chat with it
 * when it's theirs to take. Throws, saving nothing, when it must not be sent.
 * @param opts.lastSeenMessageId  the newest message on their screen when they started writing
 * @param opts.confirmed          they confirmed "reply anyway" in a colleague's chat
 * @param opts.data               the message row
 * @returns {{ message, taken, before }}  pass taken and before to undoTake if the send fails
 */
async function saveOutgoing({ conversation, user, lastSeenMessageId, confirmed, data, include }) {
  const userId = Number(user.id);
  const id = conversation.id;
  const { message, taken, before } = await prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Conversation" WHERE id = ${id} FOR UPDATE`;
      const chat = await tx.conversation.findUnique({
        where: { id },
        select: {
          status: true, assignedAgentId: true, assignedAt: true, assignedAuto: true, awaitingReplySince: true,
          assignedAgent: { select: { ...ASSIGNEE_SELECT, status: true, isActive: true } },
        },
      });
      await assertNoColleagueReplied(tx, id, userId, lastSeenMessageId);
      const how = howItIsTaken(chat, user, confirmed);
      if (how) {
        await tx.conversation.update({
          where: { id },
          data: { assignedAgentId: userId, assignedAt: new Date(), assignedAuto: false, ...(chat.status === "RESOLVED" ? { status: "OPEN" } : {}) },
          select: { id: true },
        });
      } else if (chat.assignedAuto && chat.assignedAgentId === userId) {
        await tx.conversation.update({ where: { id }, data: { assignedAuto: false }, select: { id: true } });
      }
      return { message: await tx.message.create({ data, ...(include ? { include } : {}) }), taken: how, before: chat };
    },
    { maxWait: 10_000, timeout: 15_000 },
  );
  if (taken) announceTaken(conversation, user, taken, before);
  return { message, taken, before };
}

function announceTaken(conversation, user, taken, before) {
  const { id: conversationId, whatsappNumberId } = conversation;
  // A person has it now: the store's AI stops (utils/aiAssistant.js).
  require("./aiAssistant").stop(conversationId, "a person took the chat");
  emitToNumber(whatsappNumberId, "conversation.assigned", { conversationId, agentId: user.id, agentUsername: user.username });
  if (before.status === "RESOLVED") emitToNumber(whatsappNumberId, "conversation.status_changed", { conversationId, status: "OPEN" });

  const about = { targetType: "conversation", targetId: conversationId, actor: user };
  if (taken === "takeover") {
    logAudit({
      ...about,
      action: "conversation.assigned",
      details: {
        agentId: user.id, agentUsername: user.username,
        previousAgentId: before.assignedAgentId, previousAgentUsername: before.assignedAgent?.username || null,
        takeover: true, previousAgentStatus: before.assignedAgent?.status ?? null, reason: "replied while the owner was offline",
      },
    });
    return;
  }
  if (before.status === "RESOLVED") {
    logAudit({ ...about, action: "conversation.status_changed", details: { status: "OPEN", previousStatus: "RESOLVED", reason: "a staff member wrote" } });
  }
  if (before.assignedAgentId !== Number(user.id)) {
    logAudit({ ...about, action: "conversation.claimed", details: { agentId: user.id, agentUsername: user.username, reason: "replied while unassigned" } });
  }
}

// The send failed: a message that never reached the patient doesn't keep the
// chat. Only if it's still theirs.
async function undoTake(conversation, user, { taken, before }) {
  if (!taken && !before.assignedAuto) return;
  const { count } = await prisma.conversation.updateMany({
    where: { id: conversation.id, assignedAgentId: Number(user.id) },
    data: { assignedAgentId: before.assignedAgentId, assignedAt: before.assignedAt, assignedAuto: before.assignedAuto, status: before.status },
  });
  if (!count || !taken) return;
  const conversationId = conversation.id;
  emitToNumber(conversation.whatsappNumberId, "conversation.assigned", {
    conversationId, agentId: before.assignedAgentId, agentUsername: before.assignedAgent?.username || null,
  });
  if (before.status === "RESOLVED") emitToNumber(conversation.whatsappNumberId, "conversation.status_changed", { conversationId, status: "RESOLVED" });
}

module.exports = { saveOutgoing, undoTake };
