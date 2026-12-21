// GET /api/campaigns/:id/export — everything about one campaign, one row per
// recipient, for the detail page's Excel export (built in the browser).
//
// What the patients wrote back (reply text) is chat content: it is included
// only for someone who may read chats (conversation:read). Marketing and
// directors get "Replied: yes, when" without the words.

const prisma = require("../../config/prisma");
const AppError = require("../../utils/AppError");
const { roleHasPermission } = require("../../config/permissions");
const { groupOf } = require("./campaignResend");
const { periodOf } = require("./campaignPeriod");

const GROUP_LABEL = {
  replied: "Replied",
  read: "Read, no reply",
  delivered: "Delivered, not read",
  sent: "Sent, no delivery report",
  marketing_limit: "Not delivered: Meta's marketing limit",
  failed_other: "Not delivered: failed",
  not_confirmed: "Not confirmed (send interrupted)",
  skipped_limit: "Skipped: frequency limit",
  not_sent: "Never sent",
  unreachable: "Can't receive WhatsApp",
  opted_out: "Skipped: opted out",
};

// A reply's words: plain text as is; a button tap or list pick as its title.
function replyText(m) {
  if (!m) return null;
  const c = String(m.content || "");
  if (c.startsWith("{")) {
    try {
      const j = JSON.parse(c);
      return String(j.title || j.text || j.body || j.caption || c).slice(0, 500);
    } catch {}
  }
  return (c || `[${String(m.messageType || "message").toLowerCase()}]`).slice(0, 500);
}

// Every tappable title the patient could have pressed: the template's quick
// replies (and carousel card buttons) plus every button, list row and card
// button in the campaign's flow. Link buttons are left out — WhatsApp doesn't
// tell us when a link is opened. A tap arrives as a message whose text is the
// title, so a reply matching one of these is counted as a click.
const norm = (s) => String(s || "").trim().toLowerCase();
function tapTitles(template, flowGraph) {
  const titles = new Set();
  const addButtons = (list) => {
    for (const b of Array.isArray(list) ? list : []) {
      if (b && b.title && String(b.type || "").toUpperCase() !== "URL" && !b.url) titles.add(norm(b.title));
    }
  };
  addButtons(template?.buttons);
  for (const c of Array.isArray(template?.cards) ? template.cards : []) addButtons(c?.buttons);
  for (const n of Array.isArray(flowGraph?.nodes) ? flowGraph.nodes : []) {
    const d = n?.data || {};
    addButtons(d.buttons);
    for (const r of Array.isArray(d.rows) ? d.rows : []) if (r?.title) titles.add(norm(r.title));
    for (const c of Array.isArray(d.cards) ? d.cards : []) addButtons(c?.buttons);
  }
  titles.delete("");
  return titles;
}

// A flow's answers as "variable: value; …".
function answersOf(run) {
  const a = run?.data && typeof run.data === "object" ? run.data.answers : null;
  if (!a || typeof a !== "object") return "";
  return Object.entries(a).map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join("; ").slice(0, 500);
}

