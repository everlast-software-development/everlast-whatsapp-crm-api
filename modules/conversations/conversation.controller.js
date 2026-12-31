const prisma = require("../../config/prisma");
const AppError = require("../../utils/AppError");
const { emitToNumber } = require("../../utils/socket");
const logAudit = require("../../utils/audit");
const { ASSIGNEE_SELECT, isAssignable, leadsTeam, waitingFor, isLocked, assertMayOpen, assertMayAssign, assertMayChangeChat } = require("../../utils/conversationAssignment");
const { setOwner, tellNewOwner } = require("../../utils/handOver");
const { autoAssign, nextFor } = require("../../utils/autoAssign");
const { noteTyping } = require("../../utils/chatPresence");
const numbers = require("../../utils/whatsappNumbers");
const { openHandoffAlerts } = require("../../utils/handoffAlert");
const places = require("../../utils/chatPlaces");
const { patientJourney, JOURNEY_FIELDS } = require("../../utils/patientJourney");
const { mayUseNumber } = require("../../middleware/whatsappNumber");
const { windowState } = require("../../utils/messagingWindow");
const { sendTypingIndicator } = require("../../utils/whatsappClient");

const VALID_STATUSES = ["OPEN", "PENDING", "RESOLVED"];

// The inbox's tabs. Where a chat belongs is decided in utils/chatPlaces.js,
// shared with the Supervision page; the list and the tab counts both read this,
// so a tab's number always matches what clicking it shows.
const FOLLOW_UP_SET = { outcome: "FOLLOW_UP" };
const VIEWS = {
  // Everything, resolved included: the All tab, and what search looks through.
  all: () => ({}),
  // Needs a person and nobody is there for them. Newest first. Agents see
  // these rows but can't open them (asRow, below), and only the ones they could
  // be given; supervisors and admins see the After 24h ones here as well.
  waiting: (req) => waitingFor(req.user),
  // The same, too late to write to freely: only a template can be sent.
  after_24h: places.after24h,
  // Chats I own: those the patient is waiting in first, then the quiet ones. A
  // quiet chat with a date set is in Follow-ups instead.
  mine: (req) => ({
    AND: [places.NOT_RESOLVED, { assignedAgentId: req.user.id }, { OR: [{ awaitingReplySince: { not: null } }, { outcome: null }, { NOT: FOLLOW_UP_SET }] }],
  }),
  // Only tapping buttons; the flow answers them.
  browsing: (req) => places.browsing(req.numberId),
  // My follow-ups: chats I own (or set to Follow up), soonest due first.
  follow_ups: (req) => ({ ...FOLLOW_UP_SET, OR: [{ assignedAgentId: req.user.id }, { assignedAgentId: null, outcomeById: req.user.id }] }),
  // Closed matters. A patient writing again reopens the chat.
  resolved: places.resolved,
  // Tabs removed on 2026-12-29, still asked for by pages opened before that.
  unassigned: (req) => waitingFor(req.user),
  campaign_replies: () => ({ AND: [places.NOT_RESOLVED, { lastCampaignId: { not: null } }] }),
};
// Postgres puts NULL first in a plain DESC sort — without `nulls: "last"`,
// every conversation that never actually got a message (e.g. a campaign
// recipient whose send failed before ever writing lastMessageAt) would rank
// above every real, active conversation.
const NEWEST = { lastMessageAt: { sort: "desc", nulls: "last" } };
const LONGEST_WAIT = { awaitingReplySince: { sort: "asc", nulls: "last" } };
// Whoever wrote last first (as on Supervision).
const NEWEST_FROM_PATIENT = [{ lastCustomerMessageAt: { sort: "desc", nulls: "last" } }, { id: "desc" }];
const ORDER = {
  waiting: NEWEST_FROM_PATIENT,
  after_24h: NEWEST_FROM_PATIENT,
  mine: [LONGEST_WAIT, NEWEST],
  browsing: [{ browsingAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
  follow_ups: { followUpAt: { sort: "asc", nulls: "last" } },
};
const VIEW_FILTERS = ["waiting", "after_24h", "browsing"];
// What a row in the inbox shows besides the chat's own columns.
const ROW = {
  customer: { select: { name: true, phone: true } },
  // status: a chat whose agent is offline says so.
  assignedAgent: { select: { ...ASSIGNEE_SELECT, status: true, isActive: true } },
  lastCampaign: { select: { id: true, name: true } },
};
// A row as `user` may see it: one that is closed to them says who is waiting,
// why and since when, but not what they wrote.
const asRow = (chat, user) => (isLocked(chat, user) ? { ...chat, lastMessage: null, locked: true } : chat);

const getAllConversations = async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const skip = (page - 1) * limit;

    // Every conversation query is scoped to the active number. Without this the
    // inbox would merge every line into one list.
    const view = req.query.view || "all";
    if (!VIEWS[view]) {
      return next(new AppError(`view must be one of: ${Object.keys(VIEWS).join(", ")}`, 400));
    }
    const where = { whatsappNumberId: req.numberId, AND: [await VIEWS[view](req)] };
    // ?reason= &wait= &closing= &campaignId= &interest= &active= &canWrite=
    if (VIEW_FILTERS.includes(view)) where.AND.push(...places.filterConditions(req.query));
    if (req.query.status) {
      if (!VALID_STATUSES.includes(req.query.status)) {
        return next(new AppError(`status must be one of: ${VALID_STATUSES.join(", ")}`, 400));
      }
      where.status = req.query.status;
    }
    if (req.query.assignedAgentId) {
      const id = Number(req.query.assignedAgentId);
      if (!Number.isInteger(id)) return next(new AppError("assignedAgentId must be a user id", 400));
      where.assignedAgentId = id;
    }
    if (req.query.lastSenderType) where.lastSenderType = req.query.lastSenderType;
    // Server-side search — the sidebar only ever loads a page at a time, so
    // filtering client-side would miss any customer outside that window.
    // Campaign-only chats (nobody has written yet) show up only when searched for.
    if (!req.query.search) where.hiddenUntilReply = false;
    if (req.query.search) {
      const search = String(req.query.search).trim();
      where.customer = {
        OR: [
          { name: { contains: search, mode: "insensitive" } },
          { phone: { contains: search } },
        ],
      };
    }

    const [conversations, total] = await Promise.all([
      prisma.conversation.findMany({
        where,
        include: ROW,
        orderBy: ORDER[view] || NEWEST,
        skip,
        take: limit,
      }),
      prisma.conversation.count({ where }),
    ]);

    res.status(200).json({
      success: true,
      data: conversations.map((c) => asRow(c, req.user)),
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/conversations/:id ─────────────────────────────────────────────
// One chat, as a row of the list: the chat on screen may not be in the tab
// that's open (opened from Contacts, an alert, or just moved to another tab).
const getConversation = async (req, res, next) => {
  try {
    const conversation = await prisma.conversation.findUnique({ where: { id: parseInt(req.params.id) || 0 }, include: ROW });
    if (!conversation || conversation.whatsappNumberId !== req.numberId) return next(new AppError("Conversation not found", 404));
    res.status(200).json({ success: true, data: asRow(conversation, req.user) });
  } catch (err) {
    next(err);
  }
};

// The numbers on the inbox's tabs. One count per tab, over the same
// definitions the list uses.
const getConversationCounts = async (req, res, next) => {
  try {
    const count = async (view, extra = {}) =>
      prisma.conversation.count({ where: { whatsappNumberId: req.numberId, hiddenUntilReply: false, AND: [await VIEWS[view](req), extra] } });
    const [all, waiting, after24h, mine, needsReply, browsing, followUps, followUpsDue] = await Promise.all([
      count("all"),
      count("waiting"),
      count("after_24h"),
      count("mine"),
      count("mine", { awaitingReplySince: { not: null } }),
      count("browsing"),
      count("follow_ups"),
      // Due now (or overdue): what the badge shows.
      count("follow_ups", { followUpAt: { lte: new Date() } }),
    ]);
    res.status(200).json({
      success: true,
      data: { all, waiting, after_24h: after24h, mine, mine_needs_reply: needsReply, browsing, follow_ups: followUps, follow_ups_due: followUpsDue },
    });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/conversations/filter-options?view=waiting|after_24h|browsing ──
// The campaigns and interests the chats on that tab have, for its filters.
const getFilterOptions = async (req, res, next) => {
  try {
    const view = req.query.view;
    if (!VIEW_FILTERS.includes(view)) return next(new AppError(`view must be one of: ${VIEW_FILTERS.join(", ")}`, 400));
    const where = { whatsappNumberId: req.numberId, hiddenUntilReply: false, AND: [await VIEWS[view](req)] };
    res.status(200).json({ success: true, data: await places.filterOptions(where) });
  } catch (err) {
    next(err);
  }
};

const getConversationMessages = async (req, res, next) => {
  try {
    const conversationId = parseInt(req.params.id);
    const conversation = await prisma.conversation.findUnique({ where: { id: conversationId } });
    // 404 rather than 403 when it belongs to another number: treating it as
    // nonexistent avoids confirming that it exists on a line the caller isn't on.
    if (!conversation || conversation.whatsappNumberId !== req.numberId) {
      return next(new AppError("Conversation not found", 404));
    }

    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));
    const skip = (page - 1) * limit;

    const [messages, total] = await Promise.all([
      prisma.message.findMany({
        where: { conversationId },
        include: {
          // Which campaign this message answers, if any — drives the
          // "Reply to <campaign>" tag on the bubble.
          campaignRecipient: { select: { campaign: { select: { id: true, name: true } } } },
          // Who on the team sent it, so every role can name them (supervisors
          // and agents can't look a user up by id).
          sender: { select: { id: true, name: true, username: true } },
          quotedMessage: {
            select: { id: true, content: true, messageType: true, senderType: true, mediaUrl: true, deletedAt: true },
          },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.message.count({ where: { conversationId } }),
    ]);

    res.status(200).json({
      success: true,
      data: messages,
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/conversations/:id/typing ─────────────────────────────────────
// An agent is typing a reply: show "typing…" to the customer on their latest
// message. This also blue-ticks it — WhatsApp offers no typing without read —
// which is why it's only sent while someone is actually writing back, never on
// merely opening the chat. At most once per 20s per chat (it lasts 25s), and
// only inside the 24-hour window, where a reply is possible at all.
const TYPING_REFRESH_MS = 20_000;
const lastTyping = new Map();
const sendConversationTyping = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const conversation = await prisma.conversation.findUnique({
      where: { id },
      select: { whatsappNumberId: true, lastCustomerMessageAt: true },
    });
    if (!conversation || conversation.whatsappNumberId !== req.numberId) {
      return next(new AppError("Conversation not found", 404));
    }
    noteTyping(id);
    const now = Date.now();
    if (now - (lastTyping.get(id) || 0) < TYPING_REFRESH_MS) return res.status(200).json({ success: true, sent: false });
    if (!windowState(conversation.lastCustomerMessageAt).open) return res.status(200).json({ success: true, sent: false });

    const latest = await prisma.message.findFirst({
      where: { conversationId: id, senderType: "CUSTOMER", whatsappMessageId: { not: null } },
      orderBy: { createdAt: "desc" },
      select: { whatsappMessageId: true },
    });
    if (!latest) return res.status(200).json({ success: true, sent: false });

    lastTyping.set(id, now);
    try {
      const credentials = await numbers.getCredentials(conversation.whatsappNumberId);
      await sendTypingIndicator({ number: credentials, messageId: latest.whatsappMessageId });
    } catch (err) {
      // Cosmetic: never surface as an error to the agent who's typing.
      console.warn("Typing indicator failed:", err.response?.data?.error?.message || err.message);
      return res.status(200).json({ success: true, sent: false });
    }
    res.status(200).json({ success: true, sent: true });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/conversations/:id/profile ─────────────────────────────────────
// Everything the chat's contact panel shows, in one request: the customer,
// what flows collected from them, the chat's media, docs and
// links, and the campaigns they received.
const URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;
// ─── GET /api/conversations/handoff-alerts ──────────────────────────────────
// Patients on every line this person may use who asked for a person, are still
// waiting and are theirs to answer (or, for a supervisor, to assign) — so
// someone who logs in later sees the alerts they missed.
const getHandoffAlerts = async (req, res, next) => {
  try {
    const lines = (await numbers.getAll()).filter((l) => mayUseNumber(req.user, l));
    res.status(200).json({ success: true, data: await openHandoffAlerts(lines.map((l) => l.id), req.user) });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/conversations/line-counts ─────────────────────────────────────
// Every active line at once — so nobody has to switch to another line to see
// that it has unread chats or patients waiting. People only browsing aren't
// unread work.
const getLineCounts = async (req, res, next) => {
  try {
    const lines = (await numbers.getAll()).filter((l) => mayUseNumber(req.user, l));
    // Work this person can do something about: an agent's own chats; for those
    // who lead the team, everyone's.
    const mine = leadsTeam(req.user) ? {} : { assignedAgentId: req.user.id };
    const waitingHere = leadsTeam(req.user) ? waitingFor(req.user) : { ...places.NOT_RESOLVED, awaitingReplySince: { not: null } };
    const perLine = (where) => prisma.conversation.groupBy({ by: ["whatsappNumberId"], where: { whatsappNumberId: { in: lines.map((l) => l.id) }, AND: [where, mine] }, _count: { _all: true } });
    const [unread, waiting] = await Promise.all([perLine(places.UNREAD), perLine(waitingHere)]);
    const m = (rows) => new Map(rows.map((r) => [r.whatsappNumberId, r._count._all]));
    const u = m(unread), w = m(waiting);
    res.status(200).json({
      success: true,
      data: lines.map((l) => ({ id: l.id, label: l.label, unreadChats: u.get(l.id) || 0, waiting: w.get(l.id) || 0 })),
    });
  } catch (err) {
    next(err);
  }
};

const getConversationProfile = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const conversation = await prisma.conversation.findUnique({
      where: { id },
      select: {
        id: true, whatsappNumberId: true, status: true, createdAt: true, lastCustomerMessageAt: true,
        awaitingReplySince: true, lastAgentReplyAt: true,
        outcome: true, outcomeAt: true, followUpAt: true,
        outcomeBy: { select: { id: true, name: true, username: true } },
        assignedAgent: { select: ASSIGNEE_SELECT },
        customer: true,
      },
    });
    if (!conversation || conversation.whatsappNumberId !== req.numberId) {
      return next(new AppError("Conversation not found", 404));
    }
    const customerId = conversation.customer.id;
    const notDeleted = { conversationId: id, deletedAt: null };

    const [runs, mediaRows, mediaCounts, linkRows, campaigns, optOut, messageCount, notes] = await Promise.all([
      prisma.flowRun.findMany({
        where: { conversationId: id },
        orderBy: { startedAt: "desc" },
        take: 20,
        select: { id: true, status: true, startedAt: true, completedAt: true, data: true, flow: { select: { id: true, name: true } } },
      }),
      prisma.message.findMany({
        where: { ...notDeleted, messageType: { in: ["IMAGE", "VIDEO", "DOCUMENT", "AUDIO"] } },
        orderBy: { createdAt: "desc" },
        take: 60,
        select: { id: true, messageType: true, mediaUrl: true, content: true, senderType: true, createdAt: true },
      }),
      prisma.message.groupBy({
        by: ["messageType"],
        where: { ...notDeleted, messageType: { in: ["IMAGE", "VIDEO", "DOCUMENT", "AUDIO"] } },
        _count: { _all: true },
      }),
      prisma.message.findMany({
        where: { ...notDeleted, content: { contains: "http" } },
        orderBy: { createdAt: "desc" },
        take: 80,
        select: { id: true, content: true, senderType: true, createdAt: true },
      }),
      prisma.campaignRecipient.findMany({
        where: { customerId, status: "SENT", campaign: { whatsappNumberId: conversation.whatsappNumberId } },
        orderBy: { sentAt: "desc" },
        take: 10,
        select: { sentAt: true, repliedAt: true, campaign: { select: { id: true, name: true } } },
      }),
      prisma.customerOptOut.findFirst({
        where: { customerId, whatsappNumberId: conversation.whatsappNumberId },
        select: { optedOutAt: true, source: true },
      }),
      prisma.message.count({ where: notDeleted }),
      prisma.conversationNote.findMany({
        where: { conversationId: id },
        orderBy: { createdAt: "desc" },
        take: 50,
        include: { author: { select: { id: true, name: true, username: true } } },
      }),
    ]);

    // Links: every URL a person would see in the chat, newest first, once each.
    // Template/flow messages store JSON; only their visible text and link
    // buttons count — not the image addresses in their headers and cards.
    const visibleText = (content) => {
      try {
        const p = JSON.parse(content);
        if (p && typeof p === "object") {
          const parts = [p.body, p.footer, p.header];
          for (const b of p.buttons || []) if (b && b.url) parts.push(b.url);
          for (const c of p.cards || []) {
            parts.push(c.body);
            for (const b of c.buttons || []) if (b && b.url) parts.push(b.url);
          }
          return parts.filter(Boolean).join("\n");
        }
      } catch {
        // plain text
      }
      return String(content || "");
    };
    const seen = new Set();
    const links = [];
    for (const m of linkRows) {
      for (const url of visibleText(m.content).match(URL_RE) || []) {
        const clean = url.replace(/[.,;:!?]+$/, "");
        if (seen.has(clean)) continue;
        seen.add(clean);
        links.push({ messageId: m.id, url: clean, senderType: m.senderType, createdAt: m.createdAt });
      }
    }

    // What each flow visit collected; visits that collected nothing are left out.
    const responses = runs
      .map((r) => ({
        id: r.id,
        flow: r.flow,
        status: r.status,
        startedAt: r.startedAt,
        completedAt: r.completedAt,
        answers: (r.data && r.data.answers) || {},
      }))
      .filter((r) => Object.keys(r.answers).length > 0);

    res.status(200).json({
      success: true,
      data: {
        customer: conversation.customer,
        conversation: {
          id: conversation.id,
          status: conversation.status,
          createdAt: conversation.createdAt,
          lastCustomerMessageAt: conversation.lastCustomerMessageAt,
          assignedAgent: conversation.assignedAgent,
          messageCount,
          awaitingReplySince: conversation.awaitingReplySince,
          lastAgentReplyAt: conversation.lastAgentReplyAt,
          outcome: conversation.outcome,
          outcomeAt: conversation.outcomeAt,
          outcomeBy: conversation.outcomeBy,
          followUpAt: conversation.followUpAt,
        },
        notes,
        optOut,
        responses,
        media: mediaRows,
        mediaCounts: Object.fromEntries(mediaCounts.map((g) => [g.messageType, g._count._all])),
        links: links.slice(0, 50),
        campaigns: campaigns.map((c) => ({ id: c.campaign.id, name: c.campaign.name, sentAt: c.sentAt, repliedAt: c.repliedAt })),
      },
    });
  } catch (err) {
    next(err);
  }
};

const markConversationRead = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const existing = await prisma.conversation.findUnique({
      where: { id },
      select: { whatsappNumberId: true },
    });
    if (!existing || existing.whatsappNumberId !== req.numberId) {
      return next(new AppError("Conversation not found", 404));
    }

    const conversation = await prisma.conversation.update({
      where: { id },
      data: { unreadCount: 0 },
    });

    emitToNumber(existing.whatsappNumberId, "conversation.updated", { conversationId: id });

    res.status(200).json({ success: true, data: conversation });
  } catch (err) {
    if (err.code === "P2025") return next(new AppError("Conversation not found", 404));
    next(err);
  }
};

const assignConversation = async (req, res, next) => {
  try {
    const conversationId = parseInt(req.params.id);
    const { agentId } = req.body;

    // null / missing / "" / 0 all mean "unassign". Anything else must be a real
    // integer id — "abc" used to reach Prisma as NaN and surface as a 500.
    const unassign = agentId === null || agentId === undefined || agentId === "" || agentId === 0;
    const targetId = unassign ? null : Number(agentId);
    if (!unassign && !Number.isInteger(targetId)) {
      return next(new AppError("agentId must be a user id, or null to unassign", 400));
    }

    const existing = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: {
        id: true,
        whatsappNumberId: true,
        assignedAgentId: true,
        customer: { select: { name: true, phone: true } },
        // status: a colleague's chat can only be taken over while they're away.
        assignedAgent: { select: { ...ASSIGNEE_SELECT, status: true } },
      },
    });
    if (!existing || existing.whatsappNumberId !== req.numberId) {
      return next(new AppError("Conversation not found", 404));
    }

    let agent = null;
    if (targetId !== null) {
      agent = await prisma.user.findUnique({
        where: { id: targetId },
        select: { ...ASSIGNEE_SELECT, role: true, isActive: true },
      });
      if (!agent) return next(new AppError("Agent not found", 404));
      // Only someone who can actually work the conversation: an active account
      // whose role can reply. Previously any user row was accepted, including
      // deactivated accounts and read-only marketing users.
      if (!isAssignable(agent)) {
        return next(new AppError("That user can't be assigned conversations", 400, "NOT_ASSIGNABLE"));
      }
    }

    const include = {
      customer: { select: { name: true, phone: true } },
      assignedAgent: { select: ASSIGNEE_SELECT },
    };

    // Re-assigning the current owner changes nothing, so it emits and audits
    // nothing either.
    if (existing.assignedAgentId === targetId) {
      const unchanged = await prisma.conversation.findUnique({ where: { id: conversationId }, include });
      return res.status(200).json({ success: true, data: unchanged });
    }

    // Someone changed the owner since this person last saw the chat: say so
    // instead of silently overwriting their decision. `expectedAgentId` is the
    // owner the requester's screen showed (null = unassigned); omitted = no check.
    const changedUnderneath = (current) => {
      const who = current ? current.name || current.username : "nobody";
      return new AppError(
        `Someone just changed this chat's owner — it's now assigned to ${who}. Check before reassigning.`,
        409,
        "ASSIGNMENT_CHANGED",
        { assignee: current ?? null },
      );
    };
    const expectedGiven = Object.prototype.hasOwnProperty.call(req.body, "expectedAgentId");
    const expected = req.body.expectedAgentId === null || req.body.expectedAgentId === undefined ? null : Number(req.body.expectedAgentId);
    if (expectedGiven && expected !== existing.assignedAgentId) {
      return next(changedUnderneath(existing.assignedAgent));
    }

    // The owner (or a supervisor) decides. A colleague may only take it over
    // for themselves while the owner is away, and only once confirmed.
    const takeover = assertMayAssign(existing, req.user, targetId, { confirmTakeover: req.body.confirmTakeover === true });

    // Two people reassigning at the same moment — exactly one wins, the other is told.
    // A take-over: from a colleague who was away (on a break / offline).
    const changed = await setOwner(existing, agent, req.user, takeover ? { takeover: true, previousAgentStatus: existing.assignedAgent?.status ?? null } : {});
    if (!changed) {
      const now = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { assignedAgent: { select: ASSIGNEE_SELECT } } });
      return next(changedUnderneath(now?.assignedAgent ?? null));
    }
    if (agent) tellNewOwner(agent, [existing], req.user);
    // Let go with the patient still waiting: another agent gets it.
    else autoAssign(conversationId, { reason: "waiting" });
    const conversation = await prisma.conversation.findUnique({ where: { id: conversationId }, include });

    res.status(200).json({ success: true, data: conversation });
  } catch (err) {
    if (err.code === "P2025") return next(new AppError("Conversation not found", 404));
    next(err);
  }
};

const STATUS_SELECT = {
  ...places.PLACE_FIELDS, id: true, whatsappNumberId: true, lastCustomerMessageAt: true,
  assignedAgent: { select: { ...ASSIGNEE_SELECT, status: true, isActive: true } },
};

// Resolving closes the matter: nobody is "waiting" on a resolved chat, nobody
// is browsing in it and nobody owns it. If the patient writes again it starts
// fresh in Waiting (webhook.controller.js).
const RESOLVED_DATA = {
  awaitingReplySince: null, handedOffAt: null, browsingAt: null, reopenedAt: null,
  assignedAgentId: null, assignedAt: null, assignedAuto: false,
};

// Set a chat's status, tell the open screens, and record it. `chat`: STATUS_SELECT.
async function applyStatus(chat, status, user) {
  const conversationId = chat.id;
  const conversation = await prisma.conversation.update({
    where: { id: conversationId },
    data: { status, ...(status === "RESOLVED" ? RESOLVED_DATA : {}) },
    include: {
      customer: { select: { name: true, phone: true } },
      assignedAgent: { select: ASSIGNEE_SELECT },
    },
  });

  const unassigned = chat.assignedAgentId !== null && conversation.assignedAgentId === null;
  emitToNumber(chat.whatsappNumberId, "conversation.status_changed", { conversationId, status });
  if (unassigned) emitToNumber(chat.whatsappNumberId, "conversation.assigned", { conversationId, agentId: null, agentUsername: null });
  // So the tabs re-evaluate — a resolved chat leaves every work list.
  emitToNumber(chat.whatsappNumberId, "conversation.updated", { conversationId });

  logAudit({
    action: "conversation.status_changed",
    actor: user,
    targetType: "conversation",
    targetId: conversationId,
    details: {
      status,
      previousStatus: chat.status,
      ...(unassigned ? { previousAgentId: chat.assignedAgentId, previousAgentUsername: chat.assignedAgent?.username || null } : {}),
    },
  });
  return conversation;
}

const changeConversationStatus = async (req, res, next) => {
  try {
    const conversationId = parseInt(req.params.id);
    const { status } = req.body;

    if (!status || !VALID_STATUSES.includes(status)) {
      return next(new AppError(`Status must be one of: ${VALID_STATUSES.join(", ")}`, 400));
    }

    const chat = await prisma.conversation.findUnique({ where: { id: conversationId }, select: STATUS_SELECT });
    if (!chat || chat.whatsappNumberId !== req.numberId) {
      return next(new AppError("Conversation not found", 404));
    }
    // Only the chat's owner (or a supervisor) closes or reopens it.
    assertMayChangeChat(chat, req.user);

    // Setting the status it already has changes nothing: no emit, no audit.
    if (chat.status === status) {
      const unchanged = await prisma.conversation.findUnique({
        where: { id: conversationId },
        include: { customer: { select: { name: true, phone: true } }, assignedAgent: { select: ASSIGNEE_SELECT } },
      });
      return res.status(200).json({ success: true, data: unchanged });
    }

    const updated = await applyStatus(chat, status, req.user);
    nextFor(req.user);
    res.status(200).json({ success: true, data: updated });
  } catch (err) {
    if (err.code === "P2025") return next(new AppError("Conversation not found", 404));
    next(err);
  }
};

// ─── POST /api/conversations/resolve ────────────────────────────────────────
// Resolve the chats ticked in My chats.
//   { chats: [{ id, lastCustomerMessageAt }] }
// lastCustomerMessageAt is the patient's last message on the agent's screen: a
// chat where they have written since is left open, so a new question is never
// closed unread.
const MAX_BULK_RESOLVE = 200;
const resolveMany = async (req, res, next) => {
  try {
    const asked = Array.isArray(req.body?.chats) ? req.body.chats : [];
    const seenAt = new Map(asked.map((c) => [Number(c?.id), c?.lastCustomerMessageAt ? new Date(c.lastCustomerMessageAt).getTime() : 0]));
    const ids = [...seenAt.keys()].filter(Number.isInteger);
    if (ids.length === 0) return next(new AppError("Choose the chats to resolve", 400));
    if (ids.length > MAX_BULK_RESOLVE) return next(new AppError(`Resolve at most ${MAX_BULK_RESOLVE} chats at a time`, 400));

    const chats = await prisma.conversation.findMany({ where: { id: { in: ids }, whatsappNumberId: req.numberId, ...places.NOT_RESOLVED }, select: STATUS_SELECT });
    const resolved = [];
    const wroteAgain = [];
    const notYours = [];
    for (const chat of chats) {
      try {
        assertMayOpen(chat, req.user);
        assertMayChangeChat(chat, req.user);
      } catch {
        notYours.push(chat.id);
        continue;
      }
      if ((chat.lastCustomerMessageAt?.getTime() ?? 0) > seenAt.get(chat.id)) {
        wroteAgain.push(chat.id);
        continue;
      }
      await applyStatus(chat, "RESOLVED", req.user);
      resolved.push(chat.id);
    }
    if (resolved.length) nextFor(req.user);
    res.status(200).json({ success: true, data: { resolved, wroteAgain, notYours } });
  } catch (err) {
    next(err);
  }
};

const createOrGetConversation = async (req, res, next) => {
  try {
    const { customerId } = req.body;
    if (!customerId) return next(new AppError("customerId is required", 400));

    const customer = await prisma.customer.findUnique({ where: { id: parseInt(customerId) } });
    if (!customer || customer.isActive === false) return next(new AppError("Customer not found", 404));

    // One conversation per (customer, number) — a customer talking to two of our
    // lines has two independent threads, each with its own 24-hour window.
    const existing = await prisma.conversation.findUnique({
      where: {
        customerId_whatsappNumberId: {
          customerId: parseInt(customerId),
          whatsappNumberId: req.numberId,
        },
      },
      include: {
        customer: { select: { name: true, phone: true } },
        assignedAgent: { select: { ...ASSIGNEE_SELECT, status: true, isActive: true } },
      },
    });
    if (existing) return res.status(200).json({ success: true, data: asRow(existing, req.user), created: false });

    // Create fresh conversation
    const conversation = await prisma.conversation.create({
      data: {
        customerId: parseInt(customerId),
        whatsappNumberId: req.numberId,
        status: "OPEN",
        unreadCount: 0,
      },
      include: {
        customer: { select: { name: true, phone: true } },
        assignedAgent: { select: ASSIGNEE_SELECT },
      },
    });

    emitToNumber(req.numberId, "conversation.created", { conversationId: conversation.id });

    logAudit({
      action: "conversation.created",
      actor: req.user,
      targetType: "conversation",
      targetId: conversation.id,
      details: { customerId: conversation.customerId, whatsappNumberId: req.numberId, initiatedBy: "agent" },
    });

    res.status(201).json({ success: true, data: conversation, created: true });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/conversations/:id/ai-handoff ──────────────────────────────────
// The store's AI's latest hand-over in this chat (utils/aiAssistant.js): when,
// and the store's summary of what the customer needs — for the banner at the
// top of the chat. null when the AI hasn't handed it over (in the last week).
const getAiHandoff = async (req, res, next) => {
  try {
    const conversationId = parseInt(req.params.id);
    const conversation = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { whatsappNumberId: true, aiHandedOffAt: true },
    });
    if (!conversation || conversation.whatsappNumberId !== req.numberId) return next(new AppError("Conversation not found", 404));
    const at = conversation.aiHandedOffAt;
    if (!at || Date.now() - at.getTime() > 7 * 24 * 60 * 60 * 1000) return res.json({ success: true, data: null });
    // The turn that handed over is recorded at the same moment (a few seconds' slack).
    const turn = await prisma.aiReply.findFirst({
      where: { conversationId, outcome: { in: ["HANDED_OFF", "ERROR"] }, createdAt: { gte: new Date(at.getTime() - 60 * 1000) } },
      orderBy: { createdAt: "desc" },
      select: { outcome: true, reason: true, createdAt: true },
    });
    res.json({
      success: true,
      data: {
        at,
        // HANDED_OFF: the store's summary. ERROR: the store didn't answer (or answered badly).
        kind: turn?.outcome === "ERROR" ? "error" : "handover",
        summary: turn?.outcome === "HANDED_OFF" ? turn.reason || null : null,
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/conversations/:id/journey ─────────────────────────────────────
// The campaign, taps and answers that led to this chat, and when they asked for
// an agent (utils/patientJourney.js). null when there is nothing to show.
const getJourney = async (req, res, next) => {
  try {
    const conversation = await prisma.conversation.findUnique({ where: { id: parseInt(req.params.id) || 0 }, select: JOURNEY_FIELDS });
    if (!conversation || conversation.whatsappNumberId !== req.numberId) return next(new AppError("Conversation not found", 404));
    res.status(200).json({ success: true, data: await patientJourney(conversation) });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getAiHandoff,
  getJourney,
  getFilterOptions,
  resolveMany,
  getHandoffAlerts,
  getLineCounts,
  getAllConversations,
  getConversation,
  getConversationCounts,
  getConversationMessages,
  markConversationRead,
  sendConversationTyping,
  getConversationProfile,
  assignConversation,
  changeConversationStatus,
  createOrGetConversation,
};
