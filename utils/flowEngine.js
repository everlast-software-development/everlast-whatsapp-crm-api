// Runs Flows: the automation behind a campaign's template buttons.
//
// Lifecycle of one FlowRun:
//   1. START — a customer answers a campaign that has a flow (taps one of the
//      template's quick-reply buttons, or replies at all if the Start step's
//      "any reply" output is connected). The tap picks the Start output.
//   2. WALK — steps execute in order. Tag runs instantly; Message/List/Question
//      send to the customer. A step that asks something (buttons, a list, a
//      question) parks the run there: `currentNodeId` = that step.
//   3. RESUME — the customer's next tap or answer continues from the parked step.
//      Our own interactive messages carry button ids `f:<runId>:<nodeId>:<option>`,
//      so a tap is matched to its run and step exactly, never by its text.
//   4. END — an End step, an output with nothing connected, an Assign step
//      (HANDED_OFF), an agent replying by hand (HANDED_OFF), STOP (STOPPED),
//      or 24 hours without an answer (EXPIRED — the WhatsApp window is shut).
//
// Never allowed to break message intake: the webhook calls handleInbound after
// the customer's message is saved, and every failure here is logged and
// recorded on the run, not thrown.

const prisma = require("../config/prisma");
const { autoAssign } = require("./autoAssign");
const numbers = require("./whatsappNumbers");
const { sendWhatsAppMessage, sendTypingIndicator } = require("./whatsappClient");
const { emitToNumber, emitToNumberStaff } = require("./socket");
const { handedToTeam } = require("./followUp");
const { saveHandoffAlert } = require("./handoffAlert");
const { isAssignable } = require("./conversationAssignment");
const logAudit = require("./audit");
const { logError } = require("./errorLog");
const { nextNodeId, nodeById } = require("./flowGraph");
const { buildTemplateSend } = require("./templateSend");
const { parsePhoneNumberFromString } = require("libphonenumber-js");

const RUN_TTL_MS = 24 * 60 * 60 * 1000;
// A walk that executes more steps than this without stopping for the customer
// is a mistake in the graph, not a conversation.
const MAX_STEPS_PER_WALK = 25;

// One inbound message at a time per conversation. Two taps landing together
// would otherwise both resume the same parked step. In-process only — the API
// runs as a single instance (same assumption as jobs/campaignScheduler.js).
const queues = new Map();
function serialize(conversationId, fn) {
  const prev = queues.get(conversationId) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  queues.set(conversationId, tail);
  tail.then(() => { if (queues.get(conversationId) === tail) queues.delete(conversationId); });
  return next;
}

const replyId = (runId, nodeId, optionId) => `f:${runId}:${nodeId}:${optionId}`;
function parseReplyId(id) {
  const m = /^f:(\d+):([^:]+):(.+)$/.exec(id || "");
  return m ? { runId: Number(m[1]), nodeId: m[2], optionId: m[3] } : null;
}

const emptyData = () => ({ answers: {}, path: [] });

// A card's name for the responses: its first line without WhatsApp
// formatting ("*Ulthera Skin Tightening*" → "Ulthera Skin Tightening").
function cardLabel(card) {
  const first = String(card.body || "").split("\n")[0].replace(/[*_~`]/g, "").trim();
  return first || card.id;
}
const dataOf = (run) => ({ ...emptyData(), ...(run.data || {}) });

// {{first_name}}, {{customer_name}}, {{phone}} and any collected answer.
function interpolate(text, customer, answers) {
  if (!text) return text;
  const vars = {
    first_name: customer?.name ? customer.name.split(" ")[0] : "there",
    customer_name: customer?.name || "there",
    name: customer?.name || "there",
    phone: customer?.phone || "",
    ...answers,
  };
  return text.replace(/\{\{\s*([a-z_][a-z0-9_]*)\s*\}\}/gi, (full, key) => {
    const v = vars[key.toLowerCase()];
    if (v === undefined || v === null) return full;
    // A collected date is stored as 2026-10-15 (sortable, exportable) but
    // reads as "15 Oct 2026" in a message.
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(v))) {
      return new Date(`${v}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    }
    return String(v);
  });
}

// Normalizes a free-text answer, or returns null when it doesn't fit the type.
function parseAnswer(inputType, raw) {
  const v = String(raw || "").trim();
  if (!v) return null;
  switch (inputType) {
    case "number": {
      const n = v.replace(/,/g, "");
      return /^-?\d+(\.\d+)?$/.test(n) ? n : null;
    }
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v.toLowerCase() : null;
    case "phone": {
      const p = parsePhoneNumberFromString(v, "AE");
      return p && p.isValid() ? p.number : null;
    }
    case "date": {
      // 25/12/2026, 25-12-2026, 2026-12-25. Day-first, as written in the UAE.
      let m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(v);
      let y, mo, d;
      if (m) { d = +m[1]; mo = +m[2]; y = +m[3]; }
      else if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(v))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
      else return null;
      const dt = new Date(Date.UTC(y, mo - 1, d));
      if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
      return dt.toISOString().slice(0, 10);
    }
    default:
      return v.slice(0, 1000);
  }
}