const exportCampaign = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const canReadChats = roleHasPermission(req.user.role, "conversation:read");
    // ?from=&to= (Dubai days): replies and clicks counted only inside it.
    const period = periodOf(req.query);
    const campaign = await prisma.campaign.findFirst({
      where: { id, whatsappNumberId: req.numberId, deletedAt: null },
      select: {
        id: true, name: true, status: true, category: true, createdAt: true, scheduledAt: true, startedAt: true, completedAt: true,
        totalRecipients: true, sentCount: true, failedCount: true, skippedCount: true, headerMediaUrl: true,
        pauseReason: true, pauseDetail: true, audienceSnapshot: true, submittedAt: true, reviewedAt: true, rejectionReason: true,
        template: { select: { name: true, language: true, category: true, metaCategory: true, buttons: true, cards: true } },
        whatsappNumber: { select: { id: true, label: true, displayPhoneNumber: true } },
        createdBy: { select: { name: true, username: true } },
        submittedBy: { select: { name: true, username: true } },
        reviewedBy: { select: { name: true, username: true } },
        flow: { select: { name: true, graph: true } },
      },
    });
    if (!campaign) return next(new AppError("Campaign not found", 404));
    const numberId = campaign.whatsappNumber.id;

    const [recipients, runs] = await Promise.all([
      prisma.campaignRecipient.findMany({
        where: { campaignId: id },
        orderBy: { id: "asc" },
        select: {
          id: true, status: true, error: true, sentAt: true, repliedAt: true, attempts: true,
          customer: {
            select: {
              id: true, name: true, phone: true, chartNumber: true, tags: true, optedOut: true,
              optOuts: { where: { whatsappNumberId: numberId }, select: { id: true }, take: 1 },
            },
          },
          message: { select: { status: true, errorCode: true, errorTitle: true, billable: true, pricingCategory: true } },
          _count: { select: { replies: true } },
          ...(canReadChats
            ? { replies: { where: { deletedAt: null }, orderBy: { createdAt: "asc" }, take: 1, select: { content: true, messageType: true, createdAt: true } } }
            : {}),
        },
      }),
      campaign.flow
        ? prisma.flowRun.findMany({
            where: { campaignId: id },
            orderBy: { startedAt: "asc" },
            select: { customerId: true, status: true, data: true, startedAt: true, completedAt: true },
          })
        : [],
    ]);
    const runByCustomer = new Map(runs.map((r) => [r.customerId, r])); // the latest run wins

    // Button taps: replies whose text is one of our button / list titles.
    // Only the titles are exported (our own wording), never typed text.
    const titles = tapTitles(campaign.template, campaign.flow?.graph);
    const tapsByRecipient = new Map();
    // Replies inside the period, per recipient.
    const periodReplies = new Map();
    if (period) {
      const grouped = await prisma.message.groupBy({
        by: ["campaignRecipientId"],
        where: { campaignRecipient: { campaignId: id }, senderType: "CUSTOMER", deletedAt: null, createdAt: { gte: period.gte, lt: period.lt } },
        _count: { _all: true },
      });
      for (const g of grouped) periodReplies.set(g.campaignRecipientId, g._count._all);
    }
    if (titles.size) {
      const replies = await prisma.message.findMany({
        where: { campaignRecipient: { campaignId: id }, senderType: "CUSTOMER", deletedAt: null, ...(period ? { createdAt: { gte: period.gte, lt: period.lt } } : {}) },
        orderBy: { createdAt: "asc" },
        select: { campaignRecipientId: true, content: true, createdAt: true },
      });
      for (const m of replies) {
        const t = String(m.content || "").trim();
        if (!titles.has(norm(t))) continue;
        const cur = tapsByRecipient.get(m.campaignRecipientId) || { first: m.createdAt, list: [] };
        cur.list.push(t);
        tapsByRecipient.set(m.campaignRecipientId, cur);
      }
    }

    const rows = recipients.map((r) => {
      const group = groupOf(r);
      const run = runByCustomer.get(r.customer.id);
      const firstReply = canReadChats ? r.replies?.[0] : null;
      const taps = tapsByRecipient.get(r.id);
      const code = r.message?.errorCode ?? (String(r.error || "").match(/Meta error (\d+)/)?.[1] ? Number(String(r.error).match(/Meta error (\d+)/)[1]) : null);
      return {
        customerId: r.customer.id,
        name: r.customer.name || "",
        phone: r.customer.phone,
        chartNumber: r.customer.chartNumber || "",
        repliesInPeriod: period ? periodReplies.get(r.id) || 0 : null,
        clicked: !!taps,
        firstClickAt: taps ? taps.first : null,
        clicks: taps ? taps.list.length : 0,
        buttonsTapped: taps ? taps.list.join(" → ").slice(0, 1000) : "",
        tags: (r.customer.tags || []).join(", "),
        outcome: GROUP_LABEL[group] || group,
        sendStatus: r.status,
        messageStatus: r.message?.status || null,
        delivered: ["DELIVERED", "READ"].includes(r.message?.status) || !!r.repliedAt,
        read: r.message?.status === "READ" || !!r.repliedAt,
        sentAt: r.sentAt,
        repliedAt: r.repliedAt,
        replies: r._count.replies,
        firstReply: firstReply ? replyText(firstReply) : null,
        errorCode: code,
        error: r.message?.status === "FAILED" ? r.message.errorTitle || r.error || null : r.error || null,
        attempts: r.attempts,
        billable: r.message?.billable ?? null,
        pricingCategory: r.message?.pricingCategory || null,
        optedOutNow: r.customer.optedOut || r.customer.optOuts.length > 0,
        flowStatus: run?.status || null,
        flowAnswers: run ? answersOf(run) : "",
      };
    });

    const person = (u) => (u ? u.name || u.username : null);
    res.status(200).json({
      success: true,
      data: {
        campaign: {
          id: campaign.id,
          name: campaign.name,
          status: campaign.status,
          category: campaign.category,
          template: campaign.template?.name || null,
          templateLanguage: campaign.template?.language || null,
          metaCategory: campaign.template?.metaCategory || null,
          line: campaign.whatsappNumber ? [campaign.whatsappNumber.label, campaign.whatsappNumber.displayPhoneNumber].filter(Boolean).join(" · ") : null,
          flow: campaign.flow?.name || null,
          headerMediaUrl: campaign.headerMediaUrl,
          createdBy: person(campaign.createdBy),
          createdAt: campaign.createdAt,
          submittedBy: person(campaign.submittedBy),
          submittedAt: campaign.submittedAt,
          approvedBy: campaign.reviewedAt && campaign.status !== "DRAFT" ? person(campaign.reviewedBy) : null,
          approvedAt: campaign.reviewedAt && campaign.status !== "DRAFT" ? campaign.reviewedAt : null,
          scheduledAt: campaign.scheduledAt,
          startedAt: campaign.startedAt,
          completedAt: campaign.completedAt,
          pause: campaign.pauseReason ? `${campaign.pauseReason}${campaign.pauseDetail ? `: ${campaign.pauseDetail}` : ""}` : null,
          audience: campaign.audienceSnapshot || null,
        },
        includesReplyText: canReadChats,
        period: period ? { from: period.from, to: period.to } : null,
        rows,
      },
    });
  } catch (err) {
    next(err);
  }
};

module.exports = { exportCampaign, tapTitles, norm };
