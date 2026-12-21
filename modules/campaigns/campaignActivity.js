// GET /api/campaigns/:id/activity?from=YYYY-MM-DD&to=YYYY-MM-DD
// What happened on a campaign within a period (Dubai days): who replied, who
// tapped a button, who was handed to the team — in total and day by day.
// Without a period: from the campaign's start until today.

const prisma = require("../../config/prisma");
const AppError = require("../../utils/AppError");
const { periodOf, dubaiDay, dayStart, DAY_MS } = require("./campaignPeriod");
const { tapTitles, norm } = require("./campaignExport");

const MAX_DAYS = 366;

const getCampaignActivity = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);
    const campaign = await prisma.campaign.findFirst({
      where: { id, whatsappNumberId: req.numberId, deletedAt: null },
      select: {
        id: true, startedAt: true, createdAt: true,
        template: { select: { buttons: true, cards: true } },
        flow: { select: { graph: true } },
      },
    });
    if (!campaign) return next(new AppError("Campaign not found", 404));

    const today = dubaiDay(new Date());
    const start = dubaiDay(campaign.startedAt || campaign.createdAt);
    const period = periodOf({ from: req.query.from || start, to: req.query.to || today });
    if (!period) return next(new AppError("Invalid period", 400));
    const days = Math.round((period.lt - period.gte) / DAY_MS);
    if (days > MAX_DAYS) return next(new AppError(`Pick at most ${MAX_DAYS} days`, 400));
    const range = { gte: period.gte, lt: period.lt };

    const [replies, handoffs, firstReplies] = await Promise.all([
      prisma.message.findMany({
        where: { campaignRecipient: { campaignId: id }, senderType: "CUSTOMER", deletedAt: null, createdAt: range },
        select: { campaignRecipientId: true, content: true, createdAt: true },
      }),
      prisma.flowRun.findMany({
        where: { campaignId: id, status: "HANDED_OFF", completedAt: range },
        select: { customerId: true, completedAt: true },
      }),
      // First-ever reply per person, to tell new repliers from returning ones.
      prisma.campaignRecipient.findMany({
        where: { campaignId: id, repliedAt: range },
        select: { repliedAt: true },
      }),
    ]);

    const titles = tapTitles(campaign.template, campaign.flow?.graph);
    const byDay = new Map();
    const dayRow = (d) => {
      if (!byDay.has(d)) byDay.set(d, { date: d, replied: new Set(), messages: 0, clicked: new Set(), taps: 0, handedOff: new Set(), newRepliers: 0 });
      return byDay.get(d);
    };
    const replied = new Set();
    const clicked = new Set();
    let taps = 0;
    for (const m of replies) {
      const row = dayRow(dubaiDay(m.createdAt));
      row.replied.add(m.campaignRecipientId);
      row.messages += 1;
      replied.add(m.campaignRecipientId);
      if (titles.has(norm(m.content))) {
        row.clicked.add(m.campaignRecipientId);
        row.taps += 1;
        clicked.add(m.campaignRecipientId);
        taps += 1;
      }
    }
    const handedOff = new Set();
    for (const h of handoffs) {
      dayRow(dubaiDay(h.completedAt)).handedOff.add(h.customerId);
      handedOff.add(h.customerId);
    }
    for (const r of firstReplies) dayRow(dubaiDay(r.repliedAt)).newRepliers += 1;

    // Every day of the period, newest first, empty days included (up to today).
    const out = [];
    const lastDay = dubaiDay(new Date(Math.min(period.lt.getTime(), dayStart(today).getTime() + DAY_MS) - 1));
    for (let t = dayStart(lastDay).getTime(); t >= period.gte.getTime(); t -= DAY_MS) {
      const d = dubaiDay(t);
      const r = byDay.get(d);
      out.push({
        date: d,
        replied: r ? r.replied.size : 0,
        newRepliers: r ? r.newRepliers : 0,
        messages: r ? r.messages : 0,
        clicked: r ? r.clicked.size : 0,
        taps: r ? r.taps : 0,
        handedOff: r ? r.handedOff.size : 0,
      });
    }

    res.status(200).json({
      success: true,
      data: {
        from: period.from,
        to: period.to,
        campaignStart: start,
        today,
        totals: {
          replied: replied.size,
          newRepliers: firstReplies.length,
          messages: replies.length,
          clicked: clicked.size,
          taps,
          handedOff: handedOff.size,
        },
        days: out,
      },
    });
  } catch (err) {
    next(err);
  }
};

module.exports = { getCampaignActivity };
