const { handleTemplateStatusWebhook } = require("../../utils/templateStatus");
const prisma = require("../../config/prisma");
const storage = require("../../utils/storage");
const { fetchAndStoreMediaWithRetry } = require("../../utils/whatsappMedia");
const { emitToNumber } = require("../../utils/socket");
const numbers = require("../../utils/whatsappNumbers");
const logAudit = require("../../utils/audit");
const { maskPhone } = logAudit;
const safeError = require("../../utils/safeError");
const { logError } = require("../../utils/errorLog");
const { detectOptIntent, confirmationText } = require("../../utils/optOutKeywords");
const { sendWhatsAppMessage } = require("../../utils/whatsappClient");
const { applySuppressions, liftSuppression } = require("../../utils/optOutSuppression");
const { attributeReply } = require("../../utils/campaignAttribution");
const flowEngine = require("../../utils/flowEngine");
const { autoAssign } = require("../../utils/autoAssign");
const storeEvents = require("../../utils/storeEvents");
const aiAssistant = require("../../utils/aiAssistant");
const { patientWroteData } = require("../../utils/followUp");

// An unrecognized phone_number_id is almost always a misrouted subscription, and
// Meta will keep sending. Log and audit it once per number per hour so a
// misconfiguration is visible without flooding the audit table.
const unknownNumberSeen = new Map();
const UNKNOWN_NUMBER_LOG_INTERVAL_MS = 60 * 60 * 1000;

// Fire-and-forget download of an incoming media message. Retries a few times so
// a single transient failure doesn't strand the file — and even if all retries
// fail, the message keeps its mediaId, so opening it later re-downloads it
// on demand (see getMessageMedia).
const uploadReceivedMedia = async (messageId, mediaId, messageType, whatsappNumberId) => {
  try {
    await fetchAndStoreMediaWithRetry({ messageId, mediaId, messageType, whatsappNumberId });
    console.log(`Webhook: media uploaded (${storage.activeProvider()}) for message ${messageId}`);
  } catch (err) {
    console.error(`Webhook: media upload failed for message ${messageId} (recoverable on view):`, err.message);
  }
};

const MESSAGE_TYPE_MAP = {
  text: "TEXT",
  image: "IMAGE",
  video: "VIDEO",
  audio: "AUDIO",
  document: "DOCUMENT",
  interactive: "TEXT",
  // A tap on one of an approved template's quick-reply buttons — the most common
  // way a patient answers a campaign. It used to be unmapped, and was saved as
  // "[unsupported: button]".
  button: "TEXT",
  sticker: "STICKER",
  // A shared pin and a shared contact card carry no file — they're turned into
  // readable text (see locationText / contactsText) so every list, preview and
  // export shows them without special handling.
  location: "TEXT",
  contacts: "TEXT",
};

// Content saved for a message WhatsApp itself withheld (rawType "unsupported":
// polls, view-once media, video notes, edited messages...). Meta sends no
// content for these, so nothing can be recovered — the inbox shows a card
// telling the agent to ask for it again. The frontend matches this prefix.
const UNSUPPORTED_PREFIX = "[unsupported";
// What the chat list shows for one, instead of the raw placeholder.
const UNSUPPORTED_PREVIEW = "⚠️ Unsupported message";

// "📍 Clinic name\nAddress\nhttps://www.google.com/maps?q=lat,lng" — the inbox
// draws this as a location card (it matches the maps link on the last line).
const locationText = (loc) => {
  if (!loc) return null;
  const lines = ["📍 " + (loc.name || "Shared location")];
  if (loc.address) lines.push(loc.address);
  if (loc.latitude != null && loc.longitude != null) {
    lines.push(`https://www.google.com/maps?q=${loc.latitude},${loc.longitude}`);
  }
  return lines.join("\n");
};

// One line per shared contact: "👤 Name — +971..., +971...".
const contactsText = (contacts) => {
  if (!Array.isArray(contacts) || !contacts.length) return null;
  return contacts
    .map((c) => {
      const name = c.name?.formatted_name || [c.name?.first_name, c.name?.last_name].filter(Boolean).join(" ") || "Contact";
      const phones = (c.phones || []).map((p) => p.phone || p.wa_id).filter(Boolean);
      return "👤 " + name + (phones.length ? " — " + phones.join(", ") : "");
    })
    .join("\n");
};