const DEFAULT_RETRY = {
  number: "Please reply with a number.",
  email: "That doesn't look like an email address — please try again.",
  phone: "Please send a valid phone number.",
  date: "Please send the date as DD/MM/YYYY.",
  text: "Please type your answer.",
};

/**
 * Send one automated message into the conversation and record it like any
 * other outbound message (senderType BOT). Returns the saved message, or throws
 * after recording the failure.
 */
// How long "typing…" shows before the flow's first reply to a tap/answer —
// long enough to be seen, short enough not to feel slow.
// (FLOW_TYPING_PAUSE_MS overrides it, e.g. 0 in tests.)
const TYPING_PAUSE_MS = Number(process.env.FLOW_TYPING_PAUSE_MS ?? 1200);

// Cards take Meta longer to deliver (it downloads every image first), so a
// short message sent right after them used to land BEFORE them. The step after
// cards waits until Meta reports the cards delivered (or failed) — the webhook
// updates the message's status — for at most this long (a phone that's offline
// never reports "delivered").
const CARDS_LANDED_WAIT_MS = Number(process.env.FLOW_CARDS_WAIT_MS ?? 20000);
const CARDS_POLL_MS = 700;
async function waitUntilLanded(messageId) {
  const until = Date.now() + CARDS_LANDED_WAIT_MS;
  while (Date.now() < until) {
    const m = await prisma.message.findUnique({ where: { id: messageId }, select: { status: true } });
    if (!m || m.status === "DELIVERED" || m.status === "READ" || m.status === "FAILED") return m?.status ?? null;
    await new Promise((r) => setTimeout(r, CARDS_POLL_MS));
  }
  return "TIMEOUT";
}

async function sendBot(ctx, { kind, text, mediaType, mediaUrl, footer, header, buttons, link, list, prebuilt, carousel }) {
  const { conversation, customer, numberId } = ctx;
  const credentials = await numbers.getCredentials(numberId);

  // Once per customer message, and only now that a reply is certain: show
  // "typing…" on it, then pause briefly. Never allowed to block the reply.
  if (ctx.typingFor && !ctx.typed) {
    ctx.typed = true;
    try {
      await sendTypingIndicator({ number: credentials, messageId: ctx.typingFor });
      await new Promise((r) => setTimeout(r, TYPING_PAUSE_MS));
    } catch (err) {
      console.warn("[flow] typing indicator failed (reply still sent):", err.response?.data?.error?.message || err.message);
    }
  }

  let messageType;
  let content;
  let sendArgs;
  if (prebuilt) {
    // An approved template (a carousel), built by buildTemplateSend.
    ({ messageType, content, sendArgs } = prebuilt);
  } else if (kind === "cards") {
    messageType = "INTERACTIVE";
    // Same shape as a carousel template's cards, so the inbox renders both.
    content = JSON.stringify({
      body: text,
      cards: carousel.map((c) => ({
        mediaType: c.mediaType, mediaUrl: c.mediaUrl, body: c.body || "",
        buttons: c.buttons.map((b) => ({ id: b.id, type: b.type, title: b.title, url: b.url })),
      })),
    });
    sendArgs = { content: text, messageType, carousel };
  } else if (kind === "list") {
    messageType = "INTERACTIVE";
    content = JSON.stringify({
      headerType: header ? "TEXT" : undefined, header, body: text, footer,
      list: { buttonLabel: list.buttonLabel, rows: list.rows.map(({ title, description }) => ({ title, description })) },
    });
    sendArgs = { content: text, messageType, headerType: header ? "TEXT" : null, header, footer, list };
  } else if (buttons && buttons.length) {
    messageType = "INTERACTIVE";
    const hasMedia = mediaType && mediaType !== "NONE";
    content = JSON.stringify({
      headerType: hasMedia ? mediaType : undefined,
      headerMediaUrl: hasMedia ? mediaUrl : undefined,
      body: text, footer,
      buttons: buttons.map((b) => ({ id: b.id, type: "QUICK_REPLY", title: b.title })),
    });
    sendArgs = {
      content: text, messageType, footer,
      headerType: hasMedia ? mediaType : null, headerMediaUrl: hasMedia ? mediaUrl : null,
      buttons: buttons.map((b) => ({ id: b.waId, type: "QUICK_REPLY", title: b.title })),
    };
  } else if (link) {
    // One "open link" button (cta_url); whatsappClient sends a lone URL button that way.
    messageType = "INTERACTIVE";
    const hasMedia = mediaType && mediaType !== "NONE";
    const urlButton = { type: "URL", title: link.title, url: link.url };
    content = JSON.stringify({
      headerType: hasMedia ? mediaType : undefined,
      headerMediaUrl: hasMedia ? mediaUrl : undefined,
      body: text, footer,
      buttons: [{ id: "link", ...urlButton }],
    });
    sendArgs = {
      content: text, messageType, footer,
      headerType: hasMedia ? mediaType : null, headerMediaUrl: hasMedia ? mediaUrl : null,
      buttons: [urlButton],
    };
  } else if (mediaType && mediaType !== "NONE") {
    messageType = mediaType;
    content = text || mediaUrl;
    sendArgs = { content: text || "", messageType, mediaUrl };
  } else {
    messageType = "TEXT";
    content = text;
    sendArgs = { content: text, messageType: "TEXT" };
  }

  let message = await prisma.message.create({
    data: {
      conversationId: conversation.id,
      senderType: "BOT",
      senderId: null,
      content,
      messageType,
      mediaUrl: messageType === mediaType ? mediaUrl : null,
      status: "PENDING",
    },
  });

  let sendError = null;
  try {
    const { whatsappMessageId } = await sendWhatsAppMessage({ number: credentials, to: customer.phone, ...sendArgs });
    message = await prisma.message.update({ where: { id: message.id }, data: { whatsappMessageId, status: "SENT" } });
  } catch (err) {
    const meta = err.response?.data?.error;
    sendError = meta ? `${meta.code}: ${meta.message}` : err.message;
    message = await prisma.message.update({
      where: { id: message.id },
      data: { status: "FAILED", errorCode: Number(meta?.code) || null, errorTitle: (meta?.message || err.message).slice(0, 500) },
    });
  }

  const preview = prebuilt ? prebuilt.preview : kind === "list" || kind === "cards" || (buttons && buttons.length) ? text : content;
  // The bot answered, so the patient isn't waiting for a person — unless they
  // already asked for the team (handedOffAt): browsing the menus meanwhile
  // doesn't take them out of Waiting.
  const handedOff = (await prisma.conversation.findUnique({ where: { id: conversation.id }, select: { handedOffAt: true } }))?.handedOffAt;
  await prisma.conversation.update({
    where: { id: conversation.id },
    data: { lastMessage: preview, lastMessageAt: new Date(), lastSenderType: "BOT", ...(handedOff ? {} : { awaitingReplySince: null }) },
  });
  emitToNumber(numberId, "message.created", { message, conversationId: conversation.id });
  emitToNumber(numberId, "conversation.updated", { conversationId: conversation.id });

  if (sendError) {
    const err = new Error(`WhatsApp refused the message (${sendError})`);
    err.messageId = message.id; // saved (FAILED) all the same
    throw err;
  }
  return message;
}

