// Who may own a conversation and who may change it — kept in one place so the
// assign endpoint, the send paths and the assignable-users list can never
// disagree about it. Sending a message takes the chat: see utils/sendGate.js.

const { roleHasPermission } = require("../config/permissions");
const AppError = require("./AppError");
const { isWaiting, waiting, needsAPerson } = require("./chatPlaces");

// The fields every assignment response and socket event carries about the owner.
const ASSIGNEE_SELECT = { id: true, name: true, username: true };

// Admins oversee the inbox: they can read and reply in any chat, but chats are
// never theirs — not by hand, not by replying, not by a flow or a hand-over.
// A role-name rule on purpose: ADMIN is "*" in config/permissions.js, so no
// permission can be taken away from it.
const NEVER_OWNS_CHATS = ["ADMIN"];
const canOwnChats = (role) => !NEVER_OWNS_CHATS.includes(role) && roleHasPermission(role, "conversation:write");

// An owner must be able to actually work the conversation: an active account
// whose role can reply — and not an admin. A marketing user (read-only inbox)
// is not assignable either.
function isAssignable(user) {
  return Boolean(user && user.isActive && canOwnChats(user.role));
}

// ── Who may change a chat ───────────────────────────────────────────────────
// Everyone who works the inbox can read every chat on their line, but a chat's
// owner decides what happens to it: its assignment, its follow-up and its
// status. Team leads (team:supervise — supervisors and admins) may change any
// chat; an unassigned chat is anyone's. The one way into a colleague's chat is
// taking it over yourself while they're away (on a break or offline) — never
// while they're online, and only once confirmed, so it can't happen by a
// mis-click. Replying in a colleague's chat has its own rules (sendGate.js).

const leadsTeam = (user) => roleHasPermission(user?.role, "team:supervise");
/** This person's Waiting list. For those who lead the team it has the After 24h ones too. */
const waitingFor = (user) => (leadsTeam(user) ? needsAPerson() : waiting());
const ownerName = (owner) => (owner ? owner.name || owner.username : "a colleague");

// ── Who may open a chat ─────────────────────────────────────────────────────
// Agents see who is in Waiting — name, reason, how long — but can't read or
// answer them: each patient goes to one agent, automatically or by a supervisor,
// so nobody picks and chooses. Supervisors and admins open everything, and an
// agent always opens their own chats. Every other chat is open to read.

/** Whether this chat is closed to `user`. Needs PLACE_FIELDS (utils/chatPlaces.js). */
const isLocked = (conversation, user) => !leadsTeam(user) && conversation.assignedAgentId !== Number(user?.id) && isWaiting(conversation);

function assertMayOpen(conversation, user) {
  if (!isLocked(conversation, user)) return;
  throw new AppError(
    "This patient is in Waiting. The chat opens for the agent it is given to.",
    403,
    "CHAT_WAITING",
  );
}

/**
 * Throws unless `user` may change this chat's follow-up or status.
 * @param conversation needs assignedAgentId; assignedAgent ({ name, username }) for the message
 */
function assertMayChangeChat(conversation, user) {
  const ownerId = conversation.assignedAgentId ?? null;
  if (ownerId === null || ownerId === user.id || leadsTeam(user)) return;
  throw new AppError(
    `This chat belongs to ${ownerName(conversation.assignedAgent)}. Only they or a supervisor can change it — take the chat over first if they're away.`,
    403,
    "NOT_YOUR_CHAT",
    { owner: conversation.assignedAgent ?? null },
  );
}

/**
 * Throws unless `user` may move this chat to `targetId` (null = unassign).
 * Returns "takeover" when it's an allowed take-over of an away colleague's chat.
 * @param conversation needs assignedAgentId and assignedAgent { id, name, username, status }
 */
function assertMayAssign(conversation, user, targetId, { confirmTakeover = false } = {}) {
  const ownerId = conversation.assignedAgentId ?? null;
  if (ownerId === null || ownerId === user.id || leadsTeam(user)) return null;

  const owner = conversation.assignedAgent;
  const who = ownerName(owner);
  if (targetId !== user.id) {
    throw new AppError(
      `This chat belongs to ${who}. Only they or a supervisor can hand it to someone else.`,
      403,
      "NOT_YOUR_CHAT",
      { owner: owner ?? null },
    );
  }
  if (owner?.status === "ONLINE") {
    throw new AppError(
      `${who} is online — ask them to hand the chat over, or ask a supervisor.`,
      403,
      "OWNER_ONLINE",
      { owner },
    );
  }
  if (!confirmTakeover) {
    throw new AppError(
      `${who} is ${owner?.status === "ON_BREAK" ? "on a break" : "offline"}. Take this chat over?`,
      409,
      "TAKEOVER_CONFIRM",
      { owner: owner ?? null },
    );
  }
  return "takeover";
}

module.exports = {
  ASSIGNEE_SELECT, isAssignable, canOwnChats,
  leadsTeam, waitingFor, isLocked, assertMayOpen, assertMayChangeChat, assertMayAssign,
};
