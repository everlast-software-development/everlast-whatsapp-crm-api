// Resend: a new DRAFT campaign built from an earlier campaign's results.
//
// Never a re-run of the old campaign: the original's numbers stay true, and the
// resend goes through everything a new campaign does — review, test send,
// approval, quiet hours, Meta's daily limit, opt-outs, the frequency limit.
// The draft opens in the campaign wizard, where it is checked and sent.
//
// Who can be picked is decided per recipient of the original (one group each):
//   replied · read · delivered · sent (no delivery report)
//   marketing_limit  Meta's per-person marketing limit (131049) — not delivered,
//                    worth trying again after a few days
//   failed_other     Meta refused or was busy — not delivered
//   not_confirmed    the send was interrupted; Meta may have delivered it.
//                    Only with allowNotConfirmed: a second copy is worse than none.
//   skipped_limit    skipped by the frequency limit
//   not_sent         never reached (the campaign was cancelled first)
// Never picked: unreachable (not on WhatsApp, stopped marketing…) and
// opted_out. Opt-outs are checked again when the draft is made and when it sends.
//
// GET  /api/campaigns/:id/resend-options  → how many are in each group
// POST /api/campaigns/:id/resend          → { dryRun: true } previews, else creates

const prisma = require("../../config/prisma");
const AppError = require("../../utils/AppError");
const logAudit = require("../../utils/audit");
const numbers = require("../../utils/whatsappNumbers");
const { assertTemplateReady } = require("../../utils/templateSend");
const { getSetting } = require("../../utils/appSettings");
const { freeName, numbered } = require("../../utils/uniqueName");

const DAY = 24 * 60 * 60 * 1000;
// "Recently messaged" for the warning: another campaign on this line within this many days.
const RECENT_DAYS = 7;
// Meta's per-person marketing limit lifts with time; retrying sooner mostly fails again.
const MARKETING_LIMIT_WAIT_HOURS = 24;

const GROUPS = ["replied", "read", "delivered", "sent", "marketing_limit", "failed_other", "not_confirmed", "skipped_limit", "not_sent"];
const NEVER = ["unreachable", "opted_out"];

// About this person, not the message: sending again fails the same way.
const UNREACHABLE_CODES = new Set([
  131021, // recipient is the sender
  131026, // not on WhatsApp / can't receive
  131050, // stopped marketing messages from this business
  131051, // unsupported message type for this user
  130472, // part of a Meta experiment that hides marketing
]);

const codeOf = (r) => {
  if (r.message?.errorCode) return Number(r.message.errorCode);
  const m = String(r.error || "").match(/Meta error (\d+)/);
  return m ? Number(m[1]) : null;
};

/** One recipient of the original → its group. */
function groupOf(r) {
  if (r.status === "SKIPPED") return /opted out/i.test(r.error || "") ? "opted_out" : "skipped_limit";
  if (r.status === "PENDING") return "not_sent";
  // A row left mid-send can't say whether Meta got it.
  if (r.status === "SENDING") return "not_confirmed";
  // Meta may accept a send and fail it later (the webhook marks the message).
  const failed = r.status === "FAILED" || r.message?.status === "FAILED";
  if (failed) {
    if (/not confirmed/i.test(r.error || "") || /not confirmed/i.test(r.message?.errorTitle || "")) return "not_confirmed";
    const code = codeOf(r);
    if (code === 131049) return "marketing_limit";
    if (code && UNREACHABLE_CODES.has(code)) return "unreachable";
    return "failed_other";
  }
  if (r.repliedAt) return "replied";
  if (r.message?.status === "READ") return "read";
  if (r.message?.status === "DELIVERED") return "delivered";
  return "sent";
}

async function loadOriginal(req) {
  const id = parseInt(req.params.id);
  const campaign = await prisma.campaign.findFirst({
    where: { id, whatsappNumberId: req.numberId, deletedAt: null },
    select: {
      id: true, name: true, status: true, templateId: true, headerMediaUrl: true, flowId: true,
      category: true, whatsappNumberId: true, startedAt: true, completedAt: true,
    },
  });
  if (!campaign) throw new AppError("Campaign not found", 404);
  if (!["COMPLETED", "CANCELLED"].includes(campaign.status)) {
    throw new AppError("Only a finished (completed or cancelled) campaign can be resent", 400);
  }
  return campaign;
}