/**
 * Hand a chat to the team: open it (assigned to `agent` when given), alert
 * every agent who can reply on the line ("flow.handoff", shown by the
 * frontend's HandoffNotifier) and start the patient's "waiting for a person"
 * clock. `alert` is merged into the event: who handed over and why (the
 * flow's name and the patient's interest). Used by the flow Assign step.
 *
 * No agent named: the chat's owner gets it; with no owner, it goes to the
 * next online agent (utils/autoAssign.js) so the team doesn't race for it, and
 * only with nobody online does the alert go to everyone.
 */
async function handToTeam(ctx, { agent = null, alert = {} } = {}) {
  const updated = await prisma.conversation.update({
    where: { id: ctx.conversation.id },
    // A flow's Assign step naming a person: theirs, like a hand assignment.
    data: { status: "OPEN", handedOffAt: new Date(), ...(agent ? { assignedAgentId: agent.id, assignedAt: new Date(), assignedAuto: false } : {}) },
    select: { assignedAgent: { select: { id: true, username: true } } },
  });
  let announced = false;
  if (!agent && updated.assignedAgent) {
    agent = updated.assignedAgent;
    announced = true; // already theirs
  } else if (!agent) {
    agent = await autoAssign(ctx.conversation.id, { reason: "flow hand-off", duringFlow: true, notify: false });
    announced = Boolean(agent); // autoAssign told everyone who has it
  }
  if (agent) require("./aiAssistant").stop(ctx.conversation.id, "a flow handed it to a person");
  if (agent && !announced) {
    emitToNumber(ctx.numberId, "conversation.assigned", {
      conversationId: ctx.conversation.id, agentId: agent.id, agentUsername: agent.username,
    });
  }
  emitToNumber(ctx.numberId, "conversation.updated", { conversationId: ctx.conversation.id });
  // From now on the patient is waiting for a person.
  await handedToTeam(ctx.conversation.id);
  // Tell the team, wherever they are in the CRM, that a customer is waiting
  // for a person — with what they were looking at. Saved as well, for whoever
  // logs in later.
  const at = await saveHandoffAlert(ctx.conversation.id, alert);
  emitToNumberStaff(ctx.numberId, "flow.handoff", {
    conversationId: ctx.conversation.id,
    customerName: ctx.customer.name || null,
    customerPhone: ctx.customer.phone,
    agentId: agent?.id ?? null,
    agentUsername: agent?.username ?? null,
    at,
    ...alert,
  });
}

