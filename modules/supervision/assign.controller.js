const prisma = require("../../config/prisma");
const AppError = require("../../utils/AppError");
const places = require("../../utils/chatPlaces");
const { ASSIGNEE_SELECT, isAssignable } = require("../../utils/conversationAssignment");
const { setOwner, tellNewOwner } = require("../../utils/handOver");

const MAX_CHATS = 200;

// ─── POST /api/supervision/assign ───────────────────────────────────────────
// Give the ticked chats, on any line, to one person.
//   { agentId, chats: [{ id, agentId }] }
// Each chat's agentId is who had it on the supervisor's screen (null = nobody).
// One that has moved since — given automatically a moment ago, or answered — is
// left with its new agent and reported in `changed`.
const assignMany = async (req, res, next) => {
  try {
    const agent = await prisma.user.findUnique({ where: { id: Number(req.body?.agentId) || 0 }, select: { ...ASSIGNEE_SELECT, role: true, isActive: true } });
    if (!agent) return next(new AppError("Choose who to give the chats to", 400));
    if (!isAssignable(agent)) return next(new AppError("That person can't take chats (inactive, or no inbox access)", 400, "NOT_ASSIGNABLE"));

    const asked = Array.isArray(req.body.chats) ? req.body.chats : [];
    const seen = new Map(asked.map((c) => [Number(c?.id), c?.agentId ?? null]));
    const ids = [...seen.keys()].filter(Number.isInteger);
    if (ids.length === 0) return next(new AppError("Choose the chats to assign", 400));
    if (ids.length > MAX_CHATS) return next(new AppError(`Assign at most ${MAX_CHATS} chats at a time`, 400));

    const chats = await prisma.conversation.findMany({
      where: { id: { in: ids }, ...places.NOT_RESOLVED },
      select: {
        id: true, whatsappNumberId: true, assignedAgentId: true,
        assignedAgent: { select: ASSIGNEE_SELECT },
        customer: { select: { name: true, phone: true } },
      },
      orderBy: { awaitingReplySince: { sort: "asc", nulls: "last" } },
    });
    const given = [];
    const changed = [];
    for (const chat of chats) {
      if (chat.assignedAgentId === agent.id) continue; // theirs already
      if (chat.assignedAgentId === seen.get(chat.id) && (await setOwner(chat, agent, req.user))) given.push(chat);
      else changed.push(chat.id);
    }
    tellNewOwner(agent, given, req.user);
    res.status(200).json({
      success: true,
      data: { assigned: given.map((c) => c.id), changed, agent: { id: agent.id, name: agent.name, username: agent.username } },
    });
  } catch (err) {
    next(err);
  }
};

module.exports = { assignMany };
