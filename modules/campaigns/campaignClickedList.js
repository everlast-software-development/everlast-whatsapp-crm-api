// POST /api/campaigns/:id/clicked-list
// Saves the people who tapped one of the campaign's buttons but never went to
// the call center as a contact list, ready for a follow-up campaign.
// { dryRun: true } only counts them; else { name } creates the list.
// Who counts is decided in campaignClicks.js, the same as the export's
// "Clicked, no call center" sheet. Opted-out people are left out of the list.

const prisma = require("../../config/prisma");
const AppError = require("../../utils/AppError");
const logAudit = require("../../utils/audit");
const { freeName, nameEquals, numbered } = require("../../utils/uniqueName");
const { campaignClicks } = require("./campaignClicks");

const listNameTaken = async (name) => Boolean(await prisma.contactList.findFirst({ where: nameEquals(name), select: { id: true } }));

const saveClickedList = async (req, res, next) => {
  try {
    const campaign = await prisma.campaign.findFirst({
      where: { id: parseInt(req.params.id), whatsappNumberId: req.numberId, deletedAt: null },
      select: {
        id: true, name: true, startedAt: true,
        template: { select: { buttons: true, cards: true } },
        flow: { select: { graph: true } },
      },
    });
    if (!campaign) return next(new AppError("Campaign not found", 404));
    if (!campaign.startedAt) return next(new AppError("This campaign hasn't been sent yet", 400));

    const { taps, wentToCallCenter } = await campaignClicks(campaign, req.numberId);
    const clicked = await prisma.campaignRecipient.findMany({
      where: { campaignId: campaign.id, id: { in: [...taps.keys()] } },
      select: { id: true, customerId: true },
    });
    const picked = clicked.filter((r) => !wentToCallCenter({ recipientId: r.id, customerId: r.customerId })).map((r) => r.customerId);
    // Do-not-contact, a STOP on this line, or no longer a contact.
    const { ids } = await require("./campaign.controller").resolveAudience({ recipientIds: picked, whatsappNumberId: req.numberId });
    const summary = {
      clicked: clicked.length,
      callCenter: clicked.length - picked.length,
      optedOut: picked.length - ids.length,
      total: ids.length,
    };

    if (req.body?.dryRun === true) {
      const suggestedName = await freeName(listNameTaken, `${campaign.name} – clicked, no call center`, numbered);
      return res.status(200).json({ success: true, data: { ...summary, suggestedName } });
    }

    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!name) return next(new AppError("Give the list a name", 400));
    if (!ids.length) return next(new AppError("Nobody clicked without going to the call center, so there is nothing to save", 400));
    if (await listNameTaken(name)) return next(new AppError("A list with this name already exists", 409));

    const list = await prisma.$transaction(async (tx) => {
      const created = await tx.contactList.create({
        data: { name, description: `Clicked in "${campaign.name}" and didn't go to the call center`, createdById: req.user.id },
        select: { id: true, name: true },
      });
      await tx.listMember.createMany({ data: ids.map((customerId) => ({ listId: created.id, customerId })), skipDuplicates: true });
      return created;
    });
    logAudit({
      action: "list.created", actor: req.user, targetType: "ContactList", targetId: list.id,
      details: { name: list.name, from: `clicks in campaign ${campaign.id}`, members: ids.length },
    });
    res.status(201).json({ success: true, data: { ...summary, list } });
  } catch (err) {
    next(err);
  }
};

module.exports = { saveClickedList };