async function finish(run, status, extra = {}) {
  const done = await prisma.flowRun.update({
    where: { id: run.id },
    data: { status, currentNodeId: null, completedAt: new Date(), ...extra },
  });
  // Every way a run can fail ends here, so the error log sees all of them.
  if (status === "FAILED") {
    logError({
      source: "flow",
      message: `A flow stopped with an error: ${extra.lastError || "unknown reason"}`,
      details: { flowId: done.flowId, runId: done.id },
      flowRunId: done.id,
      conversationId: done.conversationId,
    });
  }
  return done;
}

/**
 * Execute from `startNodeId` until the run parks on a step that waits for the
 * customer, or ends. `run` must be ACTIVE.
 */
async function walk(ctx, run, graph, startNodeId) {
  const data = dataOf(run);
  let nodeId = startNodeId;

  for (let step = 0; step < MAX_STEPS_PER_WALK; step++) {
    const node = nodeId ? nodeById(graph, nodeId) : null;
    if (!node) {
      return finish(run, "COMPLETED", { data });
    }
    const d = node.data || {};
    const say = (t) => interpolate(t, ctx.customer, data.answers);

    switch (node.type) {
      case "message": {
        const hasButtons = d.buttons && d.buttons.length > 0;
        await sendBot(ctx, {
          kind: "message",
          text: say(d.text),
          mediaType: d.mediaType,
          mediaUrl: d.mediaUrl,
          footer: d.footer,
          buttons: hasButtons ? d.buttons.map((b) => ({ ...b, waId: replyId(run.id, node.id, b.id) })) : null,
          // A link button sends nothing back, so the flow carries on below.
          link: !hasButtons && d.link?.url ? d.link : null,
        });
        if (hasButtons) {
          return prisma.flowRun.update({ where: { id: run.id }, data: { currentNodeId: node.id, data } });
        }
        nodeId = nextNodeId(graph, node.id, "next");
        break;
      }
      case "list": {
        await sendBot(ctx, {
          kind: "list",
          text: say(d.text),
          header: d.header ? say(d.header) : undefined,
          footer: d.footer,
          list: {
            buttonLabel: d.buttonLabel,
            rows: d.rows.map((r) => ({ id: replyId(run.id, node.id, r.id), title: r.title, description: r.description })),
          },
        });
        return prisma.flowRun.update({ where: { id: run.id }, data: { currentNodeId: node.id, data } });
      }
      case "carousel": {
        const template = await prisma.template.findUnique({ where: { id: d.templateId } });
        const number = await numbers.getCredentials(ctx.numberId);
        if (!template || !template.isActive || !Array.isArray(template.cards) || !template.cards.length) {
          throw new Error("The carousel template for this step no longer exists");
        }
        if (template.approvalStatus !== "APPROVED") {
          throw new Error(`The carousel template "${template.name}" isn't approved by Meta yet`);
        }
        if (number.wabaId && template.wabaId !== number.wabaId) {
          throw new Error(`The carousel template "${template.name}" belongs to a different WhatsApp account than this chat`);
        }
        const built = buildTemplateSend(template, ctx.customer, null, {
          // Each card's quick reply reports this run + step + card back to us.
          cardPayload: (i, b) => replyId(run.id, node.id, `${i}.${b.id}`),
        });
        await sendBot(ctx, {
          prebuilt: { messageType: "TEMPLATE", content: built.templateContent, sendArgs: built.sendArgs, preview: built.resolvedBody },
        });
        const waits = (d.cards || []).some((c) => (c.buttons || []).length > 0);
        if (waits) {
          return prisma.flowRun.update({ where: { id: run.id }, data: { currentNodeId: node.id, data } });
        }
        nodeId = nextNodeId(graph, node.id, "next");
        break;
      }
      case "cards": {
        const carousel = (d.cards || []).map((c) => ({
          mediaType: c.mediaType,
          mediaUrl: c.mediaUrl,
          body: c.body ? say(c.body) : undefined,
          buttons: c.buttons.map((b) =>
            b.type === "URL" ? { type: "URL", title: b.title, url: b.url } : { type: "QUICK_REPLY", id: replyId(run.id, node.id, `${c.id}.${b.id}`), title: b.title },
          ),
        }));
        const sentCards = await sendBot(ctx, { kind: "cards", text: say(d.text), carousel });
        // "Then" goes on right after the cards (their buttons still work
        // later: any tap on a message this flow sent jumps to its branch) —
        // once the cards have reached the phone, so the next message can't
        // overtake them. Without it, cards with buttons wait for a tap.
        const then = nextNodeId(graph, node.id, "next");
        if (then) await waitUntilLanded(sentCards.id);
        if (!then && (d.cards || []).some((c) => c.buttons.some((b) => b.type !== "URL"))) {
          return prisma.flowRun.update({ where: { id: run.id }, data: { currentNodeId: node.id, data } });
        }
        nodeId = then;
        break;
      }
      case "question": {
        await sendBot(ctx, { kind: "message", text: say(d.text) });
        return prisma.flowRun.update({ where: { id: run.id }, data: { currentNodeId: node.id, data } });
      }
      case "slot_picker": {
        // The retired "Pick appointment" step (booking moved to a later phase).
        // Flows saved before then can still contain it and can no longer be
        // re-saved with it, but a live campaign may walk into one. The patient
        // was about to choose a time, so a person takes over — exactly like a
        // "Hand to agent" step with nobody chosen: the chat stays Unassigned
        // and the whole team is alerted. Nothing is sent from the old step.
        const flowRow = await prisma.flow.findUnique({ where: { id: run.flowId }, select: { name: true } });
        await handToTeam(ctx, {
          alert: { flowName: flowRow?.name || "Flow", interest: data.answers.offer || data.answers.category || null },
        });
        logAudit({
          action: "flow.handed_off",
          actor: null,
          targetType: "conversation",
          targetId: ctx.conversation.id,
          details: { flowRunId: run.id, flowId: run.flowId, agentId: null, retiredStep: "slot_picker" },
        });
        data.path.push({ node: node.id, handedOffTo: "team", at: new Date().toISOString() });
        return finish(run, "HANDED_OFF", { data });
      }
      case "tag": {
        const tags = ctx.customer.tags || [];
        if (!tags.includes(d.tag)) {
          ctx.customer = await prisma.customer.update({
            where: { id: ctx.customer.id },
            data: { tags: { push: d.tag } },
          });
        }
        data.path.push({ node: node.id, tag: d.tag, at: new Date().toISOString() });
        nodeId = nextNodeId(graph, node.id, "next");
        break;
      }
      case "assign": {
        if (d.text) await sendBot(ctx, { kind: "message", text: say(d.text) });
        let agent = null;
        if (d.agentId) {
          const user = await prisma.user.findUnique({ where: { id: d.agentId } });
          agent = isAssignable(user) ? user : null;
        }
        const flowRow = await prisma.flow.findUnique({ where: { id: run.flowId }, select: { name: true } });
        await handToTeam(ctx, {
          agent,
          alert: { flowName: flowRow?.name || "Flow", interest: data.answers.offer || data.answers.category || null },
        });
        logAudit({
          action: "flow.handed_off",
          actor: null,
          targetType: "conversation",
          targetId: ctx.conversation.id,
          details: { flowRunId: run.id, flowId: run.flowId, agentId: agent?.id ?? null },
        });
        data.path.push({ node: node.id, handedOffTo: agent?.username ?? "team", at: new Date().toISOString() });
        return finish(run, "HANDED_OFF", { data });
      }
      case "end": {
        if (d.text) await sendBot(ctx, { kind: "message", text: say(d.text) });
        return finish(run, "COMPLETED", { data });
      }
      default:
        return finish(run, "FAILED", { data, lastError: `Unexpected step type ${node.type}` });
    }
  }
  return finish(run, "FAILED", { data, lastError: `Stopped after ${MAX_STEPS_PER_WALK} steps without waiting for the customer — check the flow for a loop` });
}