const extractFromPayload = (body) => {
  const entry = body?.entry?.[0];
  const change = entry?.changes?.[0]?.value;
  const msg = change?.messages?.[0];
  const contact = change?.contacts?.[0];

  if (!msg) return null;

  const phone =
    msg.from ||
    contact?.wa_id ||
    contact?.user_id ||
    msg.from_user_id ||
    null;

  if (!phone) return null;

  const name = contact?.profile?.name || contact?.profile?.username || null;

  const rawType = msg.type;

  // Media id, extracted generically: every media sub-object Meta sends is keyed
  // by its own type and carries an `id` (msg.image.id, msg.document.id, ...).
  // Falling back to msg[rawType]?.id means a NEW media type we haven't mapped
  // yet still gets its id captured, so it stays downloadable/recoverable.
  const mediaId =
    msg.image?.id ||
    msg.video?.id ||
    msg.audio?.id ||
    msg.document?.id ||
    msg.sticker?.id ||
    (rawType ? msg[rawType]?.id : null) ||
    null;

  const mappedType = MESSAGE_TYPE_MAP[rawType];

  const content =
    msg.text?.body ||
    msg.interactive?.button_reply?.title ||
    msg.interactive?.list_reply?.title ||
    (msg.interactive?.type ? msg.interactive[msg.interactive.type]?.title : null) ||
    msg.button?.text ||
    msg.image?.caption ||
    msg.video?.caption ||
    msg.audio?.caption ||
    msg.document?.caption ||
    (rawType === "sticker" ? "[sticker]" : null) ||
    (rawType === "location" ? locationText(msg.location) : null) ||
    (rawType === "contacts" ? contactsText(msg.contacts) : null) ||
    // The patient edited or deleted one of their messages. A Cloud API number
    // gets an edit as "unsupported" (unsupported.type "edit") with no new
    // wording; a number shared with the WhatsApp Business app gets "edit"
    // (with it) and "revoke". Shown as a note in the chat (see NOTICE below).
    (rawType === "unsupported" && msg.unsupported?.type ? `[unsupported: ${msg.unsupported.type}]` : null) ||
    (rawType === "edit" ? (msg.edit?.message?.text?.body ? `✏️ Edited: ${msg.edit.message.text.body}` : "[unsupported: edit]") : null) ||
    (rawType === "revoke" ? "[unsupported: revoke]" : null) ||
    // Diagnostic placeholder: if we couldn't map the type AND there's no media
    // to download, record what the type actually was instead of a generic label.
    (mediaId || mappedType ? "[media message]" : `[unsupported: ${rawType || "unknown"}]`);

  // If Meta sent a media id under an unmapped type, we still don't know the exact
  // kind — treat it as DOCUMENT so it renders as a downloadable file (never a
  // broken player) while the real bytes are fetched by mediaId.
  const messageType = mappedType || (mediaId ? "DOCUMENT" : "TEXT");

  // WA ID of the message being quoted (present when customer replies to a specific message)
  // An edit or delete points at the patient's original message.
  const quotedWhatsappMessageId = msg.context?.id || msg.edit?.original_message_id || msg.revoke?.original_message_id || null;
  // A note that the patient edited or deleted a message: shown in the chat, but
  // not a new message from them (no unread, no waiting, no reopen, no bot).
  const notice = rawType === "edit" || rawType === "revoke" || (rawType === "unsupported" && ["edit", "revoke"].includes(msg.unsupported?.type));

  return {
    // Which of our numbers received this. Meta has always sent it; the app
    // simply had no use for it while there was only one line.
    phoneNumberId: change?.metadata?.phone_number_id || null,
    phone,
    name,
    content,
    mediaId,
    messageType,
    rawType,
    isRecognized: Boolean(mappedType) || notice,
    notice,
    whatsappMessageId: msg.id,
    // When the customer actually sent it (Meta's clock), not when we got it.
    sentAt: msg.timestamp ? new Date(Number(msg.timestamp) * 1000) : null,
    quotedWhatsappMessageId,
    // What a tap actually selected, for flows (utils/flowEngine.js): the id of
    // the button/list row on our own interactive messages, or a template
    // quick-reply's payload. `content` above is only the visible title.
    replyId:
      msg.interactive?.button_reply?.id ||
      msg.interactive?.list_reply?.id ||
      // Any other interactive reply (e.g. a carousel card's quick reply) that
      // carries an id, whatever Meta names the sub-object.
      (msg.interactive?.type ? msg.interactive[msg.interactive.type]?.id : null) ||
      // A carousel card's quick reply sent by a flow carries the flow's id as
      // its payload — same shape as our interactive ids.
      (msg.button?.payload?.startsWith("f:") ? msg.button.payload : null),
    buttonPayload: msg.button?.payload || null,
  };
};

const verifyWebhook = (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    return res.send(challenge);
  }
  // Without this line a rejected verification is invisible here — Meta only
  // shows a generic "couldn't be validated". The token itself is never logged.
  console.warn(
    `Webhook: verification REJECTED (mode=${mode}, token length ${String(token || "").length}, ` +
      `expected ${(process.env.WHATSAPP_VERIFY_TOKEN || "").length}) — check the Verify token in Meta`,
  );
  res.sendStatus(403);
};

const STATUS_MAP = {
  sent: "SENT",
  delivered: "DELIVERED",
  read: "READ",
  failed: "FAILED",
};
// Meta can deliver statuses out of order (a late "delivered" after "read").
// A status only moves forward; FAILED always applies.
const STATUS_RANK = { PENDING: 0, SENT: 1, DELIVERED: 2, READ: 3 };

// WhatsApp's own marketing opt-out ("Offers and announcements" → Stop). Kept as
// a CustomerOptOut with source WHATSAPP, so campaigns skip the customer. It
// never overwrites an existing opt-out's source: a customer who texted STOP
// stays a KEYWORD opt-out.
async function recordWhatsAppMarketingStop(customerId, whatsappNumberId, why) {
  await prisma.customerOptOut.upsert({
    where: { customerId_whatsappNumberId: { customerId, whatsappNumberId } },
    update: {},
    create: { customerId, whatsappNumberId, source: "WHATSAPP" },
  });
  console.log(`Webhook: customer ${customerId} stopped marketing via WhatsApp (${why})`);
  logAudit({
    action: "CUSTOMER_OPTED_OUT",
    actor: null,
    targetType: "Customer",
    targetId: customerId,
    details: { source: "WHATSAPP", whatsappNumberId, why },
  });
}

