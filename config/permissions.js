// Single source of truth for authorization.
//
// Nothing outside this file should branch on req.user.role. Route guards call
// requirePermission(...) from middleware/permissions.js, and the frontend gates
// on the array served by GET /api/users/me and POST /api/auth/login.
//
// Adding a guarded route means adding its permission to ALL_PERMISSIONS first —
// requirePermission() throws at boot on an unknown name, so a typo in a route
// file is a crash rather than a permanent 403 nobody notices.

// Naming scheme: resource:action, lowercase, snake_case for multi-word actions.
//
// Splitting principle, so the vocabulary doesn't sprawl: split a resource into
// two permissions only when (a) the roles' grants actually differ, or (b) it's a
// plausible future attachment point for an approval gate. contact:delete and
// contact:bulk_delete are both ADMIN-only today (deleting a contact deletes
// their whole chat history) but stay separate names; campaign:send is separate from campaign:write (an approval
// gate would attach there) — but template:write covers create/update/delete/
// submit/sync as one, because ADMIN and MARKETING get all five and nobody else
// gets any.
const ALL_PERMISSIONS = [
  // Inbox
  "conversation:read",
  "conversation:write",
  "conversation:assign",
  "message:send",
  // Contacts
  "contact:read",
  "contact:write",
  "contact:import",
  "contact:delete",
  "contact:bulk_delete",
  // Contact lists
  "list:read",
  "list:write",
  // Segments. Split read/write for the same reason as lists: an agent picking
  // an audience to look at is a different act from authoring the rule a
  // campaign will be sent to. Preview and member listing are reads, so they sit
  // under segment:read rather than earning names of their own.
  "segment:read",
  "segment:write",
  // Templates
  "template:read",
  "template:write",
  // Patient-care (UTILITY) templates only, from the Patient messages page:
  // create, edit, send to Meta for approval, delete. Never marketing — the
  // server refuses offer wording (utils/marketingWords.js). SUPERVISOR; ADMIN
  // has it through "*".
  "template:write_utility",
  // Sending a MARKETING template (offers, re-engagement) inside a chat. Without
  // it a person can still send GENERAL and Meta UTILITY templates (appointment
  // details, confirmations). ADMIN and SUPERVISOR; agents never send marketing.
  "template:send_marketing",
  // Saved replies: the shared canned answers inserted with "/" in a chat.
  // Everyone with an inbox reads them; ADMIN and SUPERVISOR keep the list.
  "saved_reply:read",
  "saved_reply:write",
  // Campaigns
  "campaign:read",
  "campaign:write",
  "campaign:send",
  "campaign:control",
  // How patients went through a flow: the Responses tab and its run list
  // (GET /api/campaigns/flows/:id/runs), its CSV and the run counts. ADMIN,
  // MARKETING and DIRECTOR.
  "flow:results",
  // Seeing a flow's steps next to its responses without being able to edit
  // them (campaign:write is the builder). DIRECTOR.
  "flow:steps",
  // Media
  "media:upload",
  "media:read",
  "media:write",
  // Users
  "user:read",
  "user:write",
  // Reporting / ops
  "stats:read",
  // How each person on the team is doing (GET /api/stats/agents, the agent
  // presence counts in /overview, who a stalled chat sits with). Separate from
  // stats:read because MARKETING reads stats but must not see staff
  // performance. ADMIN and SUPERVISOR.
  "stats:team",
  // The Marketing dashboard (GET /api/stats/marketing): campaign funnel,
  // flows, audience, line health. ADMIN and MARKETING.
  "stats:marketing",
  // What WhatsApp is costing (GET /api/stats/spending): messages Meta delivered,
  // the free service allowance per line, estimated spend. ADMIN and DIRECTOR.
  "stats:spend",
  "audit:read",
  // WhatsApp numbers. `number:read` lists them (every role needs it to render
  // the switcher). `number:use_any` is permission to act as any active number —
  // granted broadly in v1, and the single hook a future per-user number
  // assignment would tighten. `number:write` is CRUD on the numbers themselves.
  "number:read",
  "number:use_any",
  "number:write",
  // The Number Health page: each line's quality and sending limit at Meta. What
  // campaigns run on, so it is marketing's. ADMIN, MARKETING and DIRECTOR.
  "number:health",
  // Workspace settings (quiet hours, campaign safety limits). ADMIN only, via "*".
  "settings:write",
  // The Supervision page: every agent's chats, who is waiting, outcomes,
  // follow-ups. SUPERVISOR and ADMIN.
  "team:supervise",
  // The Appointments page: the clinic's appointments read from Dok32
  // (read-only) — patient names and phones. SUPERVISOR and ADMIN.
  "appointment:read",
  // Lifting a patient's opt-out (any source). ADMIN only, via "*": recording
  // an opt-out is easy for everyone, taking one back is not.
  "optout:lift",
  // Development tools (the message/cost tracker). ADMIN only, via "*"; the
  // /api/dev routes also don't exist in production at all.
  "dev:tools",
];

