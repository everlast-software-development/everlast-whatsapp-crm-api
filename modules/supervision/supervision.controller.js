const { Prisma } = require("@prisma/client");
const prisma = require("../../config/prisma");
const AppError = require("../../utils/AppError");
const { workingMinutesBetween } = require("../../utils/workingTime");
const { getQuietHoursConfig, localMinuteOfDay } = require("../../utils/quietHours");
const { isAdminRole } = require("../../config/permissions");
const numbers = require("../../utils/whatsappNumbers");
const places = require("../../utils/chatPlaces");
const { patientJourney } = require("../../utils/patientJourney");

// The Supervision page: how every agent and every chat is doing, across all
// WhatsApp numbers (a supervisor manages the whole team, whichever line a
// patient wrote to). Pass ?numberId= to narrow to one line.

// A patient waiting this long (working time) for a reply is "no follow-up".
const SLA_MINUTES = 30;
// Messages per page in a chat's timeline ("Load older messages" fetches more).
const MESSAGE_PAGE = 100;
// Flow runs idle this long without finishing count as dropped halfway.
const STALLED_FLOW_MS = 60 * 60 * 1000;
// A flow run keeps its collected answers under data.answers.
const answersOf = (data) => (data && typeof data === "object" && data.answers && typeof data.answers === "object" ? data.answers : {});

const PERSON = { select: { id: true, name: true, username: true } };
// A chat's owner: the page says when they are offline.
const OWNER = { select: { id: true, name: true, username: true, status: true } };
// What a chat's timeline shows of each message (the failure reason included).
const MESSAGE_SELECT = { id: true, senderType: true, content: true, messageType: true, mediaUrl: true, status: true, errorCode: true, errorTitle: true, createdAt: true, sender: PERSON };

// Midnight today in the clinic's time zone.
function startOfLocalDay(now = new Date()) {
  const { timezone } = getQuietHoursConfig();
  const m = localMinuteOfDay(now, timezone);
  const startOfMinute = Math.floor(now.getTime() / 60000) * 60000;
  return new Date(startOfMinute - m * 60000);
}

const numberFilter = (req) => {
  const id = parseInt(req.query.numberId);
  return Number.isInteger(id) ? { whatsappNumberId: id } : {};
};

const flowState = (run, now = Date.now()) => {
  if (!run) return null;
  const stalled = run.status === "ACTIVE" && now - new Date(run.updatedAt).getTime() > STALLED_FLOW_MS;
  return {
    id: run.id,
    flowName: run.flow?.name || null,
    status: stalled ? "STALLED" : run.status,
    // Dropped = left before finishing and wasn't handed to the team.
    droppedHalfway: stalled || run.status === "EXPIRED" || run.status === "STOPPED",
    answers: answersOf(run.data),
    startedAt: run.startedAt,
    updatedAt: run.updatedAt,
  };
};

// Each time a patient started waiting (their first message after anyone else
// spoke) since `since`, with the first staff reply after it. Waits the flow
// bot answered first are left out — the bot handled them.
async function responseTimes(since, numberWhere, until = null) {
  const numberId = numberWhere.whatsappNumberId || null;
  const rows = await prisma.$queryRaw`
    WITH m AS (
      SELECT msg.id, msg."conversationId", msg."senderType", msg."createdAt",
             LAG(msg."senderType") OVER (PARTITION BY msg."conversationId" ORDER BY msg."createdAt", msg.id) AS prev
      FROM "Message" msg
      JOIN "Conversation" c ON c.id = msg."conversationId"
      WHERE msg."createdAt" >= ${new Date(since.getTime() - 7 * 24 * 60 * 60 * 1000)}
        AND (${numberId}::int IS NULL OR c."whatsappNumberId" = ${numberId}::int)
    )
    SELECT s."conversationId", s."createdAt" AS "askedAt",
           r."createdAt" AS "repliedAt", r."senderId" AS "agentId", r."senderType" AS "replyType"
    FROM m s
    LEFT JOIN LATERAL (
      SELECT x."createdAt", x."senderId", x."senderType"
      FROM "Message" x
      WHERE x."conversationId" = s."conversationId"
        AND x."createdAt" > s."createdAt"
        AND (x."senderType" = 'BOT' OR (x."senderType" = 'AGENT' AND x."senderId" IS NOT NULL))
      ORDER BY x."createdAt" ASC
      LIMIT 1
    ) r ON TRUE
    WHERE s."senderType" = 'CUSTOMER'
      AND (s.prev IS NULL OR s.prev <> 'CUSTOMER')
      AND s."createdAt" >= ${since}
      AND (${until}::timestamp IS NULL OR s."createdAt" < ${until}::timestamp)`;
  return rows
    .filter((r) => r.replyType !== "BOT")
    .map((r) => ({
      conversationId: r.conversationId,
      askedAt: r.askedAt,
      repliedAt: r.repliedAt,
      agentId: r.agentId,
      minutes: r.repliedAt ? workingMinutesBetween(r.askedAt, r.repliedAt) : null,
    }));
}