// Tells open chats on these lines that the customer's opt-out changed, so the
// banner and template warnings update without a reload (the same event the
// team's own opt-out controls send — see optout.controller.js). The page
// matches it by customerId.
const announceOptOutChange = (customerId, whatsappNumberIds) => {
  for (const id of whatsappNumberIds) emitToNumber(id, "customer.opt_out_changed", { customerId });
};

// A WhatsApp "Stop promotions" (stop=true) or "resume" (stop=false) from a
// phone that isn't a contact: kept in the phone-number suppression list that
// applySuppressions() reads when the contact is created.
async function rememberPhoneLineOptOut(phone, whatsappNumberId, stop) {
  if (!stop) return liftSuppression(phone, { whatsappNumberId, sources: ["WHATSAPP"] });
  const row = await prisma.optOutSuppression.findUnique({ where: { phone } });
  const lines = (Array.isArray(row?.lines) ? row.lines : []).filter((l) => Number(l.whatsappNumberId) !== whatsappNumberId);
  lines.push({ whatsappNumberId, source: "WHATSAPP", optedOutAt: new Date().toISOString() });
  await prisma.optOutSuppression.upsert({
    where: { phone },
    update: { lines },
    create: { phone, global: false, lines },
  });
  logAudit({ action: "PHONE_OPTED_OUT", actor: null, targetType: "Phone", targetId: 0, details: { source: "WHATSAPP", whatsappNumberId, phone: maskPhone(phone) } });
}

// field "user_preferences": value.user_preferences[] = { wa_id, category:
// "marketing_messages", value: "stop" | "resume", detail, timestamp }.
const handleUserPreferences = async (value) => {
  const number = await numbers.getByPhoneNumberId(value?.metadata?.phone_number_id);
  if (!number) return;
  for (const pref of value?.user_preferences || []) {
    if (pref.category !== "marketing_messages") continue;
    const customer = await prisma.customer.findUnique({ where: { phone: String(pref.wa_id) } });
    if (!customer) {
      // Not a contact (yet): remember it by phone, so a later import or a first
      // message from them comes with the opt-out already in place.
      await rememberPhoneLineOptOut(String(pref.wa_id), number.id, pref.value === "stop");
      console.log(`Webhook: marketing preference "${pref.value}" for a phone not in contacts — remembered`);
      continue;
    }
    if (pref.value === "stop") {
      await recordWhatsAppMarketingStop(customer.id, number.id, "user_preferences stop");
      announceOptOutChange(customer.id, [number.id]);
    } else if (pref.value === "resume") {
      // Only lift WhatsApp's own opt-out; a STOP keyword or a manual opt-out stays.
      const { count } = await prisma.customerOptOut.deleteMany({
        where: { customerId: customer.id, whatsappNumberId: number.id, source: "WHATSAPP" },
      });
      await liftSuppression(customer.phone, { whatsappNumberId: number.id, sources: ["WHATSAPP"] });
      if (count) {
        announceOptOutChange(customer.id, [number.id]);
        console.log(`Webhook: customer ${customer.id} resumed marketing via WhatsApp`);
        logAudit({
          action: "CUSTOMER_OPTED_IN",
          actor: null,
          targetType: "Customer",
          targetId: customer.id,
          details: { source: "WHATSAPP", whatsappNumberId: number.id },
        });
      }
    }
  }
};

// Meta may batch several statuses into one payload; each is handled on its own.
const handleStatusUpdate = async (value) => {
  for (const statusEntry of value?.statuses || []) {
    await handleOneStatus(statusEntry);
  }
};

// A status can arrive before the sender has saved Meta's message id: Meta
// answers the send request and fires the "sent" (or a fast "failed") webhook
// at almost the same moment. For a fresh status, look again a couple of times
// before giving up; an old one (a replayed delivery) is not waited for.
const STATUS_LOOKUP_RETRY_MS = (process.env.WEBHOOK_STATUS_RETRY_MS || "3000,10000").split(",").map(Number);
async function findMessageForStatus(whatsappMessageId, timestamp) {
  const find = () =>
    prisma.message.findUnique({
      where: { whatsappMessageId },
      include: { conversation: { select: { whatsappNumberId: true, customerId: true } } },
    });
  let message = await find();
  const ageMs = timestamp ? Date.now() - Number(timestamp) * 1000 : 0;
  if (message || ageMs > 2 * 60 * 1000) return message;
  for (const wait of STATUS_LOOKUP_RETRY_MS) {
    await new Promise((r) => setTimeout(r, wait));
    message = await find();
    if (message) return message;
  }
  console.log(`Webhook: status for unknown message ${whatsappMessageId} — not ours, or never saved`);
  return null;
}