async function safeWalk(ctx, run, graph, startNodeId) {
  try {
    return await walk(ctx, run, graph, startNodeId);
  } catch (err) {
    console.error(`[flow] run ${run.id} failed:`, err.message);
    return finish(run, "FAILED", { lastError: err.message.slice(0, 500) }).catch(() => {});
  }
}

/** Stop every unfinished run in a conversation. */
async function endActiveRuns(conversationId, status) {
  return prisma.flowRun.updateMany({
    where: { conversationId, status: "ACTIVE" },
    data: { status, currentNodeId: null, completedAt: new Date() },
  });
}

/** An agent replied by hand: automation steps aside for the rest of this chat. */
async function handOffOnAgentReply(conversationId) {
  try {
    await endActiveRuns(conversationId, "HANDED_OFF");
  } catch (err) {
    console.error("[flow] hand-off on agent reply failed:", err.message);
    logError({ source: "flow", message: "Couldn't stop the flow after an agent replied", error: err, conversationId });
  }
}

/** Runs parked longer than the WhatsApp window are dead — mark them so. */
async function expireStaleRuns(where = {}) {
  return prisma.flowRun.updateMany({
    where: { ...where, status: "ACTIVE", updatedAt: { lt: new Date(Date.now() - RUN_TTL_MS) } },
    data: { status: "EXPIRED", currentNodeId: null, completedAt: new Date() },
  });
}