// ADMIN is the wildcard "*" rather than an enumerated list on purpose: in this
// product ADMIN is *defined* as "everything", and an explicit list is a
// maintenance trap — every permission added later would be silently denied to
// admins until someone remembered to append it. The cost is that no permission
// can ever be admin-forbidden; none is today.
const ROLE_PERMISSIONS = {
  ADMIN: "*",

  MARKETING: [
    // No conversation:read — marketing never sees patient chats: no inbox, no
    // message search, no inbox socket room (utils/socket.js), and the stalled /
    // lead lists in GET /api/stats/conversations come back empty for them.
    // Campaign results and live campaign progress stay available.
    //
    // No contact:delete / contact:bulk_delete — deleting a contact deletes their
    // whole chat history, so both are ADMIN only.
    "contact:read", "contact:write", "contact:import",
    "list:read", "list:write",
    // The segmentation engine is this role's core tool: defining who a campaign
    // goes to is the job. Granting write here is what stops "audience" being an
    // admin-only bottleneck on every send.
    "segment:read", "segment:write",
    "template:read", "template:write",
    // Sending campaigns is this role's job, so campaign:send: marketing sends
    // and schedules directly, without an admin's approval (and can approve or
    // reject drafts others submit). campaign:control pauses and cancels.
    "campaign:read", "campaign:write", "campaign:send", "campaign:control",
    "flow:results",
    "media:read", "media:write",
    "user:read", // agent names for reporting filters; user:write stays ADMIN
    // No audit:read — the audit log is ADMIN only. No stats:team — marketing
    // sees campaign and audience results, never how individual staff perform.
    "stats:read", "stats:marketing", "number:read", "number:use_any", "number:health",
  ],

  // An agent who also manages the agents: the call center. Everything an agent
  // does, plus the Supervision page (all chats, waiting times, outcomes) and
  // the team's figures. No campaigns, flows or number health — those are
  // marketing's (since 2026-12-29). Settings stay ADMIN-only.
  SUPERVISOR: [
    "conversation:read", "conversation:write", "conversation:assign",
    "message:send",
    "contact:read", "contact:write",
    "list:read",
    "segment:read",
    "template:read", "template:send_marketing", "template:write_utility",
    "saved_reply:read", "saved_reply:write",
    "media:upload", "media:read",
    "number:read", "number:use_any",
    "team:supervise",
    "appointment:read",
    "stats:read", "stats:team",
  ],

  // Leadership (a director): follows how the clinic is doing without working
  // in it. Every dashboard and report, the Supervision page and campaign
  // results — all read-only. Flows show as a read-only tree of steps plus the
  // patients' responses (and their CSV); no campaign:write, so nothing about a
  // flow can be changed. No conversation:write, so never assignable
  // and never on a team list; no conversation:assign, so no hand-overs.
  // user:read gives the names the report filters show.
  DIRECTOR: [
    "stats:read", "stats:team", "stats:marketing", "stats:spend",
    "team:supervise",
    "campaign:read", "flow:results", "flow:steps",
    "user:read",
    "number:read", "number:use_any", "number:health",
  ],

  AGENT: [
    "conversation:read", "conversation:write", "conversation:assign",
    "message:send",
    // Kept per product decision: an agent on the phone needs to add a walk-in
    // or fix a wrong number. Imports and bulk delete are not granted.
    "contact:read", "contact:write",
    // No list:read / segment:read: lists and saved segments are audiences for
    // campaigns, which agents don't run. Filtering the contacts page still
    // works — its filter helpers need only contact:read.
    // Load-bearing: this is what lets an agent pick a template to send inside a
    // conversation. Template *administration* is template:write. No
    // template:send_marketing: agents send GENERAL and UTILITY templates only.
    "template:read",
    // Uses the shared saved replies; only admins and supervisors edit them.
    "saved_reply:read",
    // No campaign permissions. The server supports an agent drafting a campaign
    // and submitting it for approval (the controller limits anyone with
    // campaign:write but not campaign:send to their own DRAFTs), but the
    // frontend has no submit / approve / reject screens yet — granting
    // campaign:write here would let agents build drafts nobody can approve.
    // Add "campaign:read", "campaign:write" once those screens exist.
    "media:upload", "media:read",
    // An agent must be able to see and act as whichever line a customer wrote
    // to; without these, inbound conversations on a number they aren't "on"
    // would be unanswerable.
    "number:read", "number:use_any",
  ],
};

// Must stay in sync with `enum Role` in prisma/schema.prisma.
const ROLES = Object.keys(ROLE_PERMISSIONS);

// A typo in a grant above would otherwise surface as a permanent, silent 403 on
// one route. Fail at boot instead.
for (const [role, perms] of Object.entries(ROLE_PERMISSIONS)) {
  if (perms === "*") continue;
  for (const p of perms) {
    if (!ALL_PERMISSIONS.includes(p)) {
      throw new Error(
        `config/permissions.js: role ${role} grants unknown permission "${p}"`,
      );
    }
  }
}

// Built once at require time. The per-request hot path is a single Set.has().
const PERMISSION_SETS = Object.fromEntries(
  Object.entries(ROLE_PERMISSIONS).map(([role, perms]) => [
    role,
    new Set(perms === "*" ? ALL_PERMISSIONS : perms),
  ]),
);

// Frozen, shared arrays — no per-request allocation, and a controller can't
// mutate another request's permission list.
const EMPTY = Object.freeze([]);
const PERMISSION_LISTS = Object.fromEntries(
  Object.entries(PERMISSION_SETS).map(([role, set]) => [
    role,
    Object.freeze([...set]),
  ]),
);

// Fail closed: an unknown role (a row written out-of-band, or a value added to
// the Prisma enum but not to this file) gets zero permissions rather than
// inheriting someone else's.
const permissionsFor = (role) => PERMISSION_LISTS[role] || EMPTY;

const roleHasPermission = (role, permission) =>
  PERMISSION_SETS[role]?.has(permission) === true;

const isKnownRole = (role) =>
  Object.prototype.hasOwnProperty.call(ROLE_PERMISSIONS, role);

// The wildcard role. For the few rules that are about *who outranks whom*
// rather than what a call does (a supervisor can't hand over an admin's
// chats, admins are left out of a supervisor's team lists).
const isAdminRole = (role) => ROLE_PERMISSIONS[role] === "*";

module.exports = {
  ALL_PERMISSIONS,
  ROLES,
  permissionsFor,
  roleHasPermission,
  isKnownRole,
  isAdminRole,
};