const handleOneStatus = async (statusEntry) => {
  const { id: whatsappMessageId, status } = statusEntry;
  const mapped = STATUS_MAP[status];
  if (!mapped) return;

  // whatsappMessageId is globally unique across Meta, so this lookup stays
  // correct without a number filter — but the emit still has to be scoped.
  const message = await findMessageForStatus(whatsappMessageId, statusEntry.timestamp);
  if (!message) return;

  // 131050: the customer stopped marketing messages in WhatsApp itself. Record
  // it like any other opt-out so campaigns stop retrying them.
  if (status === "failed" && Number(statusEntry.errors?.[0]?.code) === 131050) {
    await recordWhatsAppMarketingStop(message.conversation.customerId, message.conversation.whatsappNumberId, "send failed with 131050");
  }

  // Meta's billing verdict rides on the sent/delivered statuses. Kept as-is:
  // it is the only authority on whether this message cost money.
  const data = {};
  const goesBack = mapped !== "FAILED" && (STATUS_RANK[message.status] ?? -1) > STATUS_RANK[mapped];
  if (!goesBack) data.status = mapped;
  const pricing = statusEntry.pricing;
  if (pricing && typeof pricing.billable === "boolean") {
    data.billable = pricing.billable;
    data.pricingCategory = pricing.category || null;
    data.pricingType = pricing.type || null;
  }
  if (status === "failed" && statusEntry.errors?.[0]) {
    data.errorCode = Number(statusEntry.errors[0].code) || null;
    data.errorTitle = statusEntry.errors[0].title || null;
  }

  await prisma.message.update({
    where: { id: message.id },
    data,
  });

  // A message the online store asked for: how it ended goes back to the store
  // (utils/storeEvents.js). Meta's price may have come with an earlier status.
  storeEvents
    .noteDelivery(message.id, {
      status: mapped,
      pricing: pricing && typeof pricing.billable === "boolean" ? pricing : { billable: message.billable, category: message.pricingCategory },
      error: statusEntry.errors?.[0] ? `${statusEntry.errors[0].code} ${statusEntry.errors[0].title || ""}`.trim() : null,
    })
    .catch((err) => console.error("Webhook: store delivery note failed:", err.message));

  // A campaign send Meta accepted and then failed: move that recipient from
  // SENT to FAILED so the campaign's Sent/Failed counts are true.
  if (mapped === "FAILED") {
    const recipients = await prisma.campaignRecipient.findMany({
      where: { messageId: message.id, status: "SENT" },
      select: { id: true, campaignId: true },
    });
    const errText = statusEntry.errors?.[0] ? `${statusEntry.errors[0].code} ${statusEntry.errors[0].title || ""}`.trim() : "Failed after sending";
    for (const r of recipients) {
      const { count } = await prisma.campaignRecipient.updateMany({
        where: { id: r.id, status: "SENT" },
        data: { status: "FAILED", error: errText },
      });
      if (count === 0) continue;
      const updated = await prisma.campaign.update({
        where: { id: r.campaignId },
        data: { sentCount: { decrement: 1 }, failedCount: { increment: 1 } },
        select: { sentCount: true, failedCount: true, totalRecipients: true },
      });
      emitToNumber(message.conversation.whatsappNumberId, "campaign.progress", { campaignId: r.campaignId, ...updated });
    }
  }

  // On failure, Meta puts the reason in statusEntry.errors — log it loudly so a
  // FAILED status is actually diagnosable (code + title + details), instead of a
  // bare "status → FAILED" that tells you nothing about why delivery failed.
  if (status === "failed" && Array.isArray(statusEntry.errors) && statusEntry.errors.length) {
    const err = statusEntry.errors[0];
    const details = err.error_data?.details || err.message || "";
    console.error(
      `Webhook: message ${whatsappMessageId} FAILED — code ${err.code} (${err.title})` +
      (details ? ` — ${details}` : "") +
      (err.href ? ` [${err.href}]` : ""),
    );
    logError({
      source: "delivery",
      code: err.code,
      message: `Meta couldn't deliver a message: ${err.title || "failed"}${details && details !== err.title ? ` — ${details}` : ""}`,
      details: { metaError: err, messageId: message.id, senderType: message.senderType },
      conversationId: message.conversationId,
      numberId: message.conversation.whatsappNumberId,
    });
  } else {
    console.log(`Webhook: message ${whatsappMessageId} status → ${mapped}`);
  }
  emitToNumber(message.conversation.whatsappNumberId, "message.status_updated", {
    messageId: message.id,
    status: mapped,
  });
};

const handleReaction = async (value) => {
  const msg = value?.messages?.[0];
  if (!msg || msg.type !== "reaction") return;

  const { message_id: targetWaId, emoji } = msg.reaction;

  const target = await prisma.message.findFirst({
    where: { whatsappMessageId: targetWaId },
    include: { conversation: { select: { whatsappNumberId: true } } },
  });
  if (!target) {
    console.log("Webhook: reaction target not found, skipping");
    return;
  }

  // reactions stored as { "👍": count, "❤️": count, ... }
  const reactions = (target.reactions && typeof target.reactions === "object") ? { ...target.reactions } : {};

  if (emoji) {
    reactions[emoji] = (reactions[emoji] || 0) + 1;
    console.log(`Webhook: reaction ${emoji} on message ${target.id}`);
  } else {
    // Empty emoji = customer removed their reaction — no per-sender tracking, so skip decrement
    console.log(`Webhook: reaction removed on message ${target.id} (skipped)`);
  }

  await prisma.message.update({ where: { id: target.id }, data: { reactions } });
  emitToNumber(target.conversation.whatsappNumberId, "message.reaction", {
    messageId: target.id,
    reactions,
  });
};

// WhatsApp opt-out compliance: STOP / START style messages from customers, in
// English and Arabic — see utils/optOutKeywords.js for the words and why
// CANCEL / «إلغاء» alone are not among them. WhatsApp's own "Stop promotions"
// switch is handled separately (user_preferences / error 131050).