// What a tap on (node, optionId) means: the choice's title, the output it
// leaves by, and what a "save as" variable stores. null = no such option any
// more (removed since the message went out).
function resolveTap(node, optionId) {
  const d = node.data || {};
  if (node.type === "cards") {
    // optionId is "<cardId>.<buttonId>"
    const dot = optionId.lastIndexOf(".");
    const card = (d.cards || []).find((c) => c.id === optionId.slice(0, dot));
    const button = card && card.buttons.find((b) => b.id === optionId.slice(dot + 1));
    if (!button) return null;
    const label = cardLabel(card);
    return { title: `${label} · ${button.title}`, handle: `card:${card.id}:${button.id}`, saveAs: label };
  }
  if (node.type === "carousel") {
    // optionId is "<cardIndex>.<buttonId>"
    const [cardIdx, buttonId] = optionId.split(".");
    const card = (d.cards || [])[Number(cardIdx)];
    const button = card && (card.buttons || []).find((b) => b.id === buttonId);
    if (!button) return null;
    const title = `${card.label} · ${button.title}`;
    return { title, handle: `card:${Number(cardIdx)}:${button.id}`, saveAs: title };
  }
  const isList = node.type === "list";
  const option = (isList ? d.rows : d.buttons || []).find((o) => o.id === optionId);
  if (!option) return null;
  return { title: option.title, handle: `${isList ? "row" : "btn"}:${option.id}`, saveAs: option.title };
}

async function hasOptedOut(ctx) {
  if (ctx.customer.optedOut) return true;
  const row = await prisma.customerOptOut.findFirst({
    where: { customerId: ctx.customer.id, whatsappNumberId: ctx.numberId },
    select: { id: true },
  });
  return Boolean(row);
}

/**
 * A forgiving flow: a tap on any button the flow ever sent in this chat works,
 * like an old link on a website.
 *   - From the run in progress, wherever it is now: jump to that branch. A
 *     question waiting for a typed answer is dropped — the customer changed
 *     their mind.
 *   - From a finished run (completed, expired, replaced): start a fresh run
 *     from that point, keeping the answers already given (e.g. which offer).
 *   - After a hand-off, depends on the flow's "Forgiving buttons" setting —
 *     see botStaysOut. (A tap on the campaign's own button always starts the
 *     flow again — see handleInbound.)
 *   - Never after STOP.
 */
const HANDOFF_QUIET_MS = 24 * 60 * 60 * 1000;

/**
 * Whether the bot ignores a tap on an old flow button.
 *   - Forgiving flow: never. Every button works and the flow carries on.
 *   - Otherwise: right after a hand-off it rests, so it doesn't talk over the
 *     team — until HANDOFF_QUIET_MS pass with no reply from the team. Campaign
 *     sends aren't the team replying.
 */
async function botStaysOut(ctx, flow) {
  if (flow?.forgiving) return false;
  const latest = await prisma.flowRun.findFirst({
    where: { conversationId: ctx.conversation.id },
    orderBy: { startedAt: "desc" },
    select: { status: true, completedAt: true },
  });
  if (latest?.status !== "HANDED_OFF") return false;
  const quietSince = new Date(Date.now() - HANDOFF_QUIET_MS);
  if (!latest.completedAt || latest.completedAt > quietSince) return true;
  const teamReplied = await prisma.message.count({
    where: {
      conversationId: ctx.conversation.id, senderType: "AGENT", campaignRecipientId: null, deletedAt: null,
      sentForRecipients: { none: {} }, createdAt: { gt: quietSince },
    },
  });
  return teamReplied > 0;
}

/**
 * The flow's message limit (Flow.messageLimit). Counts every message the
 * patient sent since the campaign reached them (since the run started when
 * there's no campaign) — taps, list choices and typed text alike.
 *   - Within the limit: null, the flow carries on.
 *   - Over it, not yet with the team: { nodeId } — the flow's "Contact us"
 *     step (null when the flow has none: the team gets the chat directly).
 *   - Over it and the flow already handed this patient to the team in this
 *     campaign (the limit's own hand-off, or their own "Contact us"):
 *     { quiet: true } — the flow has stopped for them; the agent takes it.
 */
async function overMessageLimit(ctx, flow, campaignId, since) {
  const limit = flow?.messageLimit;
  if (!limit || limit < 1) return null;
  let from = since || new Date(0);
  if (campaignId) {
    const recipient = await prisma.campaignRecipient.findUnique({
      where: { campaignId_customerId: { campaignId, customerId: ctx.customer.id } },
      select: { sentAt: true },
    });
    if (recipient?.sentAt) from = recipient.sentAt;
  }
  const sent = await prisma.message.count({
    where: { conversationId: ctx.conversation.id, senderType: "CUSTOMER", createdAt: { gte: from } },
  });
  if (sent <= limit) return null;
  const handedOff = await prisma.flowRun.count({
    where: { conversationId: ctx.conversation.id, status: "HANDED_OFF", completedAt: { gte: from } },
  });
  if (handedOff > 0) return { quiet: true };
  return { nodeId: contactStepOf(flow.graph) };
}

// The step the message limit sends the patient to: a Hand to agent step the
// Start step leads to, else the first one in the flow.
function contactStepOf(graph) {
  const nodes = graph?.nodes || [];
  const isAssign = (id) => nodes.some((n) => n.id === id && n.type === "assign");
  const trigger = nodes.find((n) => n.type === "trigger");
  const fromStart = trigger && (graph.edges || []).find((e) => e.source === trigger.id && isAssign(e.target));
  if (fromStart) return fromStart.target;
  return nodes.find((n) => n.type === "assign")?.id || null;
}

