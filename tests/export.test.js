// tests/export.test.js
//
// GET /api/export/signups (routes/export.routes.js): Ops Hub reads everyone
// with a compliance calendar, with their filings and next due dates, using
// OPS_HUB_EXPORT_KEY. Models are in-memory stand-ins.
//
//   node --test tests/

const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const path = require("node:path");
const express = require("express");

process.env.NODE_ENV = "test";
process.env.RATE_LIMIT_STORE = "memory";
const root = path.join(__dirname, "..");
const stub = (rel, exports) => {
  const file = require.resolve(path.join(root, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
const query = (fn) => {
  const q = { sort: () => q, select: () => q, limit: () => q, lean: () => q, then: (a, b) => Promise.resolve(fn()).then(a, b) };
  return q;
};

const KEY = "k".repeat(30);
const calendars = [
  {
    _id: "c1", source: "public", status: "approved", clientOrgId: null, createdAt: new Date("2026-11-01"), updatedAt: new Date("2026-11-02"),
    profile: { companyName: "Acme Inc", country: "United States", state: "Delaware", entityType: "C-Corp", fyEndMonth: 12 },
    leadContact: { name: "Lee Lead", email: "lee@example.com", phone: "+1 415 555 0100", unlockedAt: new Date("2026-11-01T10:00:00Z") },
    items: [
      { compliance_name: "Form 1120", category: "Mandatory Annual", authority: "IRS", due_date: "15th day of the 4th month after FY end", dueDateActual: new Date("2027-04-15"), selectedByClient: true, clientStatus: "Awaiting Documents" },
      { compliance_name: "Delaware Franchise Tax", category: "Mandatory Annual", authority: "Delaware", due_date: "March 1", schedule: { type: "annual", month: 3, day: 1 } },
      { compliance_name: "Old period", category: "Mandatory Annual", due_date: "x", dueDateActual: new Date("2026-04-15"), isHistory: true },
      { compliance_name: "Event filing", category: "Event-Based", due_date: "As triggered" },
    ],
  },
  {
    _id: "c2", source: "client", status: "pending_review", clientOrgId: "org9", createdAt: new Date("2026-10-01"), updatedAt: new Date("2026-10-01"),
    profile: { companyName: "", country: "United Kingdom" }, leadContact: null, items: [],
  },
  {
    _id: "c3", source: "public", status: "approved", clientOrgId: null, createdAt: new Date(), updatedAt: new Date(),
    profile: { companyName: "No Contact" }, leadContact: { name: "Nobody", email: "", phone: "" }, items: [],
  },
];
let lastQuery = null;
stub("models/Calendar.js", { find: (q) => { lastQuery = q; return query(() => calendars); } });
stub("models/ClientOrg.js", { find: () => query(() => [{ _id: "org9", name: "Beta Ltd", primaryContactName: "Bea", primaryContactEmail: "bea@beta.example", primaryContactPhone: "+44 20 7946 0000" }]) });

const router = require("../routes/export.routes");

function serve() {
  const app = express();
  app.use("/api/export", router);
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve(server));
  });
}
async function get(server, headers = {}) {
  const r = await fetch(`http://127.0.0.1:${server.address().port}/api/export/signups`, { headers });
  return { status: r.status, body: await r.json() };
}

test("the export is off without OPS_HUB_EXPORT_KEY, and needs the key when on", async () => {
  const server = await serve();
  try {
    delete process.env.OPS_HUB_EXPORT_KEY;
    assert.strictEqual((await get(server, { "x-admin-key": "anything" })).status, 404);
    process.env.OPS_HUB_EXPORT_KEY = "short";
    assert.strictEqual((await get(server, { "x-admin-key": "short" })).status, 404, "a too-short key leaves it off");
    process.env.OPS_HUB_EXPORT_KEY = KEY;
    assert.strictEqual((await get(server)).status, 401);
    assert.strictEqual((await get(server, { "x-admin-key": "wrong" })).status, 401);
    assert.strictEqual((await get(server, { "x-admin-key": KEY })).status, 200);
    assert.strictEqual((await get(server, { authorization: `Bearer ${KEY}` })).status, 200);
  } finally {
    server.close();
  }
});

test("each sign-up comes with contact details and upcoming filings with due dates", async () => {
  process.env.OPS_HUB_EXPORT_KEY = KEY;
  const server = await serve();
  try {
    const { body } = await get(server, { "x-admin-key": KEY });
    assert.deepStrictEqual(lastQuery.supersededAt, null);
    assert.strictEqual(body.signups.length, 2, "the calendar without email or phone is left out");
    const lee = body.signups.find((s) => s.id === "c1");
    assert.strictEqual(lee.email, "lee@example.com");
    assert.strictEqual(lee.company, "Acme Inc");
    assert.strictEqual(lee.service, "Compliance calendar: United States · Delaware · C-Corp");
    assert.strictEqual(lee.createdAt, "2026-11-01T10:00:00.000Z");
    assert.strictEqual(lee.filings.length, 3, "past periods are left out");
    const f1 = lee.filings.find((f) => f.name === "Form 1120");
    assert.match(f1.key, /^c1-0-[0-9a-f]{8}$/);
    assert.deepStrictEqual([f1.dueDate, f1.handled, f1.status], ["2027-04-15T00:00:00.000Z", true, "Awaiting Documents"]);
    const fr = lee.filings.find((f) => f.name === "Delaware Franchise Tax");
    assert.ok(fr.dueDate && fr.dueDate.slice(5, 10) <= "03-02", `a date is worked out from the schedule (${fr.dueDate})`);
    assert.strictEqual(fr.handled, false);
    assert.strictEqual(lee.filings.find((f) => f.name === "Event filing").dueDate, null, "event-based filings have no date");
    assert.match(lee.summary, /3 filings .*1 handled by the team/);

    const beta = body.signups.find((s) => s.id === "c2");
    assert.deepStrictEqual([beta.company, beta.name, beta.email, beta.isClient], ["Beta Ltd", "Bea", "bea@beta.example", true], "client companies use their main contact");
  } finally {
    server.close();
  }
});