// Tells the patient their opt-out / opt-in was recorded. A plain message is
// fine: they just wrote, so the 24-hour window is open. Never allowed to fail
// the webhook — the opt-out itself is already saved.
async function sendOptConfirmation({ number, conversation, customer, text }) {
  let message;
  try {
    message = await prisma.message.create({
      data: { conversationId: conversation.id, senderType: "BOT", senderId: null, content: text, messageType: "TEXT", status: "PENDING" },
    });
    const credentials = await numbers.getCredentials(number.id);
    const { whatsappMessageId } = await sendWhatsAppMessage({ number: credentials, to: customer.phone, content: text, messageType: "TEXT" });
    message = await prisma.message.update({ where: { id: message.id }, data: { whatsappMessageId, status: "SENT" } });
    await prisma.conversation.update({
      where: { id: conversation.id },
      data: { lastMessage: text, lastMessageAt: new Date(), lastSenderType: "BOT" },
    });
  } catch (err) {
    console.error("Webhook: opt-out confirmation not sent:", err.response?.data?.error?.message || err.message);
    logError({ source: "send", code: err.response?.data?.error?.code, message: "Couldn't send the opt-out / opt-in confirmation to a patient (their choice is saved)", error: err, conversationId: conversation.id, numberId: number.id });
    if (message) message = await prisma.message.update({ where: { id: message.id }, data: { status: "FAILED" } }).catch(() => message);
  }
  if (message) {
    emitToNumber(number.id, "message.created", { message, conversationId: conversation.id });
    emitToNumber(number.id, "conversation.updated", { conversationId: conversation.id });
  }
}

// Save first, then answer, then handle. Meta never re-sends a delivery it got
// a 200 for, so answering before the delivery is stored anywhere meant a crash
// in that moment lost the customer's message for good. If the save itself
// fails, Meta gets a 500 and re-sends later — the one case where its retry is
// exactly what we want. Handling stays after the 200: Meta wants a fast answer.
const receiveWhatsAppMessage = async (req, res) => {
  let event;
  try {
    event = await prisma.webhookEvent.create({ data: { payload: req.body || {} } });
  } catch (err) {
    console.error("Webhook: could not save delivery — answering 500 so Meta re-sends it:", err.message);
    logError({ source: "webhook", message: "Couldn't save an incoming WhatsApp webhook — Meta will re-send it", error: err });
    return res.sendStatus(500);
  }
  res.sendStatus(200);
  await processWebhookEvent(event);
};

// Handle one saved delivery and record the outcome. Safe to run again on the
// same event: inbound messages are de-duplicated by WhatsApp id and statuses
// only move forward. Used by receive above and by jobs/webhookRecovery.js.
const processWebhookEvent = async (event) => {
  const body = event.payload || {};
  const errors = [];
  // Meta can batch several entries/changes into one delivery. Each is handled
  // on its own, in order, as a single-change payload — the shape the rest of
  // this file expects. One failing change doesn't stop the others.
  for (const entry of body.entry || []) {
    for (const change of entry?.changes || []) {
      try {
        await processChangePayload({ ...body, entry: [{ ...entry, changes: [change] }] });
      } catch (err) {
        errors.push(err);
      }
    }
  }
  await prisma.webhookEvent
    .update({
      where: { id: event.id },
      data: errors.length
        ? { attempts: { increment: 1 }, lastError: String(errors[0].message || errors[0]).slice(0, 1000) }
        : { attempts: { increment: 1 }, processedAt: new Date(), lastError: null },
    })
    .catch((err) => console.error(`Webhook: could not record outcome of event ${event.id}:`, err.message));
  return errors.length === 0;
};