// Over the limit: walk into the "Contact us" step (or hand over directly).
async function walkToLimit(ctx, run, graph, nodeId) {
  const data = dataOf(run);
  data.path.push({ limit: true, at: new Date().toISOString() });
  run = await prisma.flowRun.update({ where: { id: run.id }, data: { data } });
  if (nodeId) return safeWalk(ctx, run, graph, nodeId);
  const flowRow = await prisma.flow.findUnique({ where: { id: run.flowId }, select: { name: true } });
  await handToTeam(ctx, { alert: { flowName: flowRow?.name || "Flow", interest: "Message limit reached" } });
  return finish(run, "HANDED_OFF", { data });
}

async function resumeFromTap(ctx, tapped, active) {
  const source =
    active && active.id === tapped.runId
      ? active
      : await prisma.flowRun.findUnique({ where: { id: tapped.runId }, include: { flow: true } });
  if (!source || source.conversationId !== ctx.conversation.id) return; // not this chat's flow

  const flow = source.flow;
  if (!flow || !flow.isActive) return;
  if (await botStaysOut(ctx, flow)) return; // with the team — the agent sees the tap in the inbox
  if (await hasOptedOut(ctx)) return;
  const graph = flow.graph;
  const node = nodeById(graph, tapped.nodeId);
  // A tap on a day or time from a retired Pick appointment step (sent before
  // that step was removed): walking into the step hands the chat to the team
  // (see walk), so the patient who was choosing a time isn't left waiting.
  const retiredSlot = node?.type === "slot_picker";
  const choice = node && !retiredSlot && resolveTap(node, tapped.optionId);
  if (!choice && !retiredSlot) return; // that step or button was removed since — leave it to the agents

  const over = await overMessageLimit(ctx, flow, source.campaignId, source.startedAt);
  if (over?.quiet) return;

  let run = source;
  if (source.status !== "ACTIVE") {
    await endActiveRuns(ctx.conversation.id, "STOPPED"); // the new tap replaces whatever was running
    run = await prisma.flowRun.create({
      data: {
        flowId: flow.id,
        conversationId: ctx.conversation.id,
        customerId: ctx.customer.id,
        campaignId: source.campaignId,
        data: { answers: { ...dataOf(source).answers }, path: [] },
      },
    });
  }

  if (over) return walkToLimit(ctx, run, graph, over.nodeId);
  if (retiredSlot) return safeWalk(ctx, run, graph, node.id);

  const data = dataOf(run);
  if (node.data.variable) data.answers[node.data.variable] = choice.saveAs;
  data.path.push({
    node: node.id,
    choice: choice.title,
    ...(run.id !== source.id || node.id !== source.currentNodeId ? { from: "earlier message" } : {}),
    at: new Date().toISOString(),
  });
  run = await prisma.flowRun.update({ where: { id: run.id }, data: { data } });
  return safeWalk(ctx, run, graph, nextNodeId(graph, node.id, choice.handle));
}

/**
 * Called by the webhook for every saved inbound customer message.
 *
 * @param inbound { rawType, content, buttonPayload, replyId }
 * @param campaignReply  attributeReply()'s result, or null
 * @param optIntent      "OUT" | "IN" | null
 * @returns a promise of { consumed }: true when a flow took the message (a tap
 *   on a flow's button, a campaign answer that started a flow, STOP, or any
 *   message while a run is in progress). Never rejects.
 */
