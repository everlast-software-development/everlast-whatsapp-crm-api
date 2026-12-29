// "Waiting" can be seen but not opened by agents: a chat there belongs to
// nobody yet, and is given to an agent automatically (utils/autoAssign.js) or by
// a supervisor. Runs for every /conversations/:id route, so nothing about such a
// chat — messages, profile, notes, journey — can be read or changed by an agent
// it isn't theirs. The one exception is the row itself (GET /:id), which comes
// back without its message, for the page to say why it's closed.

const prisma = require("../config/prisma");
const { PLACE_FIELDS } = require("../utils/chatPlaces");
const { leadsTeam, assertMayOpen } = require("../utils/conversationAssignment");

// As router.param("id", …): Express passes the id last.
async function openChat(req, res, next, id) {
  try {
    if (leadsTeam(req.user) || (req.method === "GET" && req.path === `/${id}`)) return next();
    const chat = await prisma.conversation.findFirst({
      where: { id: parseInt(id) || 0, whatsappNumberId: req.numberId },
      select: PLACE_FIELDS,
    });
    if (chat) assertMayOpen(chat, req.user); // none: the route answers 404
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = openChat;