const processChangePayload = async (body) => {
  try {
    const change = body?.entry?.[0]?.changes?.[0];
    const value = change?.value;

    // Meta approved/rejected a template: record it and notify the app.
    if (change?.field === "message_template_status_update") {
      await handleTemplateStatusWebhook(value);
      return;
    }
    // Customer stopped/resumed "Offers and announcements" in WhatsApp.
    if (change?.field === "user_preferences") {
      await handleUserPreferences(value);
      return;
    }
    // Meta re-categorised a template (e.g. Utility → Marketing): recorded at
    // once instead of at the next 30-minute sync.
    if (change?.field === "template_category_update") {
      await require("../../utils/templateStatus").handleTemplateCategoryWebhook(value);
      return;
    }
    // A line's quality or messaging limit changed: re-read it from Meta now
    // (pausing campaigns if it dropped) instead of waiting for the next check.
    if (change?.field === "phone_number_quality_update") {
      const digits = String(value?.display_phone_number || "").replace(/\D/g, "");
      const line = (await numbers.getAll()).find((n) => String(n.displayPhoneNumber || "").replace(/\D/g, "") === digits);
      if (line) await require("../../jobs/numberQualityWatch").checkNumberQuality({ numberIds: [line.id] });
      return;
    }
    // Every other subscribed field (tracking_events, history, security…)
    // carries no messages: it falls through and is skipped below.

    if (value?.statuses?.length) {
      await handleStatusUpdate(value);
      return;
    }

    // Reaction webhooks: type === "reaction" inside messages array
    if (value?.messages?.[0]?.type === "reaction") {
      await handleReaction(value);
      return;
    }

    const extracted = extractFromPayload(body);
    if (!extracted) {
      console.log("Webhook: no message extracted from payload — skipping");
      return;
    }

    const { phoneNumberId, phone, name, content, mediaId, messageType, rawType, isRecognized, notice, whatsappMessageId, sentAt, quotedWhatsappMessageId, replyId, buttonPayload } = extracted;

    // Route to the line that received the message. Meta already has its 200
    // (the delivery is saved); a failure below leaves the saved event
    // unprocessed for jobs/webhookRecovery.js to retry.
    const number = await numbers.getByPhoneNumberId(phoneNumberId);
    if (!number) {
      const last = unknownNumberSeen.get(phoneNumberId) || 0;
      if (Date.now() - last > UNKNOWN_NUMBER_LOG_INTERVAL_MS) {
        unknownNumberSeen.set(phoneNumberId, Date.now());
        console.warn(
          `Webhook: message for UNKNOWN phone_number_id ${phoneNumberId} - ignored. ` +
          "Add it with: npm run seed:numbers, or unsubscribe it in the Meta app.",
        );
        // Deliberately not auto-creating a WhatsAppNumber row: that would turn a
        // typo or a stray subscription into a silent config change.
        await prisma.auditLog
          .create({
            data: {
              action: "WEBHOOK_UNKNOWN_NUMBER",
              targetType: "WhatsAppNumber",
              targetId: 0,
              details: { phoneNumberId, from: phone },
            },
          })
          .catch(() => {});
      }
      return;
    }
    console.log("Webhook: processing inbound message | type:", messageType, "| rawType:", rawType);

    // Diagnostic: when Meta sends a type we don't cleanly recognize, log the full
    // raw message so we can see its exact shape and add proper handling. This is
    // what makes an "[unsupported: ...]" / uncaptured-media case debuggable —
    // the payload is otherwise not stored anywhere.
    // "unsupported" is skipped: that's WhatsApp withholding the message, so
    // there's nothing for us to add handling for.
    if (!isRecognized && rawType !== "unsupported") {
      const rawMsg = body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
      console.warn("Webhook: UNRECOGNIZED message type '" + rawType + "' — raw payload:", JSON.stringify(rawMsg));
      logError({
        source: "webhook",
        code: rawType,
        message: `A customer sent a message type the inbox doesn't show yet ("${rawType}")`,
        details: { type: rawType, rawMessage: { ...rawMsg, from: undefined } },
      });
    }

    // Deduplicate: if we already saved this WhatsApp message ID, skip it
    if (whatsappMessageId) {
      const duplicate = await prisma.message.findFirst({ where: { whatsappMessageId } });
      if (duplicate) {
        console.log("Webhook: duplicate message ignored, id:", whatsappMessageId);
        return;
      }
    }

    // Use upsert to avoid race condition when two webhooks arrive simultaneously for the same customer
    // The WhatsApp profile name ("Mom ❤️", a nickname) only fills an empty name:
    // a name the team typed or imported (chart name) is never overwritten.
    const isNew = !(await prisma.customer.findUnique({ where: { phone }, select: { id: true } }));
    let customer = await prisma.customer.upsert({
      where: { phone },
      update: {},
      create: { phone, name },
    });
    // A patient whose contact was deleted while opted out writes in again:
    // their opt-outs come back with the new contact.
    if (isNew && (await applySuppressions([phone]))) {
      customer = await prisma.customer.findUnique({ where: { id: customer.id } });
    }
    if (!customer.name && name) {
      customer = await prisma.customer.update({ where: { id: customer.id }, data: { name } });
    }
    console.log("Webhook: customer id", customer.id);

    // Honor opt-out / opt-in keywords (STOP / START, etc.) from the customer.
    // Consent is recorded against the number that received the keyword. A STOP
    // to the marketing line must not silence clinic appointment reminders.
    // (Customer.optedOut remains a separate, global do-not-contact switch.)
    // Words and phrases (English and Arabic) live in utils/optOutKeywords.js.
    // Template quick replies arrive as TEXT too, so WhatsApp's "Stop
    // promotions" button on a marketing template is caught here as well.
    const optIntent = messageType === "TEXT" ? detectOptIntent(content) : null;
    // Sent back once the change is recorded (see sendOptConfirmation below).
    let optConfirmation = null;
    // Lines whose open chats must refresh their opt-out banner (announced once
    // the message itself is on screen, below).
    let optChangedLines = [];
    const keyword = String(content || "").trim().slice(0, 30);
    if (optIntent === "OUT" || optIntent === "OUT_ALL") {
      // STOPALL: every line, marked KEYWORD_ALL so the patient's own START —
      // on any line — can undo it. (Customer.optedOut stays the team's switch.)
      const lineIds = optIntent === "OUT_ALL" ? (await numbers.getAll()).map((n) => n.id) : [number.id];
      const source = optIntent === "OUT_ALL" ? "KEYWORD_ALL" : "KEYWORD";
      for (const whatsappNumberId of lineIds) {
        await prisma.customerOptOut.upsert({
          where: { customerId_whatsappNumberId: { customerId: customer.id, whatsappNumberId } },
          update: {},
          create: { customerId: customer.id, whatsappNumberId, source },
        });
      }
      console.log("Webhook: customer", customer.id, "opted OUT of", optIntent === "OUT_ALL" ? "every line" : number.label);
      logAudit({
        action: "CUSTOMER_OPTED_OUT",
        actor: null,
        targetType: "Customer",
        targetId: customer.id,
        details: { source, scope: optIntent === "OUT_ALL" ? "all" : "line", whatsappNumberId: number.id, keyword },
      });
      optConfirmation = confirmationText(optIntent, content);
      optChangedLines = lineIds;
    } else if (optIntent === "IN") {
      // START undoes only what the customer did themselves: a STOP on this
      // line, WhatsApp's own stop on this line, and a STOPALL on any line. An
      // opt-out the team recorded, or one that came in with an import, stays
      // until the team lifts it.
      const { count } = await prisma.customerOptOut.deleteMany({
        where: {
          customerId: customer.id,
          OR: [
            { whatsappNumberId: number.id, source: { in: ["KEYWORD", "WHATSAPP"] } },
            { source: "KEYWORD_ALL" },
          ],
        },
      });
      await liftSuppression(phone, { whatsappNumberId: number.id, sources: ["KEYWORD", "WHATSAPP"] });
      for (const n of await numbers.getAll({ includeInactive: true })) {
        await liftSuppression(phone, { whatsappNumberId: n.id, sources: ["KEYWORD_ALL"] });
      }
      console.log("Webhook: customer", customer.id, count ? "opted IN to" : "sent START (no self opt-out to lift) on", number.label);
      if (count) {
        // START can lift a STOPALL, so every line's chats may change.
        optChangedLines = (await numbers.getAll()).map((n) => n.id);
        logAudit({
          action: "CUSTOMER_OPTED_IN",
          actor: null,
          targetType: "Customer",
          targetId: customer.id,
          details: { source: "KEYWORD", scope: "line", whatsappNumberId: number.id, keyword },
        });
      }
      // Only promise "subscribed again" when it's true: a team or import
      // opt-out (or the all-lines switch) still stops marketing here.
      const stillOut = customer.optedOut || (await prisma.customerOptOut.count({
        where: { customerId: customer.id, whatsappNumberId: number.id },
      })) > 0;
      if (!stillOut) optConfirmation = confirmationText("IN", content);
    }

    // Use upsert to avoid race condition when creating conversation
    const conversation = await prisma.conversation.upsert({
      where: {
        customerId_whatsappNumberId: { customerId: customer.id, whatsappNumberId: number.id },
      },
      update: {},
      create: { customerId: customer.id, whatsappNumberId: number.id },
    });
    console.log("Webhook: conversation id", conversation.id);

    // Resolve quoted message: look up by WA ID to get our local DB id
    let quotedMessageId = null;
    if (quotedWhatsappMessageId) {
      const quoted = await prisma.message.findFirst({ where: { whatsappMessageId: quotedWhatsappMessageId } });
      quotedMessageId = quoted?.id ?? null;
    }

    let message;
    try {
      message = await prisma.message.create({
        data: {
          conversationId: conversation.id,
          senderType: "CUSTOMER",
          senderId: null,
          content,
          messageType,
          mediaId,
          whatsappMessageId,
          quotedMessageId,
          status: null,
        },
      });
    } catch (err) {
      // The same delivery handled twice at once (Meta re-sent it, or recovery
      // re-ran it): the check above passed for both, the unique id lets only
      // one through.
      if (err.code === "P2002") {
        console.log("Webhook: duplicate message ignored (concurrent), id:", whatsappMessageId);
        return;
      }
      throw err;
    }
    console.log("Webhook: saved message id", message.id, quotedMessageId ? `(reply to ${quotedMessageId})` : "");

    // NOTICE: the patient edited or deleted an earlier message. Shown in the
    // chat as a note; nothing else happens (it isn't a new question).
    if (notice) {
      emitToNumber(number.id, "message.created", { message, conversationId: conversation.id });
      emitToNumber(number.id, "conversation.updated", { conversationId: conversation.id });
      return;
    }

    // Is this answering a campaign? Never allowed to break message intake: the
    // message is already saved, and attribution is only a link on top of it.
    let campaignReply = null;
    try {
      campaignReply = await attributeReply({
        messageId: message.id,
        customerId: customer.id,
        whatsappNumberId: number.id,
        quotedWhatsappMessageId,
        // The 7-day window is measured from when the customer sent it, so a
        // message delivered late (phone offline, replayed webhook) is judged
        // by its real time.
        now: sentAt && sentAt <= new Date() ? sentAt : new Date(),
      });
      if (campaignReply) {
        // So the live bubble shows its "Reply to <campaign>" tag straight away.
        message.campaignRecipientId = campaignReply.recipientId;
        message.campaignRecipient = { campaign: campaignReply.campaign };
        console.log(`Webhook: message ${message.id} answers campaign ${campaignReply.campaign.id} (${campaignReply.via})`);
        emitToNumber(number.id, "campaign.replied", {
          campaignId: campaignReply.campaign.id,
          conversationId: conversation.id,
          messageId: message.id,
        });
      }
    } catch (err) {
      console.error("Webhook: campaign attribution failed (message kept):", err.message);
    }

    // Fire-and-forget: upload media to storage in background
    if (mediaId) {
      uploadReceivedMedia(message.id, mediaId, messageType, number.id);
    }

    // A patient writing to a chat marked Resolved reopens it, so a new question
    // can never sit unseen in the resolved pile.
    const reopening = conversation.status === "RESOLVED";
    // A patient writing again also clears the chat's outcome: a pending
    // follow-up is moot (they came back on their own), and an old retired tag
    // (Not interested / No answer / Booked) would only be stale. Any message
    // counts, a STOP keyword included: opt-out is recorded above, separately.
    const clearingOutcome = Boolean(conversation.outcome || conversation.followUpAt);
    // A reopened chat goes back to its owner when they're online; when they
    // aren't, it returns to Unassigned so an online agent gets it (below).
    let ownerAway = false;
    const previousOwnerId = conversation.assignedAgentId;
    if (reopening && previousOwnerId) {
      const owner = await prisma.user.findUnique({ where: { id: previousOwnerId }, select: { status: true, isActive: true } });
      ownerAway = !owner || !owner.isActive || owner.status !== "ONLINE";
    }

    await prisma.conversation.update({
      where: { id: conversation.id },
      data: {
        unreadCount: { increment: 1 },
        lastMessage: content.startsWith(UNSUPPORTED_PREFIX) ? UNSUPPORTED_PREVIEW : content,
        lastMessageAt: new Date(),
        lastSenderType: "CUSTOMER",
        lastCustomerMessageAt: new Date(),
        // Starts the "waiting for a reply" clock if it isn't running already.
        ...patientWroteData(conversation),
        // The previous outcome (kept in the history) no longer shows as current.
        ...(reopening || clearingOutcome
          ? { outcome: null, outcomeAt: null, outcomeById: null, followUpAt: null, followUpNotifiedAt: null }
          : {}),
        // Reopening a resolved chat starts fresh: the wait from now.
        ...(reopening ? { status: "OPEN", awaitingReplySince: new Date() } : {}),
        ...(ownerAway ? { assignedAgentId: null, assignedAt: null, assignedAuto: false } : {}),
      },
    });
    if (ownerAway) {
      conversation.assignedAgentId = null; // so automatic assignment below picks an online agent
      emitToNumber(number.id, "conversation.assigned", { conversationId: conversation.id, agentId: null, agentUsername: null });
      logAudit({
        action: "conversation.unassigned",
        actor: null,
        targetType: "conversation",
        targetId: conversation.id,
        details: { previousAgentId: previousOwnerId, reason: "the patient wrote again while the owner was offline" },
      });
    }

    if (clearingOutcome) {
      emitToNumber(number.id, "conversation.outcome", { conversationId: conversation.id, outcome: null });
    }
    // A reopen is recorded below (with the previous outcome); otherwise the
    // clear gets its own entry, actorless like the reopen.
    if (clearingOutcome && !reopening) {
      logAudit({
        action: "conversation.outcome_set",
        actor: null,
        targetType: "conversation",
        targetId: conversation.id,
        details: {
          outcome: null,
          previousOutcome: conversation.outcome || null,
          followUpAt: null,
          previousFollowUpAt: conversation.followUpAt || null,
          reason: "customer wrote",
        },
      });
    }

    if (reopening) {
      emitToNumber(number.id, "conversation.status_changed", { conversationId: conversation.id, status: "OPEN" });
      logAudit({
        action: "conversation.status_changed",
        actor: null,
        targetType: "conversation",
        targetId: conversation.id,
        details: { status: "OPEN", previousStatus: "RESOLVED", reason: "customer replied", previousOutcome: conversation.outcome || null },
      });
    }

    emitToNumber(number.id, "message.created", { message, conversationId: conversation.id });
    emitToNumber(number.id, "conversation.updated", { conversationId: conversation.id });
    announceOptOutChange(customer.id, optChangedLines);

    if (optConfirmation) await sendOptConfirmation({ number, conversation, customer, text: optConfirmation });

    // Campaign automation. After the message is saved and shown, so a flow
    // problem can never lose or delay the customer's message; handleInbound
    // catches its own errors.
    const flowDone = flowEngine.handleInbound({
      numberId: number.id,
      customer,
      conversation,
      inbound: { rawType, content, replyId, buttonPayload, whatsappMessageId },
      campaignReply,
      // The flow engine only needs to know the patient opted out.
      optIntent: optIntent === "OUT_ALL" ? "OUT" : optIntent,
    });
    // Nobody owns the chat: once the flow has had its say (it may be talking
    // to the patient, or hand them over itself), the store's AI answers it
    // when it's switched on (utils/aiAssistant.js); otherwise the next online
    // agent gets it, so the team doesn't race for it. A STOP needs no one.
    const stopping = optIntent === "OUT" || optIntent === "OUT_ALL";
    if (!conversation.assignedAgentId && !stopping) {
      flowDone.then(async ({ consumed } = {}) => {
        // A message the flow took (a tap on its button, an answer to its
        // question) is the flow's — even when that tap ended the flow, so the
        // AI never answers it a second time.
        // Nor is it given to an agent: the flow answered it (or hands over
        // itself, with its own assignment).
        if (consumed) return;
        const aiTook = await aiAssistant.handleInbound({ numberId: number.id, conversation, customer, message, rawType, content, name, optIntent });
        if (!aiTook) await autoAssign(conversation.id, { reason: "new message" });
      });
    }
    // STOP: the AI stops in this chat, and the store's own WhatsApp switch goes off too.
    if (stopping) {
      aiAssistant.stop(conversation.id, "the customer opted out");
      storeEvents.sendStoreConsent(customer.phone, false);
    }
    // They opted back in (START…): the store's switch goes back on too.
    if (optIntent === "IN") storeEvents.sendStoreConsent(customer.phone, true);
    console.log("Webhook: done ✓");
  } catch (err) {
    console.error("=== WEBHOOK PROCESSING ERROR ===");
    console.error(safeError(err));
    logError({ source: "webhook", message: `Couldn't process an incoming WhatsApp message — it will be retried: ${err.message}`, error: err });
    // Re-thrown so the saved event stays unprocessed and recovery retries it.
    throw err;
  }
};

module.exports = { verifyWebhook, receiveWhatsAppMessage, processWebhookEvent };