const avg = (list) => (list.length ? Math.round(list.reduce((a, b) => a + b, 0) / list.length) : null);

// ─── GET /api/supervision/overview ──────────────────────────────────────────
const getOverview = async (req, res, next) => {
  try {
    const now = new Date();
    const today = startOfLocalDay(now);
    const where = numberFilter(req);

    // Waits from the last week, so a patient who wrote last night (quiet
    // hours) and was answered this morning counts as answered today.
    const weekAgo = new Date(today.getTime() - 7 * 24 * 60 * 60 * 1000);
    const answeredNotResolved = {
      AND: [places.withAgents(), { awaitingReplySince: null, lastAgentReplyAt: { not: null } }, { OR: [{ outcome: null }, { NOT: { outcome: "FOLLOW_UP" } }] }],
    };
    const [waitingChats, ownedWaiting, followUpsDue, flowRunsToday, people, assignedOpen, quietOpen, repliesToday, recentResponses, unreadChats, browsingChats] = await Promise.all([
      // Nobody is there for them: no owner, or their agent is offline. A
      // supervisor's Waiting tab, on every line: the After 24h ones too.
      prisma.conversation.findMany({
        where: { ...where, AND: [places.needsAPerson()] },
        select: { id: true, customerId: true, awaitingReplySince: true, assignedAgentId: true, lastCustomerMessageAt: true },
      }),
      // Patients waiting in a chat an agent owns, whether they are here or not.
      prisma.conversation.findMany({
        where: { ...where, AND: [places.withAgents(), { awaitingReplySince: { not: null } }] },
        select: { id: true, customerId: true, awaitingReplySince: true, assignedAgentId: true },
      }),
      prisma.conversation.count({
        where: { ...where, outcome: "FOLLOW_UP", followUpAt: { lte: new Date(today.getTime() + 24 * 60 * 60 * 1000) } },
      }),
      prisma.flowRun.findMany({
        where: { updatedAt: { gte: today }, ...(where.whatsappNumberId ? { conversation: { whatsappNumberId: where.whatsappNumberId } } : {}) },
        select: { id: true, status: true, data: true, updatedAt: true, conversation: { select: { outcome: true } } },
      }),
      // The team: agents and supervisors. Only an admin sees the admins (their
      // own card included); a supervisor doesn't supervise them.
      prisma.user.findMany({
        where: { isActive: true, role: { in: isAdminRole(req.user.role) ? ["ADMIN", "AGENT", "SUPERVISOR"] : ["AGENT", "SUPERVISOR"] } },
        select: { id: true, name: true, username: true, role: true, status: true, lastActiveAt: true },
        orderBy: [{ role: "asc" }, { name: "asc" }],
      }),
      prisma.conversation.groupBy({
        by: ["assignedAgentId"],
        where: { ...where, AND: [places.withAgents()] },
        _count: { _all: true },
      }),
      // Answered, the patient is quiet, and the chat is still open: to resolve
      // (or give a follow-up date). What each agent's card counts.
      prisma.conversation.groupBy({ by: ["assignedAgentId"], where: { ...where, ...answeredNotResolved }, _count: { _all: true } }),
      prisma.message.groupBy({
        by: ["senderId"],
        where: { senderType: "AGENT", senderId: { not: null }, createdAt: { gte: today }, ...(where.whatsappNumberId ? { conversation: { whatsappNumberId: where.whatsappNumberId } } : {}) },
        _count: { _all: true },
        _max: { createdAt: true },
      }),
      responseTimes(weekAgo, where),
      // Patient messages nobody on the team has opened yet (opening the chat
      // clears its count), as the inbox counts them: not in closed chats, and
      // not from people who are only browsing.
      prisma.conversation.findMany({
        where: { ...where, ...places.UNREAD },
        select: { assignedAgentId: true, unreadCount: true },
      }),
      prisma.conversation.findMany({ where: { ...where, AND: [await places.browsing(where.whatsappNumberId)] }, select: { customerId: true } }),
    ]);
    // The demo accounts of the documentation screenshots never mix with the team.
    const agents = people.filter((u) => numbers.isDemoUser(u) === numbers.isDemoUser(req.user));
    // Today's waits (patients who wrote today), for the response-time numbers.
    const responses = recentResponses.filter((r) => r.askedAt >= today);
    // Patients answered today, whenever they wrote: one per wait a person on
    // the team replied to, however many messages that reply took.
    const answeredToday = recentResponses.filter((r) => r.repliedAt && r.repliedAt >= today && r.agentId);
    const unreadOf = (list) => ({ chats: list.length, messages: list.reduce((n, c) => n + c.unreadCount, 0) });

    const withMinutes = (list) => list.map((c) => ({ ...c, minutes: workingMinutesBetween(c.awaitingReplySince, now) }));
    const waiting = withMinutes(waitingChats);
    const owned = withMinutes(ownedWaiting);
    const inTime = waiting.filter((c) => !places.isAfter24h(c));
    const nobodyThere = new Set(waiting.map((c) => c.id));
    const ownerHere = owned.filter((c) => !nobodyThere.has(c.id));
    // A patient on two lines counts once.
    const patients = (list) => new Set(list.map((c) => c.customerId)).size;
    const isOver = (c) => c.minutes >= SLA_MINUTES;
    const longest = (list) => list.reduce((m, c) => Math.max(m, c.minutes), 0);
    const runs = flowRunsToday.map((r) => ({ ...r, state: flowState({ ...r, flow: null }, now.getTime()) }));

    const assignedMap = new Map(assignedOpen.map((g) => [g.assignedAgentId, g._count._all]));
    const quietMap = new Map(quietOpen.map((g) => [g.assignedAgentId, g._count._all]));
    const repliesMap = new Map(repliesToday.map((g) => [g.senderId, g._count._all]));
    const lastReplyMap = new Map(repliesToday.map((g) => [g.senderId, g._max.createdAt]));
    const answered = responses.filter((r) => r.minutes !== null);

    const board = agents.map((a) => {
      const mine = answered.filter((r) => r.agentId === a.id).map((r) => r.minutes);
      const unread = unreadOf(unreadChats.filter((c) => c.assignedAgentId === a.id));
      return {
        ...a,
        // Admins answer patients but chats are never theirs.
        isAdmin: isAdminRole(a.role),
        openChats: assignedMap.get(a.id) || 0,
        answeredNotResolved: quietMap.get(a.id) || 0,
        answeredToday: answeredToday.filter((r) => r.agentId === a.id).length,
        unreadChats: unread.chats,
        unreadMessages: unread.messages,
        waiting: owned.filter((c) => c.assignedAgentId === a.id).length,
        waitingOverSla: owned.filter((c) => c.assignedAgentId === a.id && isOver(c)).length,
        repliesToday: repliesMap.get(a.id) || 0,
        lastReplyAt: lastReplyMap.get(a.id) || null,
        avgResponseMinutes: avg(mine),
      };
    });

    res.status(200).json({
      success: true,
      data: {
        slaMinutes: SLA_MINUTES,
        generatedAt: now,
        kpis: {
          waiting: patients(waiting),
          waitingOverSla: patients(waiting.filter(isOver)),
          unassignedWaiting: patients(waiting.filter((c) => !c.assignedAgentId)),
          // Their agent is offline: in Waiting too, so anyone can answer.
          agentOfflineWaiting: patients(waiting.filter((c) => c.assignedAgentId)),
          longestWaitMinutes: longest(waiting),
          // Of those waiting, the ones nobody answered within 24 hours: also a
          // tab of their own.
          after24h: patients(waiting.filter(places.isAfter24h)),
          goneCold: patients(waiting.filter(places.isAfter24h)), // its name before 2026-12-29, for pages opened before that
          // The others, who can still be written to freely: the wall screen.
          waitingInTime: patients(inTime),
          waitingInTimeOverSla: patients(inTime.filter(isOver)),
          longestInTimeMinutes: longest(inTime),
          // Waiting in a chat whose agent is here: that agent's to answer. An
          // offline agent's are in the two above.
          waitingWithAgents: patients(ownerHere),
          waitingWithAgentsOverSla: patients(ownerHere.filter(isOver)),
          answeredNotResolved: quietOpen.reduce((n, g) => n + g._count._all, 0),
          browsing: patients(browsingChats),
          droppedHalfwayToday: runs.filter((r) => r.state.droppedHalfway).length,
          flowsStartedToday: runs.length,
          followUpsDue,
          avgFirstResponseMinutes: avg(answered.map((r) => r.minutes)),
          unansweredToday: responses.filter((r) => r.minutes === null).length,
          answeredToday: answeredToday.length,
          unreadChats: unreadOf(unreadChats).chats,
          unreadMessages: unreadOf(unreadChats).messages,
          unreadUnassignedChats: unreadChats.filter((c) => !c.assignedAgentId).length,
        },
        agents: board,
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/supervision/conversations ─────────────────────────────────────
// ?filter= waiting | after_24h | with_agents | browsing | follow_up | resolved | all
//   waiting:  &reason= &wait= &closing= &campaignId=   (after_24h: &reason= &campaignId=)
//             &sort=longest: the longest wait first; else the newest message
//             &late=0: without the After 24h ones (both for the wall screen)
//   browsing: &interest= &campaignId= &active= &canWrite= &halfway=1
// &agentId= <id> | unassigned   &numberId=   &search=   &days=   &page=
// The places are the inbox's own (utils/chatPlaces.js): Waiting has the After 24h
// ones too, as in a supervisor's inbox. One row per PATIENT: if
// they match on two lines, the first chat is the row and the others ride along
// in `otherChats`. Pages count patients.
const NEWEST = [{ lastMessageAt: { sort: "desc", nulls: "last" } }, { id: "desc" }];
const LONGEST_WAIT = { awaitingReplySince: { sort: "asc", nulls: "last" } };
// Whoever wrote last first.
const NEWEST_FROM_PATIENT = [{ lastCustomerMessageAt: { sort: "desc", nulls: "last" } }, { id: "desc" }];
const PLACES = {
  waiting: { where: places.needsAPerson, orderBy: NEWEST_FROM_PATIENT, filters: true },
  after_24h: { where: places.after24h, orderBy: NEWEST_FROM_PATIENT, filters: true },
  // Patients still waiting for their agent first.
  with_agents: { where: places.withAgents, orderBy: [LONGEST_WAIT, ...NEWEST] },
  browsing: { where: places.browsing, orderBy: [{ browsingAt: { sort: "desc", nulls: "last" } }, { id: "desc" }], filters: true },
  follow_up: { where: places.followUps, orderBy: [{ followUpAt: "asc" }, { id: "asc" }] },
  resolved: { where: places.resolved, orderBy: NEWEST },
  all: { where: () => ({}), orderBy: NEWEST },
};

// Chats whose latest flow run was left before the end.
async function droppedHalfwayIds(now) {
  const runs = await prisma.$queryRaw`
    SELECT DISTINCT ON (fr."conversationId") fr."conversationId", fr.status, fr.data, fr."updatedAt"
    FROM "FlowRun" fr
    ORDER BY fr."conversationId", fr."startedAt" DESC`;
  return runs.filter((r) => flowState(r, now.getTime()).droppedHalfway).map((r) => r.conversationId);
}

// What narrows every tab alike: the line, the agent, the period and the search.
function scopeFilter(req) {
  const where = { ...numberFilter(req) };
  if (req.query.agentId === "unassigned") where.assignedAgentId = null;
  else if (Number.isInteger(parseInt(req.query.agentId))) where.assignedAgentId = parseInt(req.query.agentId);
  // ?days= : only chats with a message in the last N days (any tab).
  const days = parseInt(req.query.days);
  if (Number.isInteger(days) && days > 0) where.lastMessageAt = { gte: new Date(Date.now() - days * 24 * 60 * 60 * 1000) };
  const search = String(req.query.search || "").trim();
  if (search) {
    where.customer = { OR: [{ name: { contains: search, mode: "insensitive" } }, { phone: { contains: search.replace(/^\+/, "") } }] };
  }
  return where;
}

const getConversations = async (req, res, next) => {
  try {
    const place = PLACES[req.query.filter] || PLACES.waiting;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
    const now = new Date();

    const scope = scopeFilter(req);
    const where = { ...scope, AND: [await place.where(scope.whatsappNumberId)] };
    if (place.filters) where.AND.push(...places.filterConditions(req.query));
    if (place === PLACES.waiting && req.query.late === "0") where.AND.push(places.waiting());
    if (place === PLACES.browsing && req.query.halfway === "1") where.id = { in: await droppedHalfwayIds(now) };
    const orderBy = place === PLACES.waiting && req.query.sort === "longest" ? [LONGEST_WAIT, { id: "asc" }] : place.orderBy;

    const matching = await prisma.conversation.findMany({ where, orderBy, select: { id: true, customerId: true }, take: 5000 });
    const order = [];
    const byPatient = new Map();
    for (const m of matching) {
      if (!byPatient.has(m.customerId)) {
        byPatient.set(m.customerId, []);
        order.push(m.customerId);
      }
      byPatient.get(m.customerId).push(m.id);
    }
    const total = order.length;
    const pagePatients = order.slice((page - 1) * limit, page * limit);
    const ids = pagePatients.flatMap((c) => byPatient.get(c));

    const [fetched] = await Promise.all([
      prisma.conversation.findMany({
        where: { id: { in: ids } },
        include: {
          customer: { select: { id: true, name: true, phone: true } },
          whatsappNumber: { select: { id: true, label: true } },
          assignedAgent: OWNER,
          outcomeBy: PERSON,
          lastCampaign: { select: { id: true, name: true } },
          flowRuns: { orderBy: { startedAt: "desc" }, take: 1, include: { flow: { select: { name: true } } } },
          _count: { select: { notes: true } },
        },
      }),
    ]);
    const rowById = new Map(fetched.map((c) => [c.id, c]));

    const toRow = (c) => {
      const waitingMinutes = c.awaitingReplySince && c.status !== "RESOLVED" ? workingMinutesBetween(c.awaitingReplySince, now) : null;
      return {
        id: c.id,
        customer: c.customer,
        whatsappNumber: c.whatsappNumber,
        assignedAgent: c.assignedAgent,
        status: c.status,
        unreadCount: c.unreadCount,
        lastMessage: c.lastMessage,
        lastMessageAt: c.lastMessageAt,
        lastSenderType: c.lastSenderType,
        lastAgentReplyAt: c.lastAgentReplyAt,
        awaitingReplySince: c.awaitingReplySince,
        waitingMinutes,
        overSla: waitingMinutes !== null && waitingMinutes >= SLA_MINUTES,
        lastCustomerMessageAt: c.lastCustomerMessageAt,
        // Why they are here: asked for an agent, came back after resolved,
        // what they tapped and were looking at.
        handedOffAt: c.handedOffAt,
        reopenedAt: c.reopenedAt,
        browsingAt: c.browsingAt,
        lastTap: c.lastTap,
        lastTapAt: c.lastTapAt,
        interest: c.interest,
        lastCampaign: c.lastCampaign,
        outcome: c.outcome,
        outcomeAt: c.outcomeAt,
        outcomeBy: c.outcomeBy,
        followUpAt: c.followUpAt,
        followUpOverdue: c.outcome === "FOLLOW_UP" && c.followUpAt && c.followUpAt <= now,
        flow: flowState(c.flowRuns[0], now.getTime()),
        noteCount: c._count.notes,
      };
    };
    const data = pagePatients.map((customerId) => {
      const [first, ...rest] = byPatient.get(customerId).map((id) => toRow(rowById.get(id)));
      return {
        ...first,
        // The same patient's other chats in this list (other lines).
        otherChats: rest.map((o) => ({
          id: o.id,
          whatsappNumber: o.whatsappNumber,
          lastMessage: o.lastMessage,
          lastMessageAt: o.lastMessageAt,
          lastSenderType: o.lastSenderType,
          waitingMinutes: o.waitingMinutes,
          overSla: o.overSla,
          outcome: o.outcome,
          assignedAgent: o.assignedAgent,
        })),
      };
    });

    res.status(200).json({
      success: true,
      data,
      slaMinutes: SLA_MINUTES,
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/supervision/counts?numberId=&agentId=&days=&search= ──────────
// How many patients each tab would list, all tabs at once, so every number
// shows before its tab is opened. Same places and same narrowing as the list
// above (without the filters inside the tabs).
const getCounts = async (req, res, next) => {
  try {
    const scope = scopeFilter(req);
    const tabs = await Promise.all(
      Object.entries(PLACES).map(async ([name, place]) => {
        const where = { ...scope, AND: [await place.where(scope.whatsappNumberId)] };
        return [name, await prisma.customer.count({ where: { conversations: { some: where } } })];
      }),
    );
    res.status(200).json({ success: true, data: Object.fromEntries(tabs) });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/supervision/filter-options?filter=waiting|after_24h|browsing&numberId= ──
// The campaigns and interests those chats have, for the page's filters.
const getFilterOptions = async (req, res, next) => {
  try {
    const place = PLACES[req.query.filter];
    if (!place?.filters) return next(new AppError("filter must be waiting, after_24h or browsing", 400));
    const line = numberFilter(req);
    res.status(200).json({ success: true, data: await places.filterOptions({ ...line, AND: [await place.where(line.whatsappNumberId)] }) });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/supervision/conversations/:id ─────────────────────────────────
// Everything about one chat for the side panel: latest messages, the agents who
// wrote in it, when the patient waited and how long each reply took, flow
// progress, outcome, notes, assignment history.
const getConversationTimeline = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const now = new Date();
    const conversation = await prisma.conversation.findUnique({
      where: { id },
      include: {
        customer: { select: { id: true, name: true, phone: true, tags: true, optedOut: true } },
        whatsappNumber: { select: { id: true, label: true } },
        assignedAgent: OWNER,
        outcomeBy: PERSON,
        notes: { orderBy: { createdAt: "desc" }, include: { author: PERSON } },
        flowRuns: { orderBy: { startedAt: "desc" }, take: 5, include: { flow: { select: { name: true } } } },
      },
    });
    if (!conversation) return next(new AppError("Conversation not found", 404));

    const latest = await prisma.message.findMany({
      where: { conversationId: id },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: MESSAGE_PAGE + 1,
      select: MESSAGE_SELECT,
    });
    const hasOlder = latest.length > MESSAGE_PAGE;
    const messages = latest.slice(0, MESSAGE_PAGE).reverse();

    // How long each wait lasted, from the messages shown.
    const waits = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (m.senderType !== "CUSTOMER" || (i > 0 && messages[i - 1].senderType === "CUSTOMER")) continue;
      const reply = messages.slice(i + 1).find((x) => x.senderType === "BOT" || (x.senderType === "AGENT" && x.sender));
      waits.push({
        askedAt: m.createdAt,
        repliedAt: reply ? reply.createdAt : null,
        repliedBy: reply ? (reply.senderType === "BOT" ? "Flow" : reply.sender?.name || reply.sender?.username) : null,
        minutes: workingMinutesBetween(m.createdAt, reply ? reply.createdAt : now),
        stillWaiting: !reply,
      });
    }

    // The same patient on other lines, so a supervisor sees the whole picture.
    const otherChats = (
      await prisma.conversation.findMany({
        where: { customerId: conversation.customerId, id: { not: id } },
        orderBy: { lastMessageAt: { sort: "desc", nulls: "last" } },
        select: {
          id: true, status: true, lastMessage: true, lastMessageAt: true, lastSenderType: true,
          awaitingReplySince: true, outcome: true,
          whatsappNumber: { select: { id: true, label: true } },
          assignedAgent: PERSON,
        },
      })
    ).map((o) => {
      const waiting = o.awaitingReplySince && o.status !== "RESOLVED" ? workingMinutesBetween(o.awaitingReplySince, now) : null;
      return { ...o, waitingMinutes: waiting, overSla: waiting !== null && waiting >= SLA_MINUTES };
    });

    const history = await prisma.auditLog.findMany({
      where: { targetType: "conversation", targetId: id },
      orderBy: { createdAt: "desc" },
      take: 30,
      select: { action: true, actorUsername: true, details: true, createdAt: true },
    });

    const journey = await patientJourney(conversation);

    // Every agent who wrote in the whole chat (not only the messages above),
    // the latest one first.
    const wrote = await prisma.message.groupBy({
      by: ["senderId"],
      where: { conversationId: id, senderType: "AGENT", senderId: { not: null }, deletedAt: null },
      _count: { _all: true },
      _max: { createdAt: true },
    });
    const writers = wrote.length ? await prisma.user.findMany({ where: { id: { in: wrote.map((w) => w.senderId) } }, ...PERSON }) : [];
    const agents = wrote
      .map((w) => ({ user: writers.find((u) => u.id === w.senderId), messages: w._count._all, lastAt: w._max.createdAt }))
      .filter((w) => w.user)
      .sort((a, b) => b.lastAt - a.lastAt);

    const waitingMinutes =
      conversation.awaitingReplySince && conversation.status !== "RESOLVED" ? workingMinutesBetween(conversation.awaitingReplySince, now) : null;

    res.status(200).json({
      success: true,
      data: {
        ...conversation,
        flowRuns: conversation.flowRuns.map((r) => flowState(r, now.getTime())),
        waitingMinutes,
        overSla: waitingMinutes !== null && waitingMinutes >= SLA_MINUTES,
        messages,
        hasOlder,
        otherChats,
        agents,
        waits: waits.reverse(),
        // The campaign, taps and answers that led here, and when they asked for an agent.
        journey,
        history,
        slaMinutes: SLA_MINUTES,
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/supervision/conversations/:id/messages?before=<messageId> ─────
// Older messages of a chat, a page at a time, for "Load older messages".
// Read-only: looking never marks anything read or tells the agent.
const getOlderMessages = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const before = parseInt(req.query.before);
    if (!Number.isInteger(id) || !Number.isInteger(before)) return next(new AppError("Invalid request", 400));
    const anchor = await prisma.message.findFirst({ where: { id: before, conversationId: id }, select: { createdAt: true, id: true } });
    if (!anchor) return next(new AppError("Message not found", 404));
    const older = await prisma.message.findMany({
      where: {
        conversationId: id,
        OR: [{ createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { lt: anchor.id } }],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: MESSAGE_PAGE + 1,
      select: MESSAGE_SELECT,
    });
    res.status(200).json({ success: true, data: { messages: older.slice(0, MESSAGE_PAGE).reverse(), hasOlder: older.length > MESSAGE_PAGE } });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/supervision/activity ──────────────────────────────────────────
// The live feed for the full-screen dashboard: what agents said, who wrote in,
// hand-offs, assignments and outcomes — newest first.
// ?after=<ISO> returns only what happened since (the page polls with it);
// ?limit= (default 40, max 100); ?numberId= narrows to one line.
const FEED_ACTIONS = [
  "conversation.assigned",
  "conversation.claimed",
  "conversation.status_changed",
  "conversation.outcome_set",
  "flow.handed_off",
];

// One line of text for a message: templates and interactive messages store
// JSON; media shows as a label.
function messageText(m) {
  const media = { IMAGE: "📷 Photo", VIDEO: "🎥 Video", AUDIO: "🎤 Voice note", DOCUMENT: "📄 Document", STICKER: "Sticker", LOCATION: "📍 Location" };
  if (media[m.messageType]) return m.content && !String(m.content).startsWith("{") ? `${media[m.messageType]} · ${m.content}` : media[m.messageType];
  const raw = String(m.content || "");
  if (raw.startsWith("{")) {
    try {
      const p = JSON.parse(raw);
      return p.body || p.text || p.header || "Template message";
    } catch {
      // not JSON after all
    }
  }
  return raw;
}

const getActivity = async (req, res, next) => {
  try {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 40));
    const after = req.query.after && !Number.isNaN(new Date(req.query.after).getTime()) ? new Date(req.query.after) : null;
    const lineId = Number.isInteger(parseInt(req.query.numberId)) ? parseInt(req.query.numberId) : null;
    const since = after ? { gt: after } : { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) };

    const [messages, events] = await Promise.all([
      prisma.message.findMany({
        where: {
          createdAt: since,
          deletedAt: null,
          // Patients, and people on the team — not campaign sends or the bot.
          OR: [{ senderType: "CUSTOMER" }, { senderType: "AGENT", senderId: { not: null } }],
          ...(lineId ? { conversation: { whatsappNumberId: lineId } } : {}),
        },
        orderBy: { createdAt: "desc" },
        take: limit,
        select: {
          id: true, senderType: true, content: true, messageType: true, createdAt: true,
          sender: PERSON,
          conversation: {
            select: {
              id: true,
              customer: { select: { id: true, name: true, phone: true } },
              whatsappNumber: { select: { id: true, label: true } },
            },
          },
        },
      }),
      prisma.auditLog.findMany({
        where: { targetType: "conversation", action: { in: FEED_ACTIONS }, createdAt: since },
        orderBy: { createdAt: "desc" },
        take: limit,
        select: { id: true, action: true, actorId: true, actorUsername: true, details: true, targetId: true, createdAt: true },
      }),
    ]);

    // The chats the events are about (name, line), in one query.
    const convIds = [...new Set(events.map((e) => e.targetId))];
    const convs = convIds.length
      ? await prisma.conversation.findMany({
          where: { id: { in: convIds }, ...(lineId ? { whatsappNumberId: lineId } : {}) },
          select: { id: true, customer: { select: { id: true, name: true, phone: true } }, whatsappNumber: { select: { id: true, label: true } } },
        })
      : [];
    const convById = new Map(convs.map((c) => [c.id, c]));
    const actorIds = [...new Set(events.map((e) => e.actorId).filter(Boolean))];
    const actors = actorIds.length ? await prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true, username: true } }) : [];
    const actorById = new Map(actors.map((a) => [a.id, a]));

    const items = [
      ...messages.map((m) => ({
        id: `m${m.id}`,
        type: m.senderType === "CUSTOMER" ? "patient_message" : "agent_message",
        at: m.createdAt,
        actor: m.senderType === "CUSTOMER" ? null : m.sender,
        conversationId: m.conversation.id,
        customer: m.conversation.customer,
        line: m.conversation.whatsappNumber,
        text: messageText(m).slice(0, 300),
        details: null,
      })),
      ...events
        .filter((e) => convById.has(e.targetId))
        .map((e) => {
          const c = convById.get(e.targetId);
          return {
            id: `a${e.id}`,
            type: e.action,
            at: e.createdAt,
            actor: e.actorId ? actorById.get(e.actorId) || { id: e.actorId, name: null, username: e.actorUsername } : null,
            conversationId: c.id,
            customer: c.customer,
            line: c.whatsappNumber,
            text: null,
            details: e.details || null,
          };
        }),
    ]
      .sort((a, b) => new Date(b.at) - new Date(a.at))
      .slice(0, limit);

    res.status(200).json({ success: true, data: items, serverTime: new Date() });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/supervision/conversations/:id/seen-by ─────────────────────────
// Who opened this chat while it belonged to someone else (ChatView, written by
// utils/chatPresence.js), latest first. For supervisors and admins only: agents
// never see who looked at what.
const getSeenBy = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    if (!Number.isInteger(id)) return next(new AppError("Conversation not found", 404));
    const exists = await prisma.conversation.findUnique({ where: { id }, select: { id: true } });
    if (!exists) return next(new AppError("Conversation not found", 404));
    const views = await prisma.chatView.findMany({
      where: { conversationId: id },
      orderBy: { lastSeenAt: "desc" },
      take: 50,
      select: { firstSeenAt: true, lastSeenAt: true, visits: true, user: { select: { id: true, name: true, username: true, role: true } } },
    });
    res.status(200).json({ success: true, data: views });
  } catch (err) {
    next(err);
  }
};

module.exports = { getOverview, getConversations, getCounts, getFilterOptions, getConversationTimeline, getOlderMessages, getSeenBy, getActivity, SLA_MINUTES, startOfLocalDay, responseTimes, messageText, _flowState: flowState };