function handleInbound({ numberId, customer, conversation, inbound, campaignReply, optIntent }) {
  let consumed = false;
  return serialize(conversation.id, async () => {
    // typingFor: the customer's message the first reply will show "typing…" on.
    const ctx = { numberId, customer, conversation, typingFor: inbound.whatsappMessageId || null };

    if (optIntent === "OUT") {
      consumed = true;
      await endActiveRuns(conversation.id, "STOPPED");
      return;
    }

    await expireStaleRuns({ conversationId: conversation.id });
    const active = await prisma.flowRun.findFirst({
      where: { conversationId: conversation.id, status: "ACTIVE" },
      include: { flow: true },
      orderBy: { startedAt: "desc" },
    });

    // 1. A tap on one of OUR buttons — on ANY message the flow sent, not only
    // the latest: people scroll up and tap an old menu or card. See resumeFromTap.
    // Anything said while a run is in progress belongs to the flow (an answer,
    // or for the agents).
    if (active) consumed = true;
    const tapped = parseReplyId(inbound.replyId);
    if (tapped) {
      consumed = true;
      return resumeFromTap(ctx, tapped, active);
    }

    // 2. A fresh answer to a campaign that has a flow: (re)start. While a run is
    // in progress only a new template-button tap restarts it — a typed message
    // that happens to quote the campaign is more likely an answer to the
    // current step than a request to start over.
    const mayStart = campaignReply && (!active || inbound.rawType === "button");
    const startMatch = mayStart ? await matchCampaignStart(campaignReply.campaign.id, inbound) : null;
    if (startMatch) {
      consumed = true;
      const over = await overMessageLimit(ctx, startMatch.flow, campaignReply.campaign.id, null);
      if (over?.quiet) return;
      await endActiveRuns(conversation.id, "STOPPED"); // a new tap on the campaign replaces any older run
      const data = emptyData();
      data.path.push({ node: startMatch.triggerId, choice: startMatch.label, at: new Date().toISOString() });
      const run = await prisma.flowRun.create({
        data: {
          flowId: startMatch.flow.id,
          conversationId: conversation.id,
          customerId: customer.id,
          campaignId: campaignReply.campaign.id,
          data,
        },
      });
      if (over) return walkToLimit(ctx, run, startMatch.flow.graph, over.nodeId);
      return safeWalk(ctx, run, startMatch.flow.graph, startMatch.nextNodeId);
    }

    // Anything else said while a run is in progress counts toward the limit too.
    if (active) {
      const over = await overMessageLimit(ctx, active.flow, active.campaignId, active.startedAt);
      if (over?.quiet) return;
      if (over) return walkToLimit(ctx, active, active.flow.graph, over.nodeId);
    }

    // 3. A typed answer to a parked Question step.
    if (active && active.currentNodeId) {
      const graph = active.flow.graph;
      const node = nodeById(graph, active.currentNodeId);
      // A run parked on a retired Pick appointment step (from before it was
      // removed): whatever the patient says, the team takes over — see walk.
      if (node?.type === "slot_picker") return safeWalk(ctx, active, graph, node.id);
      if (node?.type !== "question" || inbound.rawType !== "text") return; // not an answer — the agents see it in the inbox
      const value = parseAnswer(node.data.inputType, inbound.content);
      if (value === null) {
        try {
          await sendBot(ctx, { kind: "message", text: node.data.errorText || DEFAULT_RETRY[node.data.inputType] || DEFAULT_RETRY.text });
          await prisma.flowRun.update({ where: { id: active.id }, data: { updatedAt: new Date() } });
        } catch (err) {
          await finish(active, "FAILED", { lastError: err.message.slice(0, 500) });
        }
        return;
      }
      const data = dataOf(active);
      data.answers[node.data.variable] = value;
      data.path.push({ node: node.id, answer: value, at: new Date().toISOString() });
      const run = await prisma.flowRun.update({ where: { id: active.id }, data: { data } });
      return safeWalk(ctx, run, graph, nextNodeId(graph, node.id, "next"));
    }
  }).then(
    () => ({ consumed }),
    (err) => {
      console.error("[flow] inbound handling failed (message kept):", err.message);
      logError({ source: "flow", message: `A flow couldn't handle a customer's reply: ${err.message}`, error: err, conversationId: conversation?.id });
      // Unknown state: safer that nothing else answers this message.
      return { consumed: true };
    },
  );
}

// Which Start output a campaign answer takes, if the campaign has a live flow.
async function matchCampaignStart(campaignId, inbound) {
  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { flow: true },
  });
  const flow = campaign?.flow;
  if (!flow || !flow.isActive) return null;
  const trigger = (flow.graph.nodes || []).find((n) => n.type === "trigger");
  if (!trigger) return null;

  // A template quick-reply tap arrives as type "button". Its payload is the
  // button text unless the send set one, so match on both, case-insensitively.
  // A carousel campaign's card tap carries "cb:<card>:<button>" (see
  // templateSend.js). The Start step names those buttons c<card>_<button>.
  const cardTap = /^cb:(\d+):(.+)$/.exec(inbound.buttonPayload || "");
  if (inbound.rawType === "button" && cardTap) {
    const button = (trigger.data.buttons || []).find((b) => b.id === `c${cardTap[1]}_${cardTap[2]}`);
    const target = button && nextNodeId(flow.graph, trigger.id, `btn:${button.id}`);
    if (target) return { flow, triggerId: trigger.id, label: button.title, nextNodeId: target };
  }
  if (inbound.rawType === "button") {
    const said = [inbound.buttonPayload, inbound.content].filter(Boolean).map((s) => s.trim().toLowerCase());
    const button = (trigger.data.buttons || []).find((b) => said.includes(b.title.trim().toLowerCase()));
    const target = button && nextNodeId(flow.graph, trigger.id, `btn:${button.id}`);
    if (target) return { flow, triggerId: trigger.id, label: button.title, nextNodeId: target };
  }
  const anyTarget = nextNodeId(flow.graph, trigger.id, "any");
  if (anyTarget) return { flow, triggerId: trigger.id, label: "Any reply", nextNodeId: anyTarget };
  return null;
}

module.exports = {
  handleInbound, handOffOnAgentReply, expireStaleRuns, parseAnswer, interpolate,
};