async function recipientsByGroup(campaignId) {
  const rows = await prisma.campaignRecipient.findMany({
    where: { campaignId },
    select: { customerId: true, status: true, error: true, repliedAt: true, message: { select: { status: true, errorCode: true, errorTitle: true } } },
  });
  const groups = Object.fromEntries([...GROUPS, ...NEVER].map((g) => [g, []]));
  for (const r of rows) groups[groupOf(r)].push(r.customerId);
  return { groups, total: rows.length };
}

const hoursSince = (d) => (d ? Math.floor((Date.now() - new Date(d).getTime()) / (60 * 60 * 1000)) : null);

// ─── GET /api/campaigns/:id/resend-options ───────────────────────────────────
const getResendOptions = async (req, res, next) => {
  try {
    const campaign = await loadOriginal(req);
    const { groups, total } = await recipientsByGroup(campaign.id);
    const { frequencyCapDays } = getSetting("campaignSafety");
    const name = await freeName((n) => require("./campaign.controller").campaignNameTaken(n), `${campaign.name} (resend)`, numbered);
    res.status(200).json({
      success: true,
      data: {
        campaign: { id: campaign.id, name: campaign.name, status: campaign.status, completedAt: campaign.completedAt, templateId: campaign.templateId, flowId: campaign.flowId },
        total,
        counts: Object.fromEntries(Object.entries(groups).map(([g, ids]) => [g, ids.length])),
        hoursSinceSent: hoursSince(campaign.completedAt || campaign.startedAt),
        marketingLimitWaitHours: MARKETING_LIMIT_WAIT_HOURS,
        frequencyCapDays,
        suggestedName: name,
      },
    });
  } catch (err) {
    next(err);
  }
};

function readIds(raw, label, max = 50) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > max) throw new AppError(`${label} must be a list of ids (at most ${max})`, 400);
  const ids = raw.map((n) => parseInt(n));
  if (!ids.every((n) => Number.isInteger(n) && n > 0)) throw new AppError(`${label} must be a list of ids`, 400);
  return [...new Set(ids)];
}

// People in `ids` who got ANOTHER campaign on this line in the last `days`
// days (one that wasn't failed by Meta). The original itself doesn't count.
async function recentlyMessaged(ids, { numberId, exceptCampaignId, days }) {
  if (!ids.length || days <= 0) return new Set();
  const rows = await prisma.campaignRecipient.findMany({
    where: {
      customerId: { in: ids },
      status: "SENT",
      campaignId: { not: exceptCampaignId },
      sentAt: { gte: new Date(Date.now() - days * DAY) },
      campaign: { whatsappNumberId: numberId },
      NOT: { message: { is: { status: "FAILED" } } },
    },
    select: { customerId: true },
    distinct: ["customerId"],
  });
  return new Set(rows.map((r) => r.customerId));
}

