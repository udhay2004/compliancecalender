// routes/export.routes.js
//
// GET /api/export/signups — for Ops Hub (the team's CRM and task system).
// Everyone with a compliance calendar: people who generated one on the
// public page and gave their details, and client companies. Each comes
// with their filings and the next due date of each, and whether the team
// is handling it.
//
// Not a page anyone signs in to: Ops Hub's server reads it every few
// minutes with a key, sent as the x-admin-key header (or Authorization:
// Bearer). The key is the OPS_HUB_EXPORT_KEY setting; without it this
// address does not exist (404). Read-only.

const crypto = require("node:crypto");
const express = require("express");
const rateLimit = require("express-rate-limit");
const Calendar = require("../models/Calendar");
const ClientOrg = require("../models/ClientOrg");
const D = require("../lib/deadlines");

const router = express.Router();

const MAX_CALENDARS = 2000;

const limiter = rateLimit({
  store: require("../lib/rateLimitStore").mongoStore("export"),
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: "draft-7",
  legacyHeaders: false,
});

/** Same length and same bytes, without leaking how much matched through timing. */
function sameKey(given, expected) {
  const a = crypto.createHash("sha256").update(String(given)).digest();
  const b = crypto.createHash("sha256").update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function keyFrom(req) {
  const h = req.get("x-admin-key");
  if (h) return h.trim();
  const m = /^Bearer\s+(.+)$/i.exec(req.get("authorization") || "");
  return m ? m[1].trim() : "";
}

function requireExportKey(req, res, next) {
  const expected = (process.env.OPS_HUB_EXPORT_KEY || "").trim();
  if (expected.length < 24) return res.status(404).json({ error: "Not found" });
  const given = keyFrom(req);
  if (!given || !sameKey(given, expected)) return res.status(401).json({ error: "Unauthorized" });
  next();
}

const iso = (d) => (d ? new Date(d).toISOString() : null);

/** One filing as Ops Hub sees it. History (past periods) is left out: Ops Hub needs what is coming. */
function filingRow(calendar, item, idx, now) {
  const profile = calendar.profile || {};
  let due = item.dueDateActual || null;
  if (!due) {
    const next = D.nextOccurrence(D.scheduleFor(item), profile, now, { businessDays: D.usesUsBusinessDays(item, profile) });
    due = next ? next.date : null;
  }
  return {
    // Position plus a short fingerprint of the name: a filing is never mistaken for another one.
    key: `${calendar._id}-${idx}-${crypto.createHash("sha1").update(String(item.compliance_name || "")).digest("hex").slice(0, 8)}`,
    name: item.compliance_name,
    category: item.category || "",
    authority: item.authority || "",
    rule: item.due_date || "",
    dueDate: iso(due),
    handled: Boolean(item.selectedByClient),
    status: item.clientStatus || "Not Started",
    paymentStatus: item.paymentStatus || "Not Invoiced",
  };
}

function signupRow(calendar, org, now) {
  const lead = calendar.leadContact || {};
  const profile = calendar.profile || {};
  const filings = (calendar.items || []).map((item, idx) => (item.isHistory ? null : filingRow(calendar, item, idx, now))).filter(Boolean);
  const handled = filings.filter((f) => f.handled).length;
  const where = [profile.country || "United States", profile.state, profile.entityType].filter(Boolean).join(" · ");
  return {
    id: String(calendar._id),
    name: lead.name || org?.primaryContactName || "",
    email: lead.email || org?.primaryContactEmail || "",
    phone: lead.phone || org?.primaryContactPhone || "",
    company: org?.name || profile.companyName || "",
    country: profile.country || "United States",
    state: profile.state || "",
    entityType: profile.entityType || "",
    service: `Compliance calendar: ${where}`,
    summary: `${filings.length} filing${filings.length === 1 ? "" : "s"} on their compliance calendar${handled ? `, ${handled} handled by the team` : ""}.`,
    isClient: Boolean(calendar.clientOrgId),
    reviewStatus: calendar.status,
    createdAt: iso(lead.unlockedAt || calendar.createdAt),
    updatedAt: iso(calendar.updatedAt),
    filings,
  };
}

router.get("/signups", limiter, requireExportKey, async (req, res) => {
  const now = new Date();
  const calendars = await Calendar.find({
    supersededAt: null,
    status: { $ne: "rejected" },
    $or: [{ source: "public", leadContact: { $ne: null } }, { clientOrgId: { $ne: null } }],
  })
    .sort({ updatedAt: -1 })
    .limit(MAX_CALENDARS)
    .lean();
  const orgIds = [...new Set(calendars.map((c) => c.clientOrgId && String(c.clientOrgId)).filter(Boolean))];
  const orgs = orgIds.length ? await ClientOrg.find({ _id: { $in: orgIds } }).select("name primaryContactName primaryContactEmail primaryContactPhone").lean() : [];
  const byId = new Map(orgs.map((o) => [String(o._id), o]));
  const signups = calendars.map((c) => signupRow(c, c.clientOrgId ? byId.get(String(c.clientOrgId)) : null, now)).filter((s) => s.email || s.phone);
  res.set("Cache-Control", "no-store");
  res.json({ signups, truncated: calendars.length === MAX_CALENDARS, generatedAt: iso(now) });
});

module.exports = router;
module.exports._internals = { signupRow, filingRow, sameKey };