// ─── POST /api/campaigns/:id/resend ──────────────────────────────────────────
// Body: { groups: [...], listIds?, skipRecentDays?, allowNotConfirmed?,
//         templateId?, headerMediaUrl?, name?, saveAsList?: { name }, dryRun? }
const resendCampaign = async (req, res, next) => {
  try {
    const ctrl = require("./campaign.controller");
    const original = await loadOriginal(req);
    const body = req.body || {};
    const dryRun = body.dryRun === true;

    const groupsAsked = Array.isArray(body.groups) ? [...new Set(body.groups.map(String))] : [];
    const bad = groupsAsked.filter((g) => !GROUPS.includes(g));
    if (bad.length) {
      const never = bad.filter((g) => NEVER.includes(g));
      throw new AppError(never.length ? "People who opted out or can't receive WhatsApp can't be resent to" : `Unknown group: ${bad.join(", ")}`, 400);
    }
    if (groupsAsked.includes("not_confirmed") && body.allowNotConfirmed !== true) {
      throw new AppError("\"Not confirmed\" people may already have the message. Tick that you accept they could get it twice", 400);
    }
    const listIds = readIds(body.listIds, "listIds");
    if (!groupsAsked.length && !listIds.length) throw new AppError("Pick who to resend to", 400);
    const skipRecentDays = body.skipRecentDays === undefined || body.skipRecentDays === null ? 0 : Number(body.skipRecentDays);
    if (!Number.isInteger(skipRecentDays) || skipRecentDays < 0 || skipRecentDays > 90) throw new AppError("skipRecentDays must be a whole number of days from 0 to 90", 400);

    // ── Who ──
    const { groups } = await recipientsByGroup(original.id);
    const fromCampaign = new Set(groupsAsked.flatMap((g) => groups[g]));
    let fromLists = new Set();
    if (listIds.length) {
      const found = await prisma.contactList.findMany({ where: { id: { in: listIds } }, select: { id: true } });
      if (found.length !== listIds.length) throw new AppError("List not found", 404);
      const members = await prisma.listMember.findMany({ where: { listId: { in: listIds } }, select: { customerId: true } });
      // Someone who can't receive WhatsApp or opted out in the original stays out even if a list names them.
      const never = new Set([...groups.unreachable, ...groups.opted_out]);
      fromLists = new Set(members.map((m) => m.customerId).filter((id) => !fromCampaign.has(id) && !never.has(id)));
    }
    let picked = [...fromCampaign, ...fromLists];

    const recentSet = await recentlyMessaged(picked, { numberId: original.whatsappNumberId, exceptCampaignId: original.id, days: Math.max(RECENT_DAYS, skipRecentDays) });
    let skippedRecent = 0;
    if (skipRecentDays > 0) {
      const within = await recentlyMessaged(picked, { numberId: original.whatsappNumberId, exceptCampaignId: original.id, days: skipRecentDays });
      skippedRecent = picked.filter((id) => within.has(id)).length;
      picked = picked.filter((id) => !within.has(id));
    }

    // Opt-outs (do-not-contact, or STOP on this line) out, lists recorded — as for any new campaign.
    const audience = await ctrl.resolveAudience({ recipientIds: picked, audienceLists: listIds, whatsappNumberId: original.whatsappNumberId });
    const ids = audience.ids;
    const finalSet = new Set(ids);

    // ── The flags ──
    const { frequencyCapDays } = getSetting("campaignSafety");
    const capSet = frequencyCapDays > 0
      ? await recentlyMessaged(ids, { numberId: original.whatsappNumberId, exceptCampaignId: -1, days: frequencyCapDays })
      : new Set();
    const hours = hoursSince(original.completedAt || original.startedAt);
    const gotOriginal = ["replied", "read", "delivered", "sent"].filter((g) => groupsAsked.includes(g)).reduce((n, g) => n + groups[g].filter((id) => finalSet.has(id)).length, 0);
    const flags = [];
    if (gotOriginal > 0 && hours !== null && hours < RECENT_DAYS * 24) {
      flags.push({ kind: "same_people_soon", count: gotOriginal, message: `${gotOriginal} of them already got this campaign ${hours < 24 ? `${hours} hours` : `${Math.floor(hours / 24)} days`} ago. Messaging the same people again so soon is what leads to blocks and reports.` });
    }
    const recentCount = ids.filter((id) => recentSet.has(id)).length;
    if (recentCount > 0) {
      flags.push({ kind: "recently_messaged", count: recentCount, message: `${recentCount} got another campaign from this line in the last ${Math.max(RECENT_DAYS, skipRecentDays)} days.` });
    }
    if (capSet.size > 0) {
      flags.push({ kind: "frequency_cap", count: capSet.size, message: `${capSet.size} will be skipped when it sends: the limit in Campaign safety is one campaign every ${frequencyCapDays} day(s), and this one counts too.` });
    }
    const limitCount = groupsAsked.includes("marketing_limit") ? groups.marketing_limit.filter((id) => finalSet.has(id)).length : 0;
    if (limitCount > 0 && hours !== null && hours < MARKETING_LIMIT_WAIT_HOURS) {
      flags.push({ kind: "marketing_limit_too_soon", count: limitCount, message: `${limitCount} hit Meta's marketing limit only ${hours} hours ago. Meta lifts it with time: sending again within a day mostly fails again — schedule it for later.` });
    }
    if (groupsAsked.includes("not_confirmed")) {
      const n = groups.not_confirmed.filter((id) => finalSet.has(id)).length;
      if (n) flags.push({ kind: "not_confirmed", count: n, message: `${n} may already have this message (the send was interrupted): they could get it twice.` });
    }

    const summary = {
      total: ids.length,
      fromCampaign: [...fromCampaign].filter((id) => finalSet.has(id)).length,
      fromLists: [...fromLists].filter((id) => finalSet.has(id)).length,
      leftOut: {
        optedOut: audience.snapshot.excludedOptedOut || 0,
        recentlyMessaged: skippedRecent,
      },
      flags,
    };
    if (dryRun) return res.status(200).json({ success: true, data: summary });

    if (ids.length === 0) throw new AppError("Nobody is left to resend to", 400);

    // ── The template (the same, or another one) ──
    const templateId = body.templateId ? parseInt(body.templateId) : original.templateId;
    const sameTemplate = templateId === original.templateId;
    const template = Number.isInteger(templateId) ? await prisma.template.findUnique({ where: { id: templateId } }) : null;
    if (!template || !template.isActive) throw new AppError("Template not found", 404);
    if (template.websiteEvent) throw new AppError("Website templates are sent by the store, not in campaigns", 400);
    if (template.approvalStatus !== "APPROVED") throw new AppError("The template must be approved by Meta first", 400);
    assertTemplateReady(template);
    numbers.assertTemplateUsable(template, req.number);
    let headerMediaUrl = ctrl.campaignHeaderMedia(body.headerMediaUrl, template);
    if (headerMediaUrl === undefined) headerMediaUrl = sameTemplate ? original.headerMediaUrl : null;

    // ── Name ──
    let name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) name = await freeName((n) => ctrl.campaignNameTaken(n), `${original.name} (resend)`, numbered);
    else if (await ctrl.campaignNameTaken(name)) throw new AppError("A campaign with this name already exists", 409, "CAMPAIGN_NAME_TAKEN");

    // ── Optional: keep this audience as a list ──
    let savedList = null;
    const listName = typeof body.saveAsList?.name === "string" ? body.saveAsList.name.trim() : "";
    if (body.saveAsList) {
      if (!listName) throw new AppError("Give the new list a name", 400);
      const clash = await prisma.contactList.findFirst({ where: { name: { equals: listName, mode: "insensitive" } }, select: { id: true } });
      if (clash) throw new AppError("A list with this name already exists", 409);
    }

    const resendInfo = {
      fromCampaignId: original.id,
      fromCampaignName: original.name,
      groups: groupsAsked,
      listIds,
      skipRecentDays,
      at: new Date().toISOString(),
    };

    const campaign = await prisma.$transaction(async (tx) => {
      if (body.saveAsList) {
        savedList = await tx.contactList.create({
          data: { name: listName, description: `Resend of "${original.name}"`, createdById: req.user.id },
        });
        await tx.listMember.createMany({ data: ids.map((customerId) => ({ listId: savedList.id, customerId })), skipDuplicates: true });
      }
      const snapshot = { ...audience.snapshot, resend: resendInfo };
      if (savedList) snapshot.savedListId = savedList.id;
      return tx.campaign.create({
        data: {
          name,
          templateId: template.id,
          headerMediaUrl,
          // The flow answers this template's buttons; another template's buttons are different.
          flowId: sameTemplate ? original.flowId : null,
          category: original.category,
          whatsappNumberId: original.whatsappNumberId,
          status: "DRAFT",
          totalRecipients: ids.length,
          audienceSnapshot: snapshot,
          createdById: req.user.id,
          recipients: { create: ids.map((customerId) => ({ customerId })) },
        },
        select: { id: true, name: true },
      });
    });

    logAudit({
      action: "CAMPAIGN_RESEND_CREATED",
      actor: req.user,
      targetType: "Campaign",
      targetId: campaign.id,
      details: { name: campaign.name, fromCampaignId: original.id, fromCampaignName: original.name, groups: groupsAsked, listIds, recipientCount: ids.length, templateChanged: !sameTemplate, savedListId: savedList?.id ?? null, flags: flags.map((f) => f.kind) },
    });
    if (savedList) {
      logAudit({ action: "list.created", actor: req.user, targetType: "ContactList", targetId: savedList.id, details: { name: savedList.name, from: `resend of campaign ${original.id}`, members: ids.length } });
    }

    res.status(201).json({ success: true, data: { ...summary, campaign, savedList: savedList && { id: savedList.id, name: savedList.name } } });
  } catch (err) {
    next(err);
  }
};

/** The resends made from campaign `id` (for its detail page). */
async function resendsOf(id) {
  return prisma.campaign.findMany({
    where: { deletedAt: null, audienceSnapshot: { path: ["resend", "fromCampaignId"], equals: id } },
    select: { id: true, name: true, status: true, totalRecipients: true, sentCount: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
}

module.exports = { getResendOptions, resendCampaign, resendsOf, groupOf };
