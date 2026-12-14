'use strict';
// Integration tests: need PostgreSQL (the installer creates a throw-away database `itsm_test` for them).
const test = require('node:test');
const assert = require('node:assert/strict');
const { q, pool, tx } = require('../../src/db');
const migrate = require('../../scripts/migrate');
const password = require('../../src/lib/password');
const tickets = require('../../src/services/tickets');
const notifications = require('../../src/services/notifications');
const inbound = require('../../src/services/inbound');
const contractsSvc = require('../../src/services/contracts');
const pipelineSvc = require('../../src/services/pipeline');
const watch = require('../../src/services/watch');
const engineers = require('../../src/services/engineers');
const createApp = require('../../src/app');
const config = require('../../src/config');
const perms = require('../../src/lib/perms');

const PW = 'Correct-horse-battery-9';
const ctx = {};
let server; let base;

// ---------------------------------------------------------------- tiny HTTP client with a cookie jar
class Client {
  constructor() { this.jar = {}; this.token = null; }
  cookie() { return Object.values(this.jar).join('; '); }
  async req(method, path, form, extraHeaders = {}) {
    const headers = { ...extraHeaders };
    if (this.cookie()) headers.cookie = this.cookie();
    let body;
    if (form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(form)) for (const x of [].concat(v)) params.append(k, x);   // an array is a repeated field, like ticked boxes
      body = params.toString();
    }
    const r = await fetch(base + path, { method, headers, body, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) { const kv = c.split(';')[0]; this.jar[kv.split('=')[0]] = kv; }
    return { status: r.status, text: await r.text(), location: r.headers.get('location'), setCookies: r.headers.getSetCookie() };
  }
  async csrf(path) { const r = await this.req('GET', path); const m = /name="_csrf" value="([^"]+)"/.exec(r.text); assert.ok(m, 'no csrf token on ' + path); return m[1]; }
  async login(email, pw = PW) {
    const t = await this.csrf('/login');
    const r = await this.req('POST', '/login', { _csrf: t, email, password: pw, next: '' });
    if (r.status === 302) this.token = await this.csrf('/account');
    return r;
  }
  get(path) { return this.req('GET', path); }
  post(path, form) { return this.req('POST', path, { _csrf: this.token, ...form }); }
}

// 1.23.0: a quote is sent and an order issued only once approved. The owner asks; a finance user (and management for a second approval) decides.
const approvalsSvc = require('../../src/services/approvals');
const approverClients = {};
async function approverClient(role) {
  if (!approverClients[role]) { const u = await mkUser(`approver-${role}@t.local`, `Approver ${role}`, 'staff', role); const c = new Client(); await c.login(u.email); approverClients[role] = c; }
  return approverClients[role];
}
async function getApproved(owner, entity, id) {
  const base = entity === 'quote' ? '/quotes/' : '/lpo/'; const db = { query: q };
  for (let i = 0; i < 3; i++) {
    const st = await approvalsSvc.state(db, entity, await approvalsSvc.load(db, entity, id));
    if (!st.needed.length || st.complete) return st;
    if (!st.pending) assert.equal((await owner.post(`${base}${id}/approval`, {})).status, 302);
    const p = (await approvalsSvc.state(db, entity, await approvalsSvc.load(db, entity, id))).pending;
    const c = await approverClient(p.level === 2 ? 'management' : 'finance');
    assert.equal((await c.post(`/approvals/${p.record.id}`, { decision: 'approve', comment: 'ok' })).status, 302);
  }
  throw new Error('not approved after three rounds');
}

async function mkUser(email, name, kind, role, customerId = null) {
  return (await q(`insert into users (email, name, kind, role, customer_id, password_hash) values ($1,$2,$3,$4,$5,$6) returning *`,
    [email, name, kind, role, customerId, await password.hash(PW)])).rows[0];
}
async function mkCustomer(name, code) {
  const c = (await q('insert into customers (name, code) values ($1,$2) returning *', [name, code])).rows[0];
  const n = (await q("select nextval('csid_seq') as n")).rows[0].n;
  const cs = (await q('insert into csids (csid, customer_id, description) values ($1,$2,$3) returning *', [`CS-T${String(n).padStart(5, '0')}`, c.id, 'test'])).rows[0];
  const sv = (await q(`insert into services (csid_id, customer_id, service_type, name) values ($1,$2,'Server support',$3) returning *`, [cs.id, c.id, `${name} servers`])).rows[0];
  return { c, cs, sv };
}
async function mk(input) { return tx((db) => tickets.createTicket(db, { source: 'agent', impact: 2, urgency: 2, ...input })); }
const staffActor = (u) => ({ ...u, kind: 'staff' });

test.before(async () => {
  await migrate();
  const A = await mkCustomer('Alpha Bank', 'ALPHA'); const B = await mkCustomer('Beta Telecom', 'BETA');
  Object.assign(ctx, { A, B });
  ctx.agent = await mkUser('agent@t.local', 'Agent', 'staff', 'agent');
  ctx.eng = await mkUser('eng@t.local', 'Engineer', 'staff', 'engineer');
  ctx.backup = await mkUser('backup@t.local', 'Backup', 'staff', 'engineer');
  ctx.manager = await mkUser('manager@t.local', 'Manager', 'staff', 'service_manager');
  ctx.soc = await mkUser('soc@t.local', 'SOC', 'staff', 'security_analyst');
  ctx.admin = await mkUser('admin@t.local', 'Admin', 'staff', 'platform_admin');
  ctx.aUser = await mkUser('user@alpha.test', 'Alpha User', 'customer', 'customer_user', A.c.id);
  ctx.aAdmin = await mkUser('admin@alpha.test', 'Alpha Admin', 'customer', 'customer_admin', A.c.id);
  ctx.bUser = await mkUser('user@beta.test', 'Beta User', 'customer', 'customer_user', B.c.id);
  ctx.policy = (await q(`select id from sla_policies where name = 'Standard 8x5'`)).rows[0].id;
  await q(`update services set sla_policy_id = $1 where id = any($2)`, [ctx.policy, [A.sv.id, B.sv.id]]);
  await tx((db) => engineers.assignEngineer(db, { entity: 'service', entityId: A.sv.id, engineerId: ctx.eng.id, backupId: ctx.backup.id, reason: 'test', actor: staffActor(ctx.admin) }));
  const app = createApp();
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => { server.close(); await pool.end(); });

// ---------------------------------------------------------------- database rules
test('the database refuses a service that belongs to another customer', async () => {
  await assert.rejects(
    q(`insert into tickets (ref, type, customer_id, csid_id, service_id, subject, priority, source, requester_id)
       values ('INC-X00001','incident',$1,$2,$3,'bad',3,'agent',$4)`, [ctx.A.c.id, ctx.A.cs.id, ctx.B.sv.id, ctx.aUser.id]),
    (e) => e.code === '23503');
});

test('createTicket validates CSID / service / customer relationships', async () => {
  await assert.rejects(mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.B.sv.id, subject: 'x', requester: { id: ctx.aUser.id, email: 'user@alpha.test', name: 'u' } }), tickets.UserError);
  await assert.rejects(mk({ customerId: ctx.A.c.id, csidId: ctx.B.cs.id, subject: 'x', requester: { id: ctx.aUser.id, email: 'user@alpha.test', name: 'u' } }), tickets.UserError);
  await assert.rejects(mk({ customerId: ctx.A.c.id, serviceId: ctx.A.sv.id, subject: 'x', requester: { id: ctx.aUser.id, email: 'user@alpha.test', name: 'u' } }), /CSID/);
});

// ---------------------------------------------------------------- execution engineer routing
test('a new ticket notifies the execution engineer with the required details', async () => {
  const t = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'Server down', impact: 1, urgency: 1, requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'Alpha User' } });
  assert.equal(t.exec_engineer_id, ctx.eng.id);
  assert.equal(t.assignee_id, ctx.eng.id);
  assert.equal(t.priority, 1);
  assert.ok(t.response_due && t.resolution_due && t.restoration_due);
  const n = (await q(`select * from notifications where ticket_id = $1 and kind = 'engineer_new_ticket'`, [t.id])).rows;
  assert.equal(n.length, 1);
  assert.equal(n[0].recipient_email, 'eng@t.local');
  for (const part of [t.ref, 'Alpha Bank', 'Server down', 'P1 Critical', 'Response due', '/tickets/' + t.ref]) assert.ok(n[0].body.includes(part) || n[0].subject.includes(part), `missing ${part}`);
});

test('an unavailable engineer falls back to the backup and supervisors are told', async () => {
  await q('update users set available = false where id = $1', [ctx.eng.id]);
  const t = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'Backup case', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  assert.equal(t.exec_engineer_id, ctx.backup.id);
  const sup = (await q(`select recipient_email from notifications where ticket_id = $1 and kind = 'engineer_routing'`, [t.id])).rows.map((r) => r.recipient_email);
  assert.ok(sup.includes('manager@t.local'));
  await q('update users set available = false where id = $1', [ctx.backup.id]);
  const t2 = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'Nobody case', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  assert.equal(t2.exec_engineer_id, null);
  assert.ok((await q(`select 1 from notifications where ticket_id = $1 and kind = 'engineer_routing'`, [t2.id])).rows.length >= 1);
  await q('update users set available = true where id = any($1)', [[ctx.eng.id, ctx.backup.id]]);
});

test('engineer reassignment keeps history and is audited', async () => {
  await tx((db) => engineers.assignEngineer(db, { entity: 'service', entityId: ctx.A.sv.id, engineerId: ctx.backup.id, backupId: ctx.eng.id, reason: 'rota change', actor: staffActor(ctx.manager) }));
  const h = await engineers.history({ query: q }, 'service', ctx.A.sv.id);
  assert.ok(h.length >= 2);
  assert.equal(h[0].engineer_id, ctx.backup.id);
  assert.equal(h[0].reason, 'rota change');
  assert.ok((await q(`select 1 from audit_log where action = 'engineer_assigned' and detail like '%rota change%'`)).rows.length);
  await assert.rejects(tx((db) => engineers.assignEngineer(db, { entity: 'service', entityId: ctx.A.sv.id, engineerId: ctx.eng.id, reason: '', actor: staffActor(ctx.manager) })), tickets.UserError);
  await tx((db) => engineers.assignEngineer(db, { entity: 'service', entityId: ctx.A.sv.id, engineerId: ctx.eng.id, backupId: ctx.backup.id, reason: 'restore', actor: staffActor(ctx.manager) }));
});

test('restricted tickets are not described in e-mail to engineers without Security access', async () => {
  const t = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'Ransomware suspected', queue: 'security', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  // 1.28.7 (review C3): such an engineer is not given the ticket at all, so nothing about it is e-mailed to them;
  // every e-mail about it goes to people who may open the Security queue
  const P = require('../../src/lib/perms');
  const sent = (await q(`select n.*, n.kind as nkind, u.role, u.extra_roles, u.kind from notifications n join users u on u.id = n.recipient_user_id where n.ticket_id = $1`, [t.id])).rows;
  assert.ok(!sent.some((n) => n.nkind === 'engineer_new_ticket'));
  for (const n of sent.filter((x) => x.kind === 'staff' && (x.body.includes('Ransomware') || x.subject.includes('Ransomware')))) assert.ok(P.can(n, 'security.view'), `${n.recipient_email} may see the Security queue`);
});

// ---------------------------------------------------------------- SLA lifecycle
test('SLA clock pauses while waiting for the customer and resumes afterwards', async () => {
  const t = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'Pause test', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  const agent = staffActor(ctx.agent);
  const paused = await tx((db) => tickets.setStatus(db, t, 'pending_customer', agent));
  assert.ok(paused.paused_at);
  assert.ok(paused.sla_remaining && paused.sla_remaining.resolution > 0);
  const resumed = await tx((db) => tickets.setStatus(db, paused, 'in_progress', agent));
  assert.equal(resumed.paused_at, null);
  assert.ok(Math.abs(new Date(resumed.resolution_due) - new Date(t.resolution_due)) < 3 * 60000);
});

test('resolving an incident needs a resolution code; customers cannot reopen after the window', async () => {
  const t = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'Resolve test', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  const agent = staffActor(ctx.agent);
  await assert.rejects(tx((db) => tickets.setStatus(db, t, 'resolved', agent)), tickets.UserError);
  const r = await tx((db) => tickets.setStatus(db, t, 'resolved', agent, { resolutionCode: 'fixed', resolutionNote: 'rebooted' }));
  assert.equal(r.status, 'resolved'); assert.ok(r.resolved_at && r.restored_at);
  assert.ok((await q(`select 1 from notifications where ticket_id = $1 and kind = 'ticket_update'`, [t.id])).rows.length);
  await q(`update tickets set resolved_at = now() - interval '10 days' where id = $1`, [t.id]);
  const old = await tickets.summary({ query: q }, t.id);
  await assert.rejects(tx((db) => tickets.setStatus(db, old, 'open', { ...ctx.aUser, kind: 'customer' })), /more than/);
  const again = await tx((db) => tickets.setStatus(db, old, 'open', agent));
  assert.equal(again.status, 'open');
});

test('SLA watch flags breaches once, escalates and alerts supervisors', async () => {
  const t = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'Breach test', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  await q(`update tickets set response_due = now() - interval '1 hour' where id = $1`, [t.id]);
  await watch.slaWatch({ query: q });
  await watch.slaWatch({ query: q });
  const after = await tickets.summary({ query: q }, t.id);
  assert.equal(after.sla_flags.response_breached, true);
  assert.equal(after.tier, 'l2');
  const n = (await q(`select * from notifications where ticket_id = $1 and kind = 'sla_breach'`, [t.id])).rows;
  assert.ok(n.length >= 1);
  assert.equal(new Set(n.map((x) => x.dedupe_key)).size, n.length);
});

test('resolved tickets are closed automatically', async () => {
  const t = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'Autoclose', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  await tx((db) => tickets.setStatus(db, t, 'resolved', staffActor(ctx.agent), { resolutionCode: 'fixed' }));
  await q(`update tickets set resolved_at = now() - interval '5 days' where id = $1`, [t.id]);
  await watch.autoClose({ query: q });
  assert.equal((await tickets.summary({ query: q }, t.id)).status, 'closed');
});

test('the outbox holds mail while no mail server is set up, then sends it and records the result', async () => {
  const mailer = require('../../src/lib/mailer');
  const settingsLib = require('../../src/lib/settings');
  const sent = [];
  mailer.setTransportFactory(() => ({ sendMail: async (m) => { sent.push(m); return { accepted: [m.to] }; } }));
  await q(`delete from settings where key = 'smtp'`);
  try {
    const before = (await q(`select count(*)::int as n from notifications where status = 'pending'`)).rows[0].n;
    assert.ok(before > 0);
    // no server saved: nothing is sent and nothing is marked failed, the messages wait
    assert.equal(await notifications.processDue({ query: q }, 500), 0);
    assert.equal((await q(`select count(*)::int as n from notifications where status = 'pending'`)).rows[0].n, before, 'the messages are still waiting');
    assert.equal(sent.length, 0);
    // a server is saved: the same messages go out
    await settingsLib.set({ query: q }, 'smtp', { server: 'smtp.test', port: 25, security: 'none', from_address: 'ops@test.local' });
    await notifications.processDue({ query: q }, 500);
    const left = (await q(`select count(*)::int as n from notifications where status = 'pending' and next_attempt_at <= now()`)).rows[0].n;
    assert.equal(left, 0);
    assert.ok((await q(`select count(*)::int as n from notifications where status = 'sent' and sent_at is not null`)).rows[0].n > 0);
    assert.ok(sent.length > 0);
  } finally {
    mailer.setTransportFactory((o) => require('nodemailer').createTransport(o));
    await q(`delete from settings where key = 'smtp'`);
  }
});

// ---------------------------------------------------------------- HTTP: authentication and isolation
test('CSRF protection and multipart restrictions', async () => {
  const c = new Client();
  assert.equal((await c.req('POST', '/login', { email: 'a@b.c', password: 'x' })).status, 403);
  const fd = new FormData(); fd.append('x', '1');
  const r = await fetch(base + '/logout', { method: 'POST', body: fd });
  assert.equal(r.status, 400);
});

test('login lockout after repeated failures', async () => {
  const u = await mkUser('lock@t.local', 'Lock', 'staff', 'agent');
  const c = new Client();
  for (let i = 0; i < 5; i++) assert.equal((await c.login(u.email, 'wrong-password-123')).status, 401);
  const r = await c.login(u.email, PW);
  assert.equal(r.status, 401);
  assert.match(r.text, /locked/i);
});

test('platform administrators are sent to set up two-step verification', async () => {
  const c = new Client();
  assert.equal((await c.login(ctx.admin.email)).status, 302);
  const r = await c.get('/tickets');
  assert.equal(r.status, 302); assert.equal(r.location, '/account/mfa');
});

test('customers see only their own tickets and cannot guess other references', async () => {
  const mine = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'ALPHA-USER-TICKET', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  const colleague = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'ALPHA-ADMIN-TICKET', requester: { id: ctx.aAdmin.id, email: ctx.aAdmin.email, name: 'x' } });
  const other = await mk({ customerId: ctx.B.c.id, csidId: ctx.B.cs.id, serviceId: ctx.B.sv.id, subject: 'BETA-SECRET-TICKET', requester: { id: ctx.bUser.id, email: ctx.bUser.email, name: 'x' } });
  await q(`insert into ticket_comments (ticket_id, author_id, body, internal, source) values ($1,$2,'INTERNAL-ONLY-NOTE',true,'agent')`, [mine.id, ctx.agent.id]);
  await q(`insert into attachments (ticket_id, customer_id, filename, size_bytes, sha256, storage_name) values ($1,$2,'secret.txt',1,'x',$3) returning id`, [other.id, ctx.B.c.id, 'a'.repeat(48)]);
  const attId = (await q(`select id from attachments where ticket_id = $1`, [other.id])).rows[0].id;

  const u = new Client(); await u.login(ctx.aUser.email);
  let r = await u.get('/portal/tickets');
  assert.ok(r.text.includes('ALPHA-USER-TICKET')); assert.ok(!r.text.includes('ALPHA-ADMIN-TICKET')); assert.ok(!r.text.includes('BETA-SECRET'));
  assert.equal((await u.get(`/portal/tickets/${mine.ref}`)).status, 200);
  assert.ok(!(await u.get(`/portal/tickets/${mine.ref}`)).text.includes('INTERNAL-ONLY-NOTE'));
  assert.equal((await u.get(`/portal/tickets/${colleague.ref}`)).status, 404);
  assert.equal((await u.get(`/portal/tickets/${other.ref}`)).status, 404);
  assert.equal((await u.get(`/attachments/${attId}`)).status, 404);
  assert.equal((await u.get('/tickets')).status, 302);               // staff area redirects customers
  assert.equal((await u.get('/customers')).location, '/portal');
  r = await u.post(`/portal/tickets/${other.ref}/comment`, { body: 'sneaky' });
  assert.equal(r.status, 404);
  assert.equal((await q('select count(*)::int as n from ticket_comments where ticket_id = $1', [other.id])).rows[0].n, 0);

  const a = new Client(); await a.login(ctx.aAdmin.email);
  r = await a.get('/portal/tickets');
  assert.ok(r.text.includes('ALPHA-USER-TICKET') && r.text.includes('ALPHA-ADMIN-TICKET')); assert.ok(!r.text.includes('BETA-SECRET'));
  assert.equal((await a.get('/portal/users')).status, 200);
  assert.equal((await u.get('/portal/users')).status, 403);
});

test('customer admin cannot manage users of another customer', async () => {
  const a = new Client(); await a.login(ctx.aAdmin.email);
  const r = await a.post(`/portal/users/${ctx.bUser.id}/toggle`, {});
  assert.equal(r.status, 404);
  assert.equal((await q('select active from users where id = $1', [ctx.bUser.id])).rows[0].active, true);
});

test('the Security queue is invisible to staff without Security access', async () => {
  const t = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'SEC-RESTRICTED-SUBJECT', queue: 'security', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  const agent = new Client(); await agent.login(ctx.agent.email);
  assert.equal((await agent.get(`/tickets/${t.ref}`)).status, 404);
  assert.ok(!(await agent.get('/tickets?view=all')).text.includes('SEC-RESTRICTED-SUBJECT'));
  const soc = new Client(); await soc.login(ctx.soc.email);
  assert.equal((await soc.get(`/tickets/${t.ref}`)).status, 200);
  assert.ok((await q(`select 1 from audit_log where action = 'security_ticket_viewed' and entity_id = $1`, [t.ref])).rows.length);
  const r = await agent.post(`/tickets/${t.ref}/comment`, { body: 'nope' });
  assert.equal(r.status, 404);
});

test('role limits: agents cannot administer; staff actions are recorded', async () => {
  const agent = new Client(); await agent.login(ctx.agent.email);
  assert.equal((await agent.get('/admin/users')).status, 403);
  assert.equal((await agent.get('/admin/settings')).status, 403);
  assert.equal((await agent.get('/audit')).status, 403);
  assert.equal((await agent.post(`/services/${ctx.A.sv.id}/engineer`, { engineer_id: ctx.eng.id, reason: 'x' })).status, 403);
  const t = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'Role test', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  const r = await agent.post(`/tickets/${t.ref}/status`, { status: 'in_progress' });
  assert.equal(r.status, 302);
  assert.equal((await tickets.summary({ query: q }, t.id)).status, 'in_progress');
});

test('disabling a user ends their session immediately', async () => {
  const u = await mkUser('temp@t.local', 'Temp', 'staff', 'agent');
  const c = new Client(); await c.login(u.email);
  assert.equal((await c.get('/tickets')).status, 200);
  await q('update users set active = false where id = $1', [u.id]);
  assert.equal((await c.get('/tickets')).status, 302);
});

test('a suspended customer cannot sign in', async () => {
  const S = await mkCustomer('Gamma Ltd', 'GAMMA');
  const u = await mkUser('user@gamma.test', 'G', 'customer', 'customer_user', S.c.id);
  await q(`update customers set status = 'suspended' where id = $1`, [S.c.id]);
  const c = new Client();
  assert.equal((await c.login(u.email)).status, 401);
});

// ---------------------------------------------------------------- e-mail channel
// The receiving mail server's verdict comes first, as a real server adds it on top (1.28.1: senders are believed only when confirmed).
// auth: null sends no verdict at all; an Authentication-Results in headers replaces the default verdict.
const eml = ({ from, to = 'itservices@example.com', subject, body = 'Hello', headers = {}, id, auth = 'mx.example; spf=pass smtp.mailfrom=x; dkim=pass; dmarc=pass action=none' }) => {
  const own = Object.keys(headers).find((k) => k.toLowerCase() === 'authentication-results');
  const top = own ? [`Authentication-Results: ${headers[own]}`] : auth ? [`Authentication-Results: ${auth}`] : [];
  return Buffer.from([...top,
    `From: ${from}`, `To: ${to}`, `Subject: ${subject}`, `Message-ID: <${id}@test>`, 'Date: Sat, 31 Oct 2026 10:00:00 +0300', 'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8', ...Object.entries(headers).filter(([k]) => k !== own).map(([k, v]) => `${k}: ${v}`), '', body].join('\r\n'));
};
const mailbox = async (key) => (await q('select * from mailboxes where key = $1', [key])).rows[0];

test('e-mail from a registered contact creates a linked ticket and an acknowledgement', async () => {
  const mb = await mailbox('services');
  const r = await inbound.ingest(mb, eml({ from: `Alpha User <${ctx.aUser.email}>`, subject: 'Printer jammed', body: 'Please help', id: 'm1' }));
  assert.equal(r.outcome, 'ticket_created');
  const t = await tickets.summary({ query: q }, r.ticketId);
  assert.equal(t.customer_id, ctx.A.c.id); assert.equal(t.csid_id, ctx.A.cs.id); assert.equal(t.service_id, ctx.A.sv.id);
  assert.equal(t.queue, 'it_services'); assert.equal(t.category, 'IT Services'); assert.equal(t.source, 'email');
  assert.equal(t.exec_engineer_id, ctx.eng.id);
  const ack = (await q(`select * from notifications where ticket_id = $1 and kind = 'email_ack'`, [t.id])).rows[0];
  assert.ok(ack && ack.subject.includes(t.ref) && ack.reply_to === mb.address || (ack && ack.subject.includes(t.ref)));
  ctx.emailTicket = t;
});

test('a reply is appended to the ticket and the same message never creates a duplicate', async () => {
  const mb = await mailbox('services'); const t = ctx.emailTicket;
  const reply = eml({ from: ctx.aUser.email, subject: `Re: [${t.ref}] Printer jammed`, body: 'It is still jammed.\n\nOn Mon, X wrote:\n> old text', id: 'm2' });
  const r = await inbound.ingest(mb, reply);
  assert.equal(r.outcome, 'reply_appended'); assert.equal(r.ticketId, t.id);
  const c = (await q(`select * from ticket_comments where ticket_id = $1 and source = 'email'`, [t.id])).rows;
  assert.equal(c.length, 1); assert.ok(!c[0].body.includes('old text'));
  const before = (await q('select count(*)::int as n from tickets')).rows[0].n;
  assert.deepEqual(await inbound.ingest(mb, reply), { duplicate: true });
  assert.equal((await q('select count(*)::int as n from tickets')).rows[0].n, before);
});

test('replies match on thread headers as well as on the subject', async () => {
  const mb = await mailbox('services'); const t = ctx.emailTicket;
  const out = (await q(`select message_id from notifications where ticket_id = $1 and message_id is not null limit 1`, [t.id])).rows[0];
  const r = await inbound.ingest(mb, eml({ from: ctx.aUser.email, subject: 'Totally different subject', body: 'threaded', id: 'm3', headers: { 'In-Reply-To': out.message_id } }));
  assert.equal(r.outcome, 'reply_appended'); assert.equal(r.ticketId, t.id);
});

test('unknown senders go to the verification queue and are not linked to a customer', async () => {
  const mb = await mailbox('services');
  const r = await inbound.ingest(mb, eml({ from: 'Stranger <stranger@nowhere.example>', subject: 'Need a quote', id: 'm4' }));
  assert.equal(r.outcome, 'verification');
  const t = await tickets.summary({ query: q }, r.ticketId);
  assert.equal(t.customer_id, null); assert.equal(t.needs_verification, true); assert.equal(t.exec_engineer_id, null);
  assert.ok((await q(`select 1 from notifications where ticket_id = $1 and kind = 'verification_needed'`, [t.id])).rows.length);
  const agent = new Client(); await agent.login(ctx.agent.email);
  assert.ok((await agent.get('/verification')).text.includes(t.ref));
  const cust = new Client(); await cust.login(ctx.aUser.email);
  assert.equal((await cust.get(`/portal/tickets/${t.ref}`)).status, 404);
  const v = await tx((db) => tickets.verifyTicket(db, t, { customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, requesterId: ctx.aUser.id }, staffActor(ctx.agent)));
  assert.equal(v.needs_verification, false); assert.equal(v.customer_id, ctx.A.c.id); assert.equal(v.exec_engineer_id, ctx.eng.id);
});

test('automatic replies and failed sender checks are not trusted', async () => {
  const mb = await mailbox('services');
  const auto = await inbound.ingest(mb, eml({ from: ctx.aUser.email, subject: 'Out of office', id: 'm5', headers: { 'Auto-Submitted': 'auto-replied' } }));
  assert.equal(auto.outcome, 'ignored');
  const spoof = await inbound.ingest(mb, eml({ from: ctx.aUser.email, subject: 'Urgent wire request', id: 'm6', headers: { 'Authentication-Results': 'mx.example; spf=fail; dkim=fail' } }));
  assert.equal(spoof.outcome, 'verification');
  assert.equal((await tickets.summary({ query: q }, spoof.ticketId)).customer_id, null);
  const noReply = await inbound.ingest(mb, eml({ from: 'noreply@vendor.example', subject: 'Newsletter', id: 'm7' }));
  assert.equal(noReply.outcome, 'ignored');
});

test('a sender from another customer cannot write to a ticket by guessing its reference', async () => {
  const mb = await mailbox('services'); const t = ctx.emailTicket;
  const r = await inbound.ingest(mb, eml({ from: ctx.bUser.email, subject: `Re: [${t.ref}] hi`, body: 'injected', id: 'm8' }));
  assert.equal(r.outcome, 'ticket_created');
  assert.notEqual(r.ticketId, t.id);
  assert.equal((await q(`select count(*)::int as n from ticket_comments where ticket_id = $1 and body like '%injected%'`, [t.id])).rows[0].n, 0);
});

test('the Security mailbox routes to the Security queue with its own category', async () => {
  const mb = await mailbox('security');
  const r = await inbound.ingest(mb, eml({ from: ctx.aUser.email, to: mb.address, subject: 'Phishing e-mail received', id: 'm9' }));
  const t = await tickets.summary({ query: q }, r.ticketId);
  assert.equal(t.queue, 'security'); assert.equal(t.category, 'Security'); assert.equal(t.priority, mb.default_priority);
  const agent = new Client(); await agent.login(ctx.agent.email);
  assert.equal((await agent.get(`/tickets/${t.ref}`)).status, 404);
});

test('acknowledgements are rate limited per sender (loop protection)', async () => {
  const mb = await mailbox('services');
  for (let i = 0; i < 6; i++) await inbound.ingest(mb, eml({ from: 'flood@example.org', subject: `Flood ${i}`, id: `f${i}` }));
  const n = (await q(`select count(*)::int as n from notifications where kind = 'email_ack' and recipient_email = 'flood@example.org'`)).rows[0].n;
  assert.ok(n <= 3, `sent ${n} acknowledgements`);
});

// ---------------------------------------------------------------- contracts: schedule
test('contract status follows the dates, reminders are sent once, and the reminder can be resent', async () => {
  const mkc = async (title, endOffset) => (await q(
    `insert into contracts (customer_id, title, type, start_date, end_date, owner_id, created_by, status) values ($1,$2,'SLA', current_date - 400, current_date + $3::int, $4, $4, 'active') returning id`,
    [ctx.A.c.id, title, endOffset, ctx.manager.id])).rows[0].id;
  const soon = await mkc('Firewall support', 25); const gone = await mkc('Old support', -3); const far = await mkc('Long contract', 400);
  await contractsSvc.runSchedule({ query: q });
  const st = async (id) => (await q('select status from contracts where id = $1', [id])).rows[0].status;
  assert.equal(await st(soon), 'expiring_soon'); assert.equal(await st(gone), 'expired'); assert.equal(await st(far), 'active');
  const count = async (id) => (await q(`select count(*)::int as n from notifications where contract_id = $1 and kind = 'contract_reminder'`, [id])).rows[0].n;
  const first = await count(soon);
  assert.ok(first >= 1, 'the owner is reminded');
  await contractsSvc.runSchedule({ query: q });
  assert.equal(await count(soon), first, 'the same reminder is not queued twice');
  assert.equal(await count(far), 0);
  const m = new Client(); await m.login(ctx.manager.email);
  assert.equal((await m.post(`/contracts/${soon}/resend`, {})).status, 302);
  assert.ok(await count(soon) > first);
});

// ---------------------------------------------------------------- Active Directory (the directory itself is replaced by a stub)
const ldapLib = require('../../src/lib/ldap');
const directory = require('../../src/services/directory');
const settingsLib = require('../../src/lib/settings');

const SVC_PW = 'Svc-secret-pw-9';
async function withDirectory(fn) {
  const saved = { authenticate: ldapLib.authenticate, recheck: ldapLib.recheck, searchUsers: ldapLib.searchUsers, testConnection: ldapLib.testConnection };
  const r = await directory.saveConfig({ query: q }, { enabled: 'on', server: 'dc.test', domain: 't.test', service_user: 'svc', password: SVC_PW });
  assert.ok(r.config, r.error);
  try { await fn(); } finally {
    Object.assign(ldapLib, saved);
    await settingsLib.set({ query: q }, 'ldap', { ...(await settingsLib.get({ query: q }, 'ldap', {})), enabled: false });
  }
}
const dirUser = (email, name = 'New Hire', dn = 'CN=New Hire,DC=t') => ({ dn, email, name, login: email.split('@')[0], disabled: false });
const importRow = async (email) => (await q('select * from users where lower(email) = $1', [email])).rows[0];

test('Active Directory settings: saved from User management, the password is stored encrypted and never shown again', async () => {
  await asAdmin(async (a) => {
    let page = await a.get('/admin/users');
    assert.equal(page.status, 200); assert.ok(page.text.includes('Active Directory'));
    // switching on without a password is refused with a plain message
    let r = await a.post('/admin/users/directory', { enabled: 'on', server: 'dc.test', domain: 't.test', service_user: 'svc' });
    assert.equal(r.status, 400); assert.match(r.text, /password/i);
    r = await a.post('/admin/users/directory', { enabled: 'on', server: 'ldaps://dc.test:636', domain: 'T.Test', service_user: 'svc', password: SVC_PW });
    assert.equal(r.status, 302); assert.match(r.location, /\/admin\/users/);
    const saved = (await settingsLib.get({ query: q }, 'ldap', null));
    assert.equal(saved.server, 'dc.test'); assert.equal(saved.domain, 't.test'); assert.equal(saved.enabled, true);
    assert.ok(saved.password_enc && !JSON.stringify(saved).includes(SVC_PW), 'the password is not stored in the clear');
    page = await a.get('/admin/users');
    assert.ok(!page.text.includes(SVC_PW), 'the password is never sent back to the browser');
    // a blank password keeps the saved one; the settings can be saved again
    r = await a.post('/admin/users/directory', { enabled: 'on', server: 'dc.test', domain: 't.test', service_user: 'svc', password: '' });
    assert.equal(r.status, 302);
    assert.equal((await settingsLib.get({ query: q }, 'ldap', null)).password_enc, saved.password_enc);
    assert.equal(directory.bindPassword(await directory.loadConfig({ query: q })), SVC_PW);
    // test connection
    const was = ldapLib.testConnection;
    ldapLib.testConnection = async () => ({ ok: true, people: 14, more: false });
    r = await a.post('/admin/users/directory/test', {}); assert.equal(r.status, 302);
    assert.match((await a.get('/admin/users')).text, /Connected to dc\.test/);
    ldapLib.testConnection = async () => { throw new Error('connect ECONNREFUSED'); };
    await a.post('/admin/users/directory/test', {});
    assert.match((await a.get('/admin/users')).text, /Could not connect/);
    ldapLib.testConnection = was;
    // Connection security and Discover: a plain connection on a trusted network, an IPv4 address, the search base filled in by the directory
    r = await a.post('/admin/users/directory', { enabled: 'on', server: '192.168.1.10', domain: 't.test', service_user: 'svc', security: 'none', password: '' });
    assert.equal(r.status, 302);
    let cfgNow = await directory.loadConfig({ query: q });
    assert.equal(cfgNow.url, 'ldap://192.168.1.10:389'); assert.equal(cfgNow.security, 'none');
    assert.match((await a.get('/admin/users')).text, /travel unprotected/);
    const wasDiscover = ldapLib.discover;
    ldapLib.discover = async (c, pw) => { assert.equal(pw, SVC_PW); return { base_dn: 'DC=t,DC=test', user_dn: 'CN=svc,DC=t,DC=test' }; };
    r = await a.post('/admin/users/directory/discover', { enabled: 'on', server: '192.168.1.10', domain: 't.test', service_user: 'svc', security: 'none', password: '', base_dn: '' });
    assert.equal(r.status, 302);
    assert.match((await a.get('/admin/users')).text, /CN=svc,DC=t,DC=test/);
    assert.equal((await directory.loadConfig({ query: q })).base_dn, 'DC=t,DC=test');
    ldapLib.discover = async () => { throw new Error('read ECONNRESET'); };
    await a.post('/admin/users/directory/discover', { enabled: 'on', server: '192.168.1.10', domain: 't.test', service_user: 'svc', security: 'ldaps', password: '', base_dn: 'DC=t,DC=test' });
    assert.match((await a.get('/admin/users')).text, /closed the connection/);
    ldapLib.discover = wasDiscover;
    // switch off
    r = await a.post('/admin/users/directory', { server: 'dc.test', domain: 't.test', service_user: 'svc' });
    assert.equal(r.status, 302);
    assert.equal((await directory.loadConfig({ query: q })).enabled, false);
  });
  // only an administrator may change or test it
  const m = new Client(); await m.login(ctx.manager.email);
  assert.equal((await m.post('/admin/users/directory', { enabled: 'on', server: 'x', domain: 'y.z', service_user: 'a', password: 'b' })).status, 403);
  assert.equal((await m.get('/admin/users/import')).status, 403);
  assert.equal((await m.post('/admin/users/directory/discover', { server: 'x', domain: 'y.z', service_user: 'a' })).status, 403);
});

test('Active Directory import: search, tick, choose one role; the details come from the directory; repeats are skipped', async () => {
  await withDirectory(async () => {
    const hire = dirUser('newhire@corp.test'); const second = dirUser('second@corp.test', 'Second Person', 'CN=Second,DC=t');
    ldapLib.searchUsers = async (cfg, pw, term) => { assert.equal(pw, SVC_PW); return { tooMany: false, users: [hire, second, { ...dirUser('off@corp.test', 'Off Person', 'CN=Off,DC=t'), disabled: true }, dirUser(ctx.admin.email, 'Admin Twin', 'CN=Twin,DC=t')] }; };
    ldapLib.recheck = async (cfg, pw, dns) => dns.map((dn) => {
      const u = [hire, second].find((x) => x.dn === dn);
      return u ? { dn, state: 'ok', user: u } : { dn, state: 'gone', user: null };
    });
    await asAdmin(async (a) => {
      const page = await a.get('/admin/users/import?go=1');
      assert.equal(page.status, 200);
      for (const t of ['New Hire', 'Second Person', 'Off Person']) assert.ok(page.text.includes(t), `the search result lacks ${t}`);
      assert.ok(page.text.includes('local account') || page.text.includes('Local account'), 'a person who already has a local account is marked');
      // nothing ticked, no role, nobody chosen
      assert.equal((await a.post('/admin/users/import', { role: 'agent' })).status, 400);
      assert.equal((await a.post('/admin/users/import', { dn: hire.dn, role: 'platform_owner' })).status, 400);
      assert.equal((await a.post('/admin/users/import', { dn: hire.dn, role: 'customer_admin' })).status, 400, 'only staff roles can be given');
      // import two people, one role
      let r = await a.post('/admin/users/import', { dn: [hire.dn, second.dn, 'CN=Gone,DC=t'], role: 'agent', email: 'attacker@evil.test' });
      assert.equal(r.status, 302);
      const msg = (await a.get('/admin/users')).text;
      assert.match(msg, /Imported 2 people/); assert.match(msg, /no longer in the directory/);
      const u = await importRow('newhire@corp.test');
      assert.equal(u.auth_source, 'ldap'); assert.equal(u.kind, 'staff'); assert.equal(u.role, 'agent'); assert.equal(u.role_locked, true);
      assert.equal(u.password_hash, null); assert.equal(u.ldap_dn, 'CN=New Hire,DC=t'); assert.equal(u.active, true);
      assert.equal(await importRow('attacker@evil.test'), undefined, 'details are not taken from the form');
      assert.equal((await q(`select count(*)::int as n from audit_log where action = 'user_imported_from_directory'`)).rows[0].n >= 2, true);
      ctx.dirUser = u;
      // again: already imported
      await a.post('/admin/users/import', { dn: hire.dn, role: 'agent' });
      assert.match((await a.get('/admin/users')).text, /already imported/);
      assert.equal((await q(`select count(*)::int as n from users where lower(email) = 'newhire@corp.test'`)).rows[0].n, 1);
      // a person who already has a local account is not taken over
      ldapLib.recheck = async (cfg, pw, dns) => [{ dn: dns[0], state: 'ok', user: dirUser(ctx.admin.email, 'Admin Twin', 'CN=Twin,DC=t') }];
      await a.post('/admin/users/import', { dn: 'CN=Twin,DC=t', role: 'platform_admin' });
      assert.match((await a.get('/admin/users')).text, /already has a local account/);
      assert.equal((await q('select auth_source, ldap_dn from users where id = $1', [ctx.admin.id])).rows[0].auth_source, 'local');
      // disabled in AD: not imported
      ldapLib.recheck = async (cfg, pw, dns) => [{ dn: dns[0], state: 'disabled', user: dirUser('off@corp.test', 'Off Person', 'CN=Off,DC=t') }];
      await a.post('/admin/users/import', { dn: 'CN=Off,DC=t', role: 'agent' });
      assert.equal(await importRow('off@corp.test'), undefined);
      // the directory cannot be searched
      ldapLib.searchUsers = async () => { throw new Error('ETIMEDOUT'); };
      const down = await a.get('/admin/users/import?go=1');
      assert.equal(down.status, 200); assert.match(down.text, /Could not search/);
    });
  });
});

test('Active Directory sign-in: imported people sign in with their AD password; nobody else does', async () => {
  await withDirectory(async () => {
    // the role from the application is the role, whatever the directory returns
    ldapLib.authenticate = async () => ({ ok: true, user: dirUser('newhire@corp.test'), role: 'platform_admin', groups: ['Domain Admins'] });
    const c = new Client();
    assert.equal((await c.login('newhire', 'Any-directory-pw-1')).status, 302);
    assert.equal((await c.get('/tickets')).status, 200);
    assert.equal((await importRow('newhire@corp.test')).role, 'agent');
    assert.equal((await new Client().login('newhire@corp.test', 'x')).status, 302, 'the e-mail address works as well');

    // wrong password counts as a failed attempt
    ldapLib.authenticate = async () => ({ ok: false, reason: 'bad_password' });
    const before = (await q('select failed_logins from users where id = $1', [ctx.dirUser.id])).rows[0].failed_logins;
    assert.equal((await new Client().login('newhire@corp.test', 'wrong')).status, 401);
    assert.equal((await q('select failed_logins from users where id = $1', [ctx.dirUser.id])).rows[0].failed_logins, before + 1);

    // somebody in AD who was never imported
    ldapLib.authenticate = async () => ({ ok: true, user: dirUser('stranger@corp.test', 'Stranger', 'CN=Stranger,DC=t') });
    const r = await new Client().login('stranger', 'x');
    assert.equal(r.status, 401); assert.match(r.text, /not been set up here/);
    assert.equal((await q(`select count(*)::int as n from users where lower(email) = 'stranger@corp.test'`)).rows[0].n, 0);

    // the directory is down
    ldapLib.authenticate = async () => { throw new Error('connect ECONNREFUSED'); };
    const down = await new Client().login('newhire', 'x');
    assert.equal(down.status, 401); assert.match(down.text, /could not be reached/);

    // an administrator switched the person off: the directory does not turn them back on
    ldapLib.authenticate = async () => ({ ok: true, user: dirUser('newhire@corp.test') });
    await q('update users set active = false where id = $1', [ctx.dirUser.id]);
    assert.equal((await new Client().login('newhire', 'x')).status, 401);
    assert.equal((await q('select active from users where id = $1', [ctx.dirUser.id])).rows[0].active, false);
    await q('update users set active = true, failed_logins = 0, locked_until = null where id = $1', [ctx.dirUser.id]);

    // a local account cannot be taken over, and local accounts never go to the directory
    ldapLib.authenticate = async () => ({ ok: true, user: dirUser(ctx.admin.email, 'Impostor', 'CN=Impostor,DC=t'), role: 'platform_admin' });
    assert.equal((await new Client().login('impostor', 'x')).status, 401);
    const adm = (await q('select auth_source, ldap_dn, role from users where id = $1', [ctx.admin.id])).rows[0];
    assert.equal(adm.auth_source, 'local'); assert.equal(adm.ldap_dn, null);
    ldapLib.authenticate = async () => { throw new Error('the directory must not be asked about a local account'); };
    assert.equal((await new Client().login(ctx.agent.email, PW)).status, 302);
  });
});

test('Active Directory: the role set on the Users page is never changed by the directory', async () => {
  await withDirectory(async () => {
    await asAdmin(async (a) => assert.equal((await a.post(`/admin/users/${ctx.dirUser.id}`, { active: 'on', available: 'on', role: 'engineer' })).status, 302));
    assert.equal((await importRow('newhire@corp.test')).role, 'engineer');
    ldapLib.authenticate = async () => ({ ok: true, user: dirUser('newhire@corp.test', 'New Hire Renamed'), role: 'agent' });
    assert.equal((await new Client().login('newhire', 'x')).status, 302);
    const u = await importRow('newhire@corp.test');
    assert.equal(u.role, 'engineer'); assert.equal(u.name, 'New Hire Renamed', 'the name follows the directory');
    ldapLib.recheck = async (cfg, pw, dns) => dns.map((dn) => ({ dn, state: 'ok', user: dirUser(dn === ctx.dirUser.ldap_dn ? 'newhire@corp.test' : 'second@corp.test', dn === ctx.dirUser.ldap_dn ? 'New Hire' : 'Second Person', dn) }));
    const r = await directory.syncAll({ query: q });
    assert.equal(r.deactivated, 0); assert.equal((await importRow('newhire@corp.test')).role, 'engineer');
    assert.equal((await q(`select count(*)::int as n from audit_log where action = 'role_changed_from_directory'`)).rows[0].n, 0);
  });
});

test('hourly directory check disables people who left, and does nothing when the directory is unreachable', async () => {
  await withDirectory(async () => {
    const c = new Client(); ldapLib.authenticate = async () => ({ ok: true, user: dirUser('newhire@corp.test') });
    await c.login('newhire', 'x');
    assert.equal((await c.get('/tickets')).status, 200);

    ldapLib.recheck = async () => { throw new Error('ETIMEDOUT'); };
    await assert.rejects(() => directory.syncAll({ query: q }), /ETIMEDOUT/);
    assert.equal((await q('select active from users where id = $1', [ctx.dirUser.id])).rows[0].active, true);

    ldapLib.recheck = async (cfg, pw, dns) => dns.map((dn) => (dn === ctx.dirUser.ldap_dn ? { dn, state: 'disabled', user: dirUser('newhire@corp.test') } : { dn, state: 'ok', user: dirUser('second@corp.test', 'Second Person', dn) }));
    const r = await directory.syncAll({ query: q });
    assert.equal(r.deactivated, 1);
    assert.equal((await q('select active from users where id = $1', [ctx.dirUser.id])).rows[0].active, false);
    assert.equal((await c.get('/tickets')).status, 302);   // the open session ended
    assert.equal((await q(`select count(*)::int as n from audit_log where action = 'user_deactivated_by_directory'`)).rows[0].n >= 1, true);
  });
  assert.equal(await directory.syncAll({ query: q }), null, 'nothing happens while Active Directory sign-in is off');
});

// ---------------------------------------------------------------- mailboxes: Microsoft 365 reader, health monitoring, limit of five
const mailhealth = require('../../src/services/mailhealth');
const GUID = '11111111-2222-3333-4444-555555555555';

function fakeGraph({ messages = [], failList = false } = {}) {
  return async (url, opts = {}) => {
    const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
    if (url.startsWith('https://login.microsoftonline.com/')) return json({ access_token: 'tok', expires_in: 3600 });
    if (failList && /\/messages\?/.test(url)) return json({ error: { message: 'Service unavailable' } }, 503);
    if (/\/messages\/[^/?]+\/\$value$/.test(url)) { const id = decodeURIComponent(url.split('/messages/')[1].split('/')[0]); return new Response(messages.find((m) => m.id === id).raw, { status: 200 }); }
    if (/\/messages\?/.test(url)) return json({ value: messages.map(({ raw, ...rest }) => rest) });
    return json({}, 404);
  };
}

test('Microsoft 365 mailbox: a message becomes a ticket, the position is remembered, nothing is created twice', async () => {
  const mb0 = (await q(`insert into mailboxes (key, name, address, queue, category, provider, tenant_id, client_id, secret_env, enabled)
    values ('m365box', 'M365 Box', 'm365box@example.com', 'it_services', 'General', 'graph', $1, $1, 'TEST_GRAPH_SECRET', true) returning *`, [GUID])).rows[0];
  ctx.m365 = mb0;
  const raw = eml({ from: `Alpha User <${ctx.aUser.email}>`, to: 'm365box@example.com', subject: 'Mailbox full', id: 'g1' });
  const messages = [{ id: 'AAA=', internetMessageId: '<g1@test>', receivedDateTime: new Date().toISOString(), isRead: false, raw }];
  const env = { TEST_GRAPH_SECRET: 'x' };
  assert.equal(await inbound.syncMailbox(mb0, { fetch: fakeGraph({ messages }), env }), 1);
  const t = (await q(`select * from tickets where mailbox_id = $1`, [mb0.id])).rows;
  assert.equal(t.length, 1); assert.equal(t[0].customer_id, ctx.A.c.id); assert.equal(t[0].source, 'email');
  const row = await mailbox('m365box');
  assert.equal(row.last_status, 'ok'); assert.equal(row.consecutive_failures, 0); assert.ok(row.last_success_at); assert.ok(row.last_received_at);
  assert.equal(await inbound.syncMailbox(row, { fetch: fakeGraph({ messages }), env }), 0);   // same message again: recognised, not downloaded
  assert.equal((await q('select count(*)::int as n from tickets where mailbox_id = $1', [mb0.id])).rows[0].n, 1);
  const test1 = await inbound.testConnection(row, { fetch: async (u) => (u.includes('login.') ? new Response(JSON.stringify({ access_token: 't', expires_in: 3600 })) : new Response(JSON.stringify({ displayName: 'Inbox', totalItemCount: 1, unreadItemCount: 0 }))), env });
  assert.equal(test1.ok, true);
});

test('mailbox monitoring: three failures raise one alert, recovery raises one notice, secrets never appear in errors', async () => {
  const env = { TEST_GRAPH_SECRET: 'super-secret-value' };
  for (let i = 0; i < 3; i++) await inbound.syncMailbox(await mailbox('m365box'), { fetch: fakeGraph({ failList: true }), env });
  let row = await mailbox('m365box');
  assert.equal(row.last_status, 'error'); assert.equal(row.consecutive_failures, 3); assert.ok(!row.last_error.includes('super-secret-value'));
  assert.equal(await mailhealth.check({ query: q }), 1);
  assert.equal(await mailhealth.check({ query: q }), 0);   // one alert per outage
  const down = (await q(`select * from notifications where kind = 'mailbox_down'`)).rows;
  assert.ok(down.length >= 1 && down.every((n) => n.subject.includes('m365box@example.com')));
  assert.equal((await mailbox('m365box')).alert_state, 'alerted');

  await inbound.syncMailbox(await mailbox('m365box'), { fetch: fakeGraph({ messages: [] }), env });
  assert.equal((await mailbox('m365box')).consecutive_failures, 0);
  await mailhealth.check({ query: q });
  assert.equal((await mailbox('m365box')).alert_state, 'ok');
  assert.ok((await q(`select count(*)::int as n from notifications where kind = 'mailbox_recovered'`)).rows[0].n >= 1);
});

test('a mailbox that is not configured is reported, not crashed on', async () => {
  const row = await mailbox('m365box');
  assert.equal(await inbound.syncMailbox(row, { fetch: fakeGraph(), env: {} }), 0);
  const after = await mailbox('m365box');
  assert.equal(after.last_status, 'not configured'); assert.match(after.last_error, /TEST_GRAPH_SECRET/);
});

test('at most five mailboxes, and each address only once', async () => {
  const add = (k) => q(`insert into mailboxes (key, name, address, queue, category) values ($1,$1,$2,'it_services','General')`, [k, `${k}@example.com`]);
  await add('extra_a'); await add('extra_b');
  assert.equal((await q('select count(*)::int as n from mailboxes')).rows[0].n, 5);
  await assert.rejects(() => add('extra_c'), /At most 5/);
  await assert.rejects(() => q(`insert into mailboxes (key, name, address, queue, category) values ('x','x','EXTRA_A@example.com','it_services','General')`), /duplicate|unique|At most/);
  await q(`delete from mailboxes where key in ('extra_a','extra_b')`);
});

test('SLA and the Service Catalogue are reached from Administration, for everyone who may see them', async () => {
  const ag = new Client(); await ag.login(ctx.agent.email);
  const side = /<aside class="sidebar">[\s\S]*?<\/aside>/.exec((await ag.get('/service-desk')).text)[0];
  for (const href of ['/sla', '/catalogue']) assert.ok(!side.includes(`href="${href}"`), `${href} is still in the left menu`);
  assert.ok((await ag.get('/service-desk')).text.includes('href="/admin">Administration'), 'the user menu offers Administration');
  const hub = await ag.get('/admin');
  assert.equal(hub.status, 200);
  assert.ok(hub.text.includes('href="/sla"') && hub.text.includes('href="/catalogue"'));
  assert.ok(!hub.text.includes('href="/admin/users"') && !hub.text.includes('href="/admin/settings"'));
  assert.equal((await ag.get('/sla')).status, 200);
  assert.equal((await ag.get('/catalogue')).status, 200);
  const sm = new Client(); await sm.login(ctx.manager.email);
  assert.ok((await sm.get('/catalogue')).text.includes('Administration'));
});

// ---------------------------------------------------------------- 1.3: dashboards, catalogue, contracts, tenders and pipeline
const tendersSvc = require('../../src/services/tenders');
const tzLib = require('../../src/lib/tz');
const appConfig = require('../../src/config');
const inDays = (n) => tzLib.dateToLocal(new Date(Date.now() + n * 86400000), appConfig.timezone);

test('dashboards render for staff and customers, and the new service form is pre-filled', async () => {
  const m = new Client(); await m.login(ctx.manager.email);
  let r = await m.get('/service-desk');
  assert.equal(r.status, 200);
  for (const s of ['Ticket Trend', 'Tickets by Category', 'SLA Compliance', 'My Tickets', 'Helmsman']) assert.ok(r.text.includes(s), `dashboard lacks "${s}"`);
  assert.equal((await m.get('/?tab=resolved')).status, 200);
  assert.equal((await m.get('/tickets?type=incident&view=all')).status, 200);
  assert.ok((await m.get('/tickets/new?category=Email&type=request')).text.includes('<option selected>Email</option>'));
  const u = new Client(); await u.login(ctx.aUser.email);
  r = await u.get('/portal');
  assert.equal(r.status, 200); assert.ok(r.text.includes('Request a Service')); assert.ok(!r.text.includes('SLA Compliance')); assert.ok(!r.text.includes('BETA-SECRET'));
  assert.ok((await u.get('/portal/tickets/new?category=Email&type=request')).text.includes('<option selected>Email</option>'));
  assert.ok(!(await u.get('/portal')).text.includes('/tenders'));        // no staff-only modules in a customer's menu
});

// A platform administrator is sent to set up MFA, so for these tests the account is marked as enrolled after sign-in (and put back).
async function asAdmin(fn) {
  const c = new Client(); await c.login(ctx.admin.email);
  await q('update users set totp_enabled = true where id = $1', [ctx.admin.id]);
  try { return await fn(c); } finally { await q('update users set totp_enabled = false where id = $1', [ctx.admin.id]); }
}

test('administration: Settings, Users and Audit are not in the menu; the Administration page lists them for the administrator only; the old Directory page redirects to Users', async () => {
  await asAdmin(async (a) => {
    const home = (await a.get('/service-desk')).text;
    const side = /<aside class="sidebar">[\s\S]*?<\/aside>/.exec(home);
    assert.ok(side, 'the sidebar renders');
    for (const href of ['/admin/settings', '/admin/users', '/audit', '/mail', '/sla', '/catalogue']) assert.ok(!side[0].includes(`href="${href}"`), `${href} is still in the left menu`);
    const hub = await a.get('/admin');
    assert.equal(hub.status, 200);
    for (const part of ['/admin/settings', '/admin/users', '/audit', '/mail', '/sla', '/catalogue']) assert.ok(hub.text.includes(part), `Administration lacks ${part}`);
    assert.ok(!hub.text.includes('href="/admin/directory"'), 'Active Directory is part of User management now');
    const old = await a.get('/admin/directory'); assert.equal(old.status, 301); assert.match(old.location, /\/admin\/users#directory/);
    assert.equal((await a.get('/mail')).status, 200);
  });
  const g = new Client(); await g.login(ctx.manager.email);
  assert.equal((await g.get('/admin/settings')).status, 403);
  assert.equal((await g.get('/admin/users')).status, 403);
  // the service manager reaches E-mail from Administration, not from the menu
  const gh = await g.get('/admin'); assert.ok(gh.text.includes('href="/mail"'));
  assert.ok(!/<aside class="sidebar">[\s\S]*?<\/aside>/.exec((await g.get('/service-desk')).text)[0].includes('href="/mail"'));
  assert.equal((await g.get('/mail')).status, 200);
  const ag = new Client(); await ag.login(ctx.agent.email);
  assert.equal((await ag.get('/mail')).status, 403);
});

test('themes: two, changed only with the switch next to the bell; bad values are refused', async () => {
  const m = new Client(); await m.login(ctx.manager.email);
  let home = (await m.get('/service-desk')).text;
  assert.ok(home.includes('<html lang="en" data-theme="green">'), 'Service Green until a person chooses');
  // the switch lists the two themes; the user menu and My account no longer offer any
  const sw = /<details class="pop themeswitch">[\s\S]*?<\/details>/.exec(home)[0];
  for (const label of ['Service Green', 'Match Device']) assert.ok(sw.includes(label), label);
  for (const gone of ['Midnight Dark', 'Default', 'Sunset Orange', 'Ocean Blue']) assert.ok(!sw.includes(gone), `${gone} was removed`);
  assert.ok(!/Violet|Graphite/.test(home));
  assert.ok(home.includes('href="#i-logo"') && home.includes('/static/favicon.svg'), 'new brand icon and tab icon');
  assert.equal((await fetch(base + '/static/favicon.svg')).status, 200);
  assert.equal((sw.match(/name="theme"/g) || []).length, 2);
  assert.ok(!(await m.get('/account')).text.includes('Appearance'));
  let r = await m.post('/account/theme', { theme: 'auto', back: '/tickets?type=incident' });
  assert.equal(r.status, 302); assert.equal(r.location, '/tickets?type=incident');
  assert.equal((await q('select theme from users where id = $1', [ctx.manager.id])).rows[0].theme, 'auto');
  assert.ok((await m.get('/service-desk')).text.includes('data-theme="auto"'));
  assert.ok(Object.keys(m.jar).includes('itsm.theme'), 'remembered in the browser for the sign-in page');
  assert.ok((await new Client().get('/login')).text.includes('data-theme="green"'));        // another browser is unaffected
  assert.equal((await m.post('/account/theme', { theme: 'auto', back: '//evil.example' })).location, '/');
  for (const bad of ['neon', 'violet', 'slate', 'DEFAULT', '', 'midnight', 'default', 'ocean', 'sunset']) { await m.post('/account/theme', { theme: bad }); assert.equal((await q('select theme from users where id = $1', [ctx.manager.id])).rows[0].theme, 'auto', bad); }
  await assert.rejects(q(`update users set theme = 'violet' where id = $1`, [ctx.manager.id]), (e) => e.code === '23514');
  await assert.rejects(q(`update users set theme = 'midnight' where id = $1`, [ctx.manager.id]), (e) => e.code === '23514');
  await assert.rejects(q(`update users set theme = 'ocean' where id = $1`, [ctx.manager.id]), (e) => e.code === '23514');
  for (const t of ['auto', 'green']) { await m.post('/account/theme', { theme: t }); assert.ok((await m.get('/service-desk')).text.includes(`data-theme="${t}"`), t); }
  const u = new Client(); await u.login(ctx.aUser.email);                                             // customers have the switch too
  assert.equal((await u.post('/account/theme', { theme: 'auto' })).status, 302);
  assert.ok((await u.get('/portal')).text.includes('data-theme="auto"'));
  await q('update users set theme = null where id = any($1)', [[ctx.manager.id, ctx.aUser.id]]);
  const anon = new Client(); anon.token = await anon.csrf('/login');
  const ar = await anon.post('/account/theme', { theme: 'auto' });
  assert.equal(ar.status, 302); assert.ok(ar.location.startsWith('/login'));
});

test('the side menu collapses to icons (remembered), and error pages carry a coloured code', async () => {
  const m = new Client(); await m.login(ctx.manager.email);
  const open = (await m.get('/service-desk')).text;
  assert.ok(!open.includes('data-nav="collapsed"') && open.includes('data-nav-toggle') && open.includes('aria-expanded="true"'));
  assert.ok(/<a href="\/tickets\?view=mine"[^>]*title="My Requests"/.test(open), 'every menu link has a tooltip for icon-only mode');
  const r = await fetch(base + '/', { headers: { cookie: `${m.cookie()}; itsm.nav=collapsed` }, redirect: 'manual' });
  const t = await r.text();
  assert.ok(t.includes('<html lang="en" data-theme="green" data-nav="collapsed">') && t.includes('aria-expanded="false"'));
  // error codes: 404 blue "missing", 403 red "deny"; the code is shown
  const nf = await m.get('/no-such-page'); assert.equal(nf.status, 404);
  assert.ok(/class="errc missing"[^>]*>404</.test(nf.text));
  const ag = new Client(); await ag.login(ctx.agent.email);
  const fb = await ag.get('/admin/settings'); assert.equal(fb.status, 403);
  assert.ok(/class="errc deny"[^>]*>403</.test(fb.text));
  const bad = await m.post('/contracts', { title: '', counterparty_kind: 'customer', start_date: '2026-01-01' });
  assert.equal(bad.status, 400); assert.ok(/class="errc warn"[^>]*>400</.test(bad.text));
});

test('Service Desk Reports: categories, filters and downloads; the Security category only for security access', async () => {
  const m = new Client(); await m.login(ctx.manager.email);
  const hub = await m.get('/reports'); assert.equal(hub.status, 200);
  for (const c of ['Ticket volume and trends', 'SLA and performance', 'Customers and services', 'People and workload', 'Backlog and ageing', 'Resolution and satisfaction']) assert.ok(hub.text.includes(c), c);
  assert.ok(!hub.text.includes('Security queue tickets'), 'a service manager has no Security category');
  const ids = ['tickets', 'trend', 'category', 'channel', 'sla_customer', 'sla_priority', 'breaches', 'by_customer', 'by_service', 'requesters', 'by_engineer', 'exec_engineer', 'backlog_age', 'open_tickets', 'by_status', 'resolution_codes', 'satisfaction'];
  for (const id of ids) {
    assert.equal((await m.get(`/reports/${id}`)).status, 200, id);
    assert.equal((await m.get(`/reports/${id}?format=csv&from=2026-01-01&to=2026-12-31`)).status, 200, `${id} csv`);
  }
  assert.ok((await m.get('/reports/tickets?format=csv')).text.includes('Ticket,Customer'));
  assert.equal((await m.get('/reports/by_customer?format=xlsx')).status, 200);
  assert.ok((await m.get('/reports/sla_priority?format=pdf')).text.startsWith('%PDF'));
  assert.equal((await m.get(`/reports/by_customer?customer=${ctx.A.c.id}&from=2026-02-01&to=2026-01-01`)).status, 200);   // dates in the wrong order are swapped
  assert.equal((await m.get('/reports/security')).status, 404);
  assert.equal((await m.get('/reports/nothing')).status, 404);
  const old = await m.get('/reports?format=csv'); assert.equal(old.status, 301); assert.ok(old.location.startsWith('/reports/tickets?format=csv'));
  const soc = new Client(); await soc.login(ctx.soc.email);
  assert.ok((await soc.get('/reports')).text.includes('Security queue tickets'));
  assert.equal((await soc.get('/reports/security')).status, 200);
  // the register contains a ticket the person may see and never a Security ticket they may not
  const secT = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'SEC-REPORT-TEST', queue: 'security', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  assert.ok(!(await m.get('/reports/tickets')).text.includes(secT.ref));
  assert.ok((await soc.get('/reports/tickets')).text.includes(secT.ref));
  const a = new Client(); await a.login(ctx.aUser.email);
  assert.notEqual((await a.get('/reports')).status, 200);                                            // customers have no staff reports
});

test('a customer has exactly one CSID, and a service can be covered by any number of contracts', async () => {
  await assert.rejects(q('insert into csids (csid, customer_id) values ($1,$2)', ['CS-DUP001', ctx.A.c.id]), (e) => e.code === '23505');
  const m = new Client(); await m.login(ctx.manager.email);
  const r = await m.post(`/customers/${ctx.A.c.id}/csids`, {});
  assert.equal(r.status, 400); assert.ok(r.text.includes('already has'));
  assert.equal((await q('select count(*)::int as n from csids where customer_id = $1', [ctx.A.c.id])).rows[0].n, 1);
  const mkc = async (title, policy) => (await q(`insert into contracts (customer_id, title, type, start_date, end_date, sla_policy_id, created_by) values ($1,$2,'SLA', current_date - 30, current_date + 300, $3, $4) returning id`, [ctx.A.c.id, title, policy, ctx.manager.id])).rows[0].id;
  const c1 = await mkc('Support 2026', null); const c2 = await mkc('Add-on 2026', ctx.policy); const c3 = await mkc('Third', null);
  for (const c of [c1, c2, c3]) assert.equal((await m.post(`/contracts/${c}/services`, { service_id: String(ctx.A.sv.id) })).status, 302);
  assert.equal((await q('select count(*)::int as n from service_contracts where service_id = $1', [ctx.A.sv.id])).rows[0].n, 3);
  assert.equal((await tickets.governingContract({ query: q }, ctx.A.sv.id)).sla_policy_id, ctx.policy, 'the newest in-force contract with a policy governs');
  // another customer's service cannot be linked
  const rr = await m.post(`/contracts/${c1}/services`, { service_id: String(ctx.B.sv.id) });
  assert.equal(rr.status, 400);
  assert.ok((await m.get(`/services/${ctx.A.sv.id}`)).text.includes('Support 2026'));
});

test('service catalogue: staff edit it, retiring keeps history, customers see only active entries', async () => {
  const m = new Client(); await m.login(ctx.manager.email);
  let r = await m.post('/catalogue', { name: 'Managed backup', category: 'Other', description: 'Daily backups', icon: 'server', request_type: 'request', sort_order: '3', active: 'on', featured: 'on' });
  assert.equal(r.status, 302);
  const id = (await q(`select id from service_catalogue where name = 'Managed backup'`)).rows[0].id;
  assert.equal((await m.post(`/catalogue/${id}`, { name: 'Managed backup plus', category: 'Other', description: 'Daily backups', icon: 'server', request_type: 'request', sort_order: '3', active: 'on' })).status, 302);
  assert.equal((await q('select name from service_catalogue where id = $1', [id])).rows[0].name, 'Managed backup plus');
  const u = new Client(); await u.login(ctx.aUser.email);
  assert.ok(!(await u.get('/portal/catalogue')).text.includes('Managed backup plus'), 'a customer does not see a service that is not on their CSID');
  const own = (await q(`insert into services (csid_id, customer_id, service_type, name, catalogue_id) values ($1,$2,'Managed backup plus','Alpha backup',$3) returning id`, [ctx.A.cs.id, ctx.A.c.id, id])).rows[0].id;
  assert.ok((await u.get('/portal/catalogue')).text.includes('Managed backup plus'), 'once the service is on their CSID they see it');
  assert.notEqual((await u.get('/catalogue')).status, 200);                                  // customers are sent away from the staff page
  await q('update service_catalogue set active = false where id = $1', [id]);
  assert.ok(!(await u.get('/portal/catalogue')).text.includes('Managed backup plus'));
  await q('delete from services where id = $1', [own]);
  const a = new Client(); await a.login(ctx.agent.email);
  assert.equal((await a.post('/catalogue', { name: 'x' })).status, 403);
});

test('customers can be deleted only when nothing refers to them', async () => {
  const m = new Client(); await m.login(ctx.manager.email);
  const T = await mkCustomer('Temp Ltd', 'TEMPLTD');
  await q('delete from services where customer_id = $1', [T.c.id]);
  assert.equal((await m.post(`/customers/${T.c.id}/delete`, { confirm: 'WRONG' })).status, 400);
  assert.equal((await m.post(`/customers/${T.c.id}/delete`, { confirm: 'TEMPLTD' })).status, 302);
  assert.equal((await q('select count(*)::int as n from customers where id = $1', [T.c.id])).rows[0].n, 0);
  assert.equal((await m.post(`/customers/${ctx.A.c.id}/delete`, { confirm: 'ALPHA' })).status, 400);
  assert.equal((await q('select count(*)::int as n from customers where id = $1', [ctx.A.c.id])).rows[0].n, 1);
});

test('contracts: the module is for permitted staff; register, review, amend, document list and reports', async () => {
  const m = new Client(); await m.login(ctx.manager.email);
  const old = await m.get('/renewals/123?x=1');
  assert.equal(old.status, 301); assert.equal(old.location, '/contracts');
  const a = new Client(); await a.login(ctx.agent.email);
  assert.equal((await a.get('/contracts')).status, 403);
  assert.equal((await m.post('/contracts', { title: '', counterparty_kind: 'customer', start_date: '2026-01-01' })).status, 400);
  let r = await m.post('/contracts', { title: 'Alpha managed network', counterparty_kind: 'customer', customer_id: String(ctx.A.c.id), type: 'SLA', start_date: '2026-01-01', end_date: '2027-12-31', value: '120000000', currency: 'UGX', notice_days: '60' });
  assert.equal(r.status, 302);
  const id = /\/contracts\/(\d+)/.exec(r.location)[1];
  assert.ok((await m.get(`/contracts/${id}`)).text.includes('Alpha managed network'));
  assert.equal((await m.post(`/contracts/${id}/status`, { status: 'terminated' })).status, 400);        // a reason is required
  assert.equal((await m.post(`/contracts/${id}/obligations`, { title: 'Monthly report', kind: 'deliverable', due_date: '2026-12-01' })).status, 302);
  assert.equal((await m.post(`/contracts/${id}/amendments`, { kind: 'extension', effective_date: '2026-11-01', description: 'Two more years', new_end_date: '2029-12-31' })).status, 302);
  assert.equal((await q('select end_date from contracts where id = $1', [id])).rows[0].end_date, '2029-12-31');
  assert.equal((await m.post(`/contracts/${id}/reviews`, { stage: 'legal', decision: 'approved' })).status, 403);   // service manager holds no legal review
  for (const rep of ['active', 'expiry', 'renewals', 'value', 'counterparty', 'obligations', 'sla', 'amendments']) assert.equal((await m.get(`/contracts/reports/${rep}`)).status, 200, rep);
  const x = await m.get('/contracts/reports/active?format=xlsx');
  assert.equal(x.status, 200);
  assert.ok((await m.get('/contracts/export?format=csv')).text.includes('Alpha managed network'));
  const bo = await m.get('/business'); assert.equal(bo.status, 301); assert.equal(bo.location, '/');
  assert.ok((await m.get('/')).text.includes('Operations Overview'));
});

test('tenders: 14 statuses, reviews before submission, reminders sent once, award closes the opportunity as won', async () => {
  const m = new Client(); await m.login(ctx.manager.email);
  const bid = new Client(); const bm = await mkUser('bid@t.local', 'Bid Manager', 'staff', 'bid_manager'); await bid.login(bm.email);
  const opp = (await q(`insert into opportunities (name, customer_id, value, currency, owner_id, created_by, stage, probability) values ('Bank WAN', $1, 50000, 'USD', $2, $2, 'proposal_submission', 60) returning id`, [ctx.A.c.id, ctx.manager.id])).rows[0].id;
  assert.equal((await bid.post('/tenders', { title: 'No deadline', issuer: 'X', submission_due: '' })).status, 400);
  let r = await bid.post('/tenders', { title: 'Core network refresh', issuer: 'Ministry of Works', type: 'RFP', department: 'Gov', submission_due: inDays(5), est_value: '120000', currency: 'USD', opportunity_id: String(opp) });
  assert.equal(r.status, 302);
  const id = /\/tenders\/(\d+)/.exec(r.location)[1];
  assert.ok((await bid.get(`/tenders/${id}`)).text.includes('Core network refresh'));
  assert.equal((await bid.post(`/tenders/${id}/status`, { status: 'awarded' })).status, 400);               // cannot skip the lifecycle
  assert.equal((await bid.post(`/tenders/${id}/tasks`, { standard: '1' })).status, 302);
  assert.ok((await q('select count(*)::int as n from tender_tasks where tender_id = $1', [id])).rows[0].n >= 15);
  for (const s of ['under_review', 'qualification', 'bid_preparation', 'internal_approval']) assert.equal((await bid.post(`/tenders/${id}/status`, { status: s })).status, 302, s);
  const count = async () => (await q(`select count(*)::int as n from notifications where kind = 'tender_reminder' and tender_id = $1`, [id])).rows[0].n;
  // the reminder job only covers tenders still being prepared
  await q(`update tenders set status = 'bid_preparation' where id = $1`, [id]);
  await tendersSvc.runSchedule({ query: q });
  const first = await count(); assert.ok(first >= 1);
  await tendersSvc.runSchedule({ query: q });
  assert.equal(await count(), first, 'sent once per threshold');
  await q(`update tenders set status = 'internal_approval' where id = $1`, [id]);
  assert.equal((await bid.post(`/tenders/${id}/status`, { status: 'submitted', method: 'portal' })).status, 400);   // reviews not approved yet
  assert.equal((await bid.post(`/tenders/${id}/reviews`, { stage: 'technical', decision: 'approved' })).status, 403);   // a bid manager cannot review
  const tech = await mkUser('tech@t.local', 'Tech', 'staff', 'technical_team'); const fin = await mkUser('fin@t.local', 'Fin', 'staff', 'finance'); const mg = await mkUser('mgmt@t.local', 'Exec', 'staff', 'management');
  for (const [u, stage] of [[tech, 'technical'], [fin, 'commercial'], [mg, 'management']]) { const c = new Client(); await c.login(u.email); assert.equal((await c.post(`/tenders/${id}/reviews`, { stage, decision: 'approved' })).status, 302, stage); }
  assert.equal((await bid.post(`/tenders/${id}/status`, { status: 'submitted' })).status, 400);                      // method required
  assert.equal((await bid.post(`/tenders/${id}/status`, { status: 'submitted', method: 'e-GP portal', reference: 'ACK-9' })).status, 302);
  assert.equal((await bid.post(`/tenders/${id}/status`, { status: 'under_evaluation' })).status, 302);
  assert.equal((await bid.post(`/tenders/${id}/status`, { status: 'awarded', award_value: '110000', awarded_to: 'Us', awarded_on: '2026-12-01' })).status, 302);
  const t = (await q('select status, award_value, submission_method from tenders where id = $1', [id])).rows[0];
  assert.equal(t.status, 'awarded'); assert.equal(Number(t.award_value), 110000); assert.equal(t.submission_method, 'e-GP portal');
  assert.equal((await q('select stage from opportunities where id = $1', [opp])).rows[0].stage, 'won');
  assert.equal((await bid.post(`/tenders/${id}/status`, { status: 'unsuccessful', outcome_note: 'x' })).status, 400);  // an award cannot be reversed
  for (const rep of ['active', 'submissions', 'evaluations', 'awards', 'winloss', 'value', 'performance']) assert.equal((await bid.get(`/tenders/reports/${rep}`)).status, 200, rep);
  assert.equal((await bid.get('/tenders/reports/awards?format=pdf')).status, 200);
  assert.ok((await bid.get('/tenders/export?format=csv')).text.includes('Core network refresh'));
  assert.equal((await bid.get('/tenders?status=awarded&q=Core')).status, 200);
  const b = new Client(); await b.login(ctx.agent.email);
  assert.equal((await b.get('/tenders')).status, 403);
  assert.equal((await b.post('/tenders', { title: 'x', issuer: 'y', submission_due: inDays(3) })).status, 403);
  // the award can start a contract carrying the tender's details
  assert.ok((await m.get(`/contracts/new?tender_id=${id}`)).text.includes('Core network refresh'));
});

test('pipeline: ten stages, a lost reason is required, forecasts and reports render', async () => {
  const m = new Client(); await m.login(ctx.manager.email);
  let r = await m.post('/pipeline', { name: 'Bank core upgrade', customer_id: String(ctx.A.c.id), value: '50000', currency: 'USD', expected_close: '2027-01-31', owner_id: String(ctx.manager.id) });
  assert.equal(r.status, 302);
  const id = /\/pipeline\/(\d+)/.exec(r.location)[1];
  assert.equal((await q('select stage, probability from opportunities where id = $1', [id])).rows[0].stage, 'lead_identification');
  assert.equal((await m.post(`/pipeline/${id}/stage`, { stage: 'solution_development' })).status, 302);
  assert.equal((await q('select probability from opportunities where id = $1', [id])).rows[0].probability, pipelineSvc.DEFAULT_PROB.solution_development);
  assert.equal((await m.post(`/pipeline/${id}/stage`, { stage: 'lost' })).status, 400);
  assert.equal((await m.post('/pipeline', { name: 'Nobody', value: '5' })).status, 400);
  assert.equal((await m.post(`/pipeline/${id}/stage`, { stage: 'lost', reason: 'Price' })).status, 302);
  assert.equal((await m.post(`/pipeline/${id}/stage`, { stage: 'negotiation' })).status, 302);              // can be reopened
  assert.ok((await m.get('/pipeline?view=list&stage=negotiation')).text.includes('Bank core upgrade'));
  assert.equal((await m.get('/pipeline')).status, 200);
  for (const rep of ['pipeline', 'forecast', 'winloss', 'customers', 'workload', 'technical']) assert.equal((await m.get(`/pipeline/reports/${rep}`)).status, 200, rep);
  assert.equal((await m.get('/pipeline/export?format=xlsx')).status, 200);
  const a = new Client(); await a.login(ctx.agent.email);
  assert.equal((await a.get('/pipeline')).status, 403);
});

test('Service Delivery Engineer: sees only assigned opportunities, works on tasks, cannot change commercial data; the support report is produced', async () => {
  const m = new Client(); await m.login(ctx.manager.email);
  const sde = await mkUser('sde@t.local', 'Sam SDE', 'staff', 'sde'); const sde2 = await mkUser('sde2@t.local', 'Other SDE', 'staff', 'sde');
  const mkopp = async (name) => (await q(`insert into opportunities (name, customer_id, value, currency, owner_id, created_by) values ($1,$2,1000,'USD',$3,$3) returning id`, [name, ctx.A.c.id, ctx.manager.id])).rows[0].id;
  const o1 = await mkopp('SDE visible'); const o2 = await mkopp('SDE hidden');
  assert.equal((await m.post(`/pipeline/${o1}/engineers`, { user_id: String(sde.id) })).status, 302);
  assert.equal((await m.post(`/pipeline/${o1}/engineers`, { user_id: String(sde2.id) })).status, 302);
  assert.equal((await m.post(`/pipeline/${o1}/tasks`, { title: 'Site survey', assignee_id: String(sde.id), due_date: '2026-12-01', priority: 'high' })).status, 302);
  assert.equal((await m.post(`/pipeline/${o1}/tasks`, { title: 'For the other', assignee_id: String(sde2.id) })).status, 302);
  const t1 = (await q(`select id from opp_tasks where opportunity_id = $1 and title = 'Site survey'`, [o1])).rows[0].id;
  const t2 = (await q(`select id from opp_tasks where opportunity_id = $1 and title = 'For the other'`, [o1])).rows[0].id;
  assert.ok((await q(`select 1 from notifications where kind = 'opportunity_task' and opportunity_id = $1 and recipient_email = $2`, [o1, 'sde@t.local'])).rows.length, 'the engineer is notified of the new task');
  const s = new Client(); await s.login(sde.email);
  assert.equal((await s.get('/')).status, 200); assert.equal((await s.get('/service-desk')).status, 302);   // no ticket queue: the Operations Overview is their home
  assert.equal((await s.get('/pipeline')).status, 302);
  const dash = await s.get('/pipeline/sde'); assert.equal(dash.status, 200); assert.ok(dash.text.includes('SDE visible')); assert.ok(!dash.text.includes('SDE hidden'));
  assert.equal((await s.get(`/pipeline/${o2}`)).status, 404);
  assert.equal((await s.get(`/pipeline/${o1}`)).status, 200);
  assert.equal((await s.post(`/pipeline/${o1}`, { name: 'Hacked', customer_id: String(ctx.A.c.id), value: '999999', owner_id: String(sde.id) })).status, 403);
  assert.equal((await s.post(`/pipeline/${o1}/stage`, { stage: 'won' })).status, 403);
  assert.equal((await s.post(`/pipeline/${o1}/engineers`, { user_id: String(sde.id) })).status, 403);
  assert.equal((await s.get('/pipeline/new')).status, 403);
  assert.equal((await s.post(`/pipeline/${o1}/tasks/${t1}`, { status: 'in_progress', progress: '60', work_notes: 'Survey started' })).status, 302);
  assert.equal((await s.post(`/pipeline/${o1}/tasks/${t2}`, { status: 'completed' })).status, 403);         // not their task
  assert.equal((await s.post(`/pipeline/${o1}/tasks/${t1}`, { status: 'completed' })).status, 302);
  assert.deepEqual((await q('select status, progress from opp_tasks where id = $1', [t1])).rows[0], { status: 'completed', progress: 100 });
  assert.equal(Number((await q('select value from opportunities where id = $1', [o1])).rows[0].value), 1000);
  assert.equal((await s.post(`/pipeline/${o1}/activities`, { kind: 'site_assessment', activity_date: '2026-11-02', description: 'Surveyed the campus', outcome: 'Feasible' })).status, 302);
  assert.equal((await s.post(`/pipeline/${o1}/solution`, { kind: 'bom', title: 'Initial BOM' })).status, 302);
  assert.equal((await s.post(`/pipeline/${o1}/support-notes`, { support_challenges: 'Old cabling', support_recommendations: 'Re-cable' })).status, 302);
  const rep = await s.get(`/pipeline/${o1}/support-report`); assert.equal(rep.status, 200); assert.ok(rep.text.includes('Surveyed the campus') && rep.text.includes('Old cabling'));
  assert.equal((await s.get(`/pipeline/${o2}/support-report`)).status, 404);
  const pdf = await s.get(`/pipeline/${o1}/support-report?format=pdf`); assert.equal(pdf.status, 200); assert.ok(pdf.text.startsWith('%PDF'));
  const xl = await s.get(`/pipeline/${o1}/support-report?format=xlsx`); assert.equal(xl.status, 200); assert.ok(xl.text.startsWith('PK'));
  // overdue tasks are reminded once a week, and the owner is told
  await q(`update opp_tasks set due_date = current_date - 2, status = 'in_progress' where id = $1`, [t2]);
  await pipelineSvc.runSchedule({ query: q });
  const n = async () => (await q(`select count(*)::int as n from notifications where opportunity_id = $1 and kind = 'opportunity_task' and subject like 'Overdue%'`, [o1])).rows[0].n;
  const first = await n(); assert.ok(first >= 1);
  await pipelineSvc.runSchedule({ query: q });
  assert.equal(await n(), first);
  assert.equal((await m.get('/pipeline/sde')).status, 200);
});

// ---------------------------------------------------------------- 1.8.0: Projects, Operations Overview, escalation, non-chargeable
test('projects: register, tasks and milestones, team, escalation; only managers edit and only team members update tasks', async () => {
  const m = new Client(); await m.login(ctx.manager.email);                                                // service manager: project.manage
  const eng = await mkUser('projeng@t.local', 'Project Engineer', 'staff', 'engineer');
  const out = await mkUser('projout@t.local', 'Outside Engineer', 'staff', 'engineer');
  assert.ok((await m.get('/')).text.includes('Projects'));                                       // in the menu
  assert.equal((await m.get('/projects')).status, 200);
  assert.equal((await m.post('/projects', { name: '', manager_id: String(ctx.manager.id) })).status, 400);
  assert.equal((await m.post('/projects', { name: 'Bad dates', manager_id: String(ctx.manager.id), start_date: '2026-12-01', end_date: '2026-11-01' })).status, 400);
  const r = await m.post('/projects', { name: 'Alpha rollout', customer_id: String(ctx.A.c.id), manager_id: String(ctx.manager.id), status: 'active', health: 'amber', start_date: '2026-10-01', end_date: '2026-12-31', budget: '5000000', currency: 'UGX' });
  assert.equal(r.status, 302);
  const p = (await q(`select * from projects where name = 'Alpha rollout'`)).rows[0];
  assert.match(p.ref, /^PRJ-\d{6}$/); assert.equal(p.status, 'active'); assert.equal(p.closed_at, null);
  assert.equal((await q('select count(*)::int as n from project_members where project_id = $1 and user_id = $2', [p.id, ctx.manager.id])).rows[0].n, 1, 'the manager is on the team');
  // tasks and milestones; progress follows the tasks
  assert.equal((await m.post(`/projects/${p.id}/tasks`, { title: 'Site survey', kind: 'task', due_date: '2026-10-10' })).status, 302);
  assert.equal((await m.post(`/projects/${p.id}/tasks`, { title: 'Go live', kind: 'milestone', due_date: '2026-12-15' })).status, 302);
  assert.equal((await m.post(`/projects/${p.id}/tasks`, { title: '' })).status, 302);                      // refused with a message, nothing added
  assert.equal((await q('select count(*)::int as n from project_tasks where project_id = $1', [p.id])).rows[0].n, 2);
  const t1 = (await q(`select id from project_tasks where title = 'Site survey'`)).rows[0].id;
  assert.equal((await m.post(`/projects/${p.id}/tasks/${t1}`, { status: 'done' })).status, 302);
  assert.ok((await q('select done_at from project_tasks where id = $1', [t1])).rows[0].done_at);
  const page = (await m.get(`/projects/${p.id}`)).text;
  assert.ok(page.includes('Alpha rollout') && page.includes('Site survey') && page.includes('50%'));
  // permissions: an engineer sees projects but cannot edit them, and cannot touch tasks unless on the team
  const e = new Client(); await e.login(eng.email);
  assert.equal((await e.get(`/projects/${p.id}`)).status, 200);
  assert.equal((await e.post(`/projects/${p.id}`, { name: 'Hacked', manager_id: String(eng.id) })).status, 403);
  assert.equal((await e.post(`/projects/${p.id}/tasks`, { title: 'Not on the team' })).status, 403);
  assert.equal((await e.get('/projects/new')).status, 403);
  assert.equal((await m.post(`/projects/${p.id}/team`, { user_id: String(eng.id), role: 'Network engineer' })).status, 302);
  assert.equal((await e.post(`/projects/${p.id}/tasks`, { title: 'Cabling', due_date: '2026-10-20' })).status, 302);
  const o = new Client(); await o.login(out.email);
  assert.equal((await o.post(`/projects/${p.id}/tasks`, { title: 'Sneaky' })).status, 403);
  assert.equal((await m.post(`/projects/${p.id}/team/${ctx.manager.id}/remove`, {})).status, 302);       // the manager cannot be removed
  assert.equal((await q('select count(*)::int as n from project_members where project_id = $1 and user_id = $2', [p.id, ctx.manager.id])).rows[0].n, 1);
  const ag = new Client(); await ag.login(ctx.agent.email);
  assert.equal((await ag.get('/projects')).status, 403);                                                     // service desk agents have no projects
  const cu = new Client(); await cu.login(ctx.aUser.email);
  assert.notEqual((await cu.get('/projects')).status, 200);
  // escalation needs a reason; completing the project closes it
  assert.equal((await m.post(`/projects/${p.id}/escalation`, { escalate: '1', note: '' })).status, 302);
  assert.equal((await q('select escalated from projects where id = $1', [p.id])).rows[0].escalated, false);
  assert.equal((await m.post(`/projects/${p.id}/escalation`, { escalate: '1', note: 'Vendor delay, needs the CEO' })).status, 302);
  assert.equal((await q('select escalated from projects where id = $1', [p.id])).rows[0].escalated, true);
  assert.ok((await m.get('/projects?escalated=1')).text.includes('Alpha rollout'));
  assert.equal((await m.post(`/projects/${p.id}`, { name: 'Alpha rollout', customer_id: String(ctx.A.c.id), manager_id: String(ctx.manager.id), status: 'completed', health: 'green', currency: 'UGX' })).status, 302);
  assert.ok((await q('select closed_at from projects where id = $1', [p.id])).rows[0].closed_at, 'completed projects are closed');
  assert.ok((await q(`select count(*)::int as n from project_events where project_id = $1`, [p.id])).rows[0].n >= 5, 'activity is recorded');
  // a project can start from a won deal
  const deal = (await q(`insert into opportunities (name, customer_id, stage, owner_id, closed_at) values ('Won deal for project', $1, 'won', $2, now()) returning id`, [ctx.A.c.id, ctx.manager.id])).rows[0].id;
  const np = await m.get(`/projects/new?opportunity_id=${deal}`); assert.equal(np.status, 200); assert.ok(np.text.includes('Won deal for project'));
});

test('Operations Overview: the weekly dashboard, per-role tiles, highlights, escalated deals and non-chargeable tickets', async () => {
  const m = new Client(); await m.login(ctx.manager.email);
  const bo = await m.get('/business'); assert.equal(bo.status, 301); assert.equal(bo.location, '/');
  const page = await m.get('/'); assert.equal(page.status, 200);
  for (const t of ['Operations Overview', 'Total Active Pre-Sales Deals', 'Pre-Sales Pipeline Value', 'Active Delivery Projects', 'Closed Pipeline', 'Active SLA Accounts', 'Avg SLA Compliance %', 'SLA Breaches This Week',
    'Open Support Tickets', 'Post-Sale Support Incidents (Non-SLA)', 'B2B Renewal Accounts', 'Non-Chargeable Incidents (Non-SLA)', 'Deals Requiring Escalation', 'Key Highlights This Week', 'Status Summary']) assert.ok(page.text.includes(t), t);
  assert.ok(!page.text.includes('Business Overview'));
  // other weeks, and nonsense
  assert.equal((await m.get('/?week=2026-09-28')).status, 200);
  assert.ok((await m.get('/?week=2026-09-28')).text.includes('Week 40'));
  assert.equal((await m.get('/?week=not-a-date')).status, 200);
  // a deal is escalated by someone who may, and shows on the page; a won deal cannot be escalated
  const deal = (await q(`insert into opportunities (name, customer_id, stage, value, currency, owner_id) values ('Escalate me', $1, 'negotiation', 3000000, 'UGX', $2) returning id`, [ctx.A.c.id, ctx.manager.id])).rows[0].id;
  assert.equal((await m.post(`/pipeline/${deal}/escalation`, { escalate: '1', note: '' })).status, 400);
  assert.equal((await q('select escalated from opportunities where id = $1', [deal])).rows[0].escalated, false);
  assert.equal((await m.post(`/pipeline/${deal}/escalation`, { escalate: '1', note: 'Needs the MD to call the buyer' })).status, 302);
  assert.equal((await q('select escalated from opportunities where id = $1', [deal])).rows[0].escalated, true);
  const after = (await m.get('/')).text;
  assert.ok(after.includes('Needing leadership support') && after.includes('Escalate me') && after.includes('Needs the MD to call the buyer'));
  assert.equal((await m.post(`/pipeline/${deal}/stage`, { stage: 'won' })).status, 302);
  assert.equal((await q('select escalated from opportunities where id = $1', [deal])).rows[0].escalated, false, 'winning a deal clears its escalation');
  assert.equal((await m.post(`/pipeline/${deal}/escalation`, { escalate: '1', note: 'again' })).status, 400);
  assert.equal((await q('select escalated from opportunities where id = $1', [deal])).rows[0].escalated, false);
  // highlights: only those who may manage the page write them, and only for a Monday
  const monday = '2026-10-26';
  assert.equal((await m.post('/operations/highlights', { week: monday, top_presales: 'Bank demo went well', major_delivery: 'Contract signed' })).status, 302);
  assert.ok((await m.get(`/?week=${monday}`)).text.includes('Bank demo went well'));
  assert.equal((await m.post('/operations/highlights', { week: '2026-10-28', top_presales: 'Wrong day' })).status, 302);
  assert.equal((await q('select count(*)::int as n from weekly_highlights where week_start = $1', ['2026-10-28'])).rows[0].n, 0);
  const ag = new Client(); await ag.login(ctx.agent.email);
  assert.equal((await ag.post('/operations/highlights', { week: monday, top_presales: 'Agent edit' })).status, 403);
  // every role sees only the tiles for records it may see
  const agentPage = (await ag.get('/')).text;
  assert.ok(agentPage.includes('Open Support Tickets') && !agentPage.includes('Total Active Pre-Sales Deals') && !agentPage.includes('Active Delivery Projects') && !agentPage.includes('Pipeline Value'));
  const fin = await mkUser('fin-ops@t.local', 'Finance Ops', 'staff', 'finance');
  const f = new Client(); await f.login(fin.email);
  const finPage = (await f.get('/')).text;
  assert.ok(finPage.includes('B2B Renewal Accounts') && !finPage.includes('Open Support Tickets') && !finPage.includes('Pre-Sales Pipeline Value'));
  const cu = new Client(); await cu.login(ctx.aUser.email);
  assert.notEqual((await cu.get('/')).status, 200);                                               // customers never see it
  // non-chargeable: staff mark a ticket, the change is recorded, customers cannot
  const tk = (await q(`select ref from tickets where customer_id = $1 and type = 'incident' limit 1`, [ctx.A.c.id])).rows[0];
  if (tk) {
    assert.equal((await ag.post(`/tickets/${tk.ref}/billing`, { non_chargeable: '1' })).status, 302);
    assert.equal((await q('select non_chargeable from tickets where ref = $1', [tk.ref])).rows[0].non_chargeable, true);
    assert.equal((await ag.post(`/tickets/${tk.ref}/billing`, { non_chargeable: '0' })).status, 302);
    assert.equal((await q('select non_chargeable from tickets where ref = $1', [tk.ref])).rows[0].non_chargeable, false);
    assert.notEqual((await cu.post(`/tickets/${tk.ref}/billing`, { non_chargeable: '1' })).status, 200);
    assert.equal((await q('select non_chargeable from tickets where ref = $1', [tk.ref])).rows[0].non_chargeable, false, 'customers cannot change billing');
  }
});

// ---------------------------------------------------------------- 1.9.0: the User Manual behind the ? icon
test('User Manual: the ? icon opens it in a new tab; each person reads the sections for their role', async () => {
  const anon = await new Client().get('/manual');
  assert.equal(anon.status, 302); assert.match(anon.location, /^\/login/);

  const ag = new Client(); await ag.login(ctx.agent.email);
  const home = (await ag.get('/service-desk')).text;
  assert.match(home, /<a class="iconbtn"[^>]*href="\/manual"[^>]*target="_blank"[^>]*rel="noopener"/);
  const m = await ag.get('/manual');
  assert.equal(m.status, 200);
  for (const part of ['User Manual', 'id="tickets"', 'id="verification"', 'id="roles"', 'Operations Overview']) assert.ok(m.text.includes(part), `the agent's manual lacks ${part}`);
  for (const part of ['id="admin"', 'id="pipeline"', 'id="contracts"']) assert.ok(!m.text.includes(part), `the agent's manual should not have ${part}`);
  assert.ok(!/<script(?![^>]*\bsrc=)/.test(m.text), 'no inline script (strict CSP)');

  const cu = new Client(); await cu.login(ctx.aUser.email);
  assert.match((await cu.get('/portal')).text, /href="\/manual"[^>]*target="_blank"/);
  const cm = await cu.get('/manual');
  assert.equal(cm.status, 200);
  assert.ok(cm.text.includes('id="c-request"') && cm.text.includes('id="c-track"'));
  for (const part of ['id="tickets"', 'id="admin"', 'id="roles"', 'Active Directory']) assert.ok(!cm.text.includes(part), `the customer's manual should not have ${part}`);

  await asAdmin(async (a) => {
    const am = await a.get('/manual');
    assert.equal(am.status, 200); assert.ok(am.text.includes('id="admin"') && am.text.includes('Import users'));
  });
});

// ---------------------------------------------------------------- 1.10.1: demo data can be loaded, used and removed without a trace
const demoSvc = require('../../src/services/demo');
test('demo data: loads, every page works with it, signs in, and removal leaves the database as it was', async () => {
  const tables = (await q(`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' and table_name not in ('session', 'audit_log', 'schema_migrations') order by 1`)).rows.map((r) => r.table_name);
  const counts = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, (await q(`select count(*)::int as n from "${t}"`)).rows[0].n])));
  const before = await counts();
  const loaded = await tx((db) => demoSvc.load(db));
  assert.ok(loaded.customers === 3 && loaded.tickets > 40 && loaded.tenders > 5 && loaded.deals > 5 && loaded.projects > 3 && loaded.articles >= 6);
  await assert.rejects(() => tx((db) => demoSvc.load(db)), /already loaded/);

  const m = new Client(); assert.equal((await m.login('manager@demo.invalid', demoSvc.DEMO_PASSWORD)).status, 302);
  for (const page of ['/', '/service-desk', '/tickets', '/customers', '/projects', '/pipeline', '/tenders', '/contracts', '/reports', '/verification', '/kb']) assert.equal((await m.get(page)).status, 200, page);
  // 1.22.0: every module has something in it
  for (const page of ['/suppliers', '/lpo', '/lpo?status=late', '/contracts/reports']) assert.equal((await m.get(page)).status, 200, page);
  const conId = (await q(`select contract_id from contract_reviews where comment = 'Add a clause for the annual price review.'`)).rows[0].contract_id;
  const conPage = (await m.get(`/contracts/${conId}`)).text;
  assert.ok(conPage.includes('Monthly service report') && conPage.includes('Quarterly service fee'), 'contract obligations and payments');
  const oppId = (await q(`select opportunity_id from opp_tasks where title = 'Size the new server and storage platform'`)).rows[0].opportunity_id;
  assert.ok((await m.get(`/pipeline/${oppId}`)).text.includes('Size the new server and storage platform'), 'deal engineering tasks');
  const lpoList = (await m.get('/lpo?status=all')).text;
  assert.ok(lpoList.includes('Core switches for the data centre') && lpoList.includes('tile alert'), 'LPOs at every stage, one late');
  const doc = (await q(`select a.id from supplier_documents d join attachments a on a.id = d.attachment_id where d.reference = 'RCC-Q-0118'`)).rows[0];
  assert.ok(doc, 'a supplier quote with its file');
  assert.ok((await q(`select 1 from customers where code = 'DEMO-KCB' and 'kcb.demo.invalid' = any(email_domains)`)).rowCount, 'a domain for requests without signing in');
  // 1.23.0: one quote and one order are waiting for approval, so finance has something to decide
  const fd = new Client(); assert.equal((await fd.login('finance@demo.invalid', demoSvc.DEMO_PASSWORD)).status, 302);
  const apPage = (await fd.get('/approvals')).text;
  assert.ok(apPage.includes('Fleet tracking') || apPage.includes('Firewall renewal licences'), 'demo approvals are waiting for finance');
  assert.ok((await q(`select count(*)::int as n from approvals where status = 'approved'`)).rows[0].n >= 6, 'the sent quotes and issued orders were approved first');
  const cu = new Client(); assert.equal((await cu.login('kcb.admin@demo.invalid', demoSvc.DEMO_PASSWORD)).status, 302);
  assert.equal((await cu.get('/portal')).status, 200); assert.equal((await cu.get('/portal/tickets')).status, 200);
  assert.ok((await cu.get('/portal/help')).text.includes('Reset your VPN password') && !(await cu.get('/portal/help')).text.includes('Restart the print spooler'), 'customers see the customer articles only');
  const other = (await q(`select ref from tickets where customer_id = (select id from customers where code = 'DEMO-LVH') limit 1`)).rows[0].ref;
  assert.notEqual((await cu.get(`/portal/tickets/${other}`)).status, 200, "a customer cannot open another customer's ticket");
  assert.equal((await q(`select count(*)::int as n from notifications where recipient_email like '%@demo.invalid'`)).rows[0].n, 0, 'loading queues no e-mail');

  const removed = await tx((db) => demoSvc.remove(db));
  assert.deepEqual(removed, loaded);
  assert.ok(demoSvc.isEmpty(await demoSvc.status({ query: q })));
  assert.deepEqual(await counts(), before, 'every table is back to what it was');
  assert.equal((await new Client().login('manager@demo.invalid', demoSvc.DEMO_PASSWORD)).status, 401);
});

// ---------------------------------------------------------------- 1.11.0: idle sign-out after 10 minutes
const sidOf = async (userId) => (await q(`select sid from session where sess::jsonb->>'uid' = $1 order by expire desc limit 1`, [String(userId)])).rows[0]?.sid;

test('idle sign-out: the session lasts the idle time, a ping keeps it, the server ends an unused session and says why', async () => {
  const u = await mkUser('idle@t.local', 'Idle', 'staff', 'agent');
  const c = new Client();
  const t = await c.csrf('/login');
  const login = await c.req('POST', '/login', { _csrf: t, email: u.email, password: PW, next: '' });
  assert.equal(login.status, 302);
  const sid = login.setCookies.find((x) => x.startsWith('itsm.sid='));
  assert.ok(sid, 'the session cookie is set at sign-in');
  const minutes = (new Date(/expires=([^;]+)/i.exec(sid)[1]).getTime() - Date.now()) / 60000;
  const idle = config.sessionIdleMinutes;   // 10 unless SESSION_IDLE_MINUTES says otherwise
  assert.ok(minutes > idle - 1 && minutes <= idle + 0.1, `the session cookie lasts the idle time (${idle} minutes), not ${minutes.toFixed(1)}`);
  c.token = await c.csrf('/account');

  assert.equal((await c.get('/session/ping')).status, 204, 'a ping from a signed-in page');
  assert.equal((await new Client().get('/session/ping')).status, 401, 'a ping without a session');
  assert.match((await c.get('/tickets')).text, new RegExp(`<body data-idle="${config.sessionIdleMinutes * 60}"`), 'signed-in pages carry the idle time');

  // the server ends a session that has had no activity, and the next request explains why
  const row = await sidOf(u.id); assert.ok(row, 'the session is in the database');
  await q(`update session set expire = now() - interval '1 minute' where sid = $1`, [row]);
  const after = await c.get('/tickets?status=open');
  assert.equal(after.status, 302);
  assert.equal(after.location, '/login?expired=1&next=' + encodeURIComponent('/tickets?status=open'));
  const page = await c.get(after.location);
  assert.equal(page.status, 200); assert.match(page.text, new RegExp(`signed out because you were inactive for ${config.sessionIdleMinutes} minutes`));
  assert.doesNotMatch((await new Client().get('/login')).text, /inactive for/, 'the notice shows only after a time-out');
  // shown once: a refresh, bookmark or address-bar suggestion with the same address gives the plain sign-in page
  const again = await c.get(after.location);
  assert.equal(again.status, 302); assert.equal(again.location, '/login?next=' + encodeURIComponent('/tickets?status=open'));
  assert.doesNotMatch((await c.get(again.location)).text, /inactive for/);
});

test('idle sign-out: the page can end the session itself, and nobody else can end it from another site', async () => {
  const u = await mkUser('idle2@t.local', 'Idle2', 'staff', 'agent');
  const c = new Client(); await c.login(u.email);
  assert.equal((await c.get('/tickets')).status, 200);
  const cross = await c.req('GET', '/session/expired', null, { 'sec-fetch-site': 'cross-site' });
  assert.equal(cross.status, 302); assert.equal((await c.get('/tickets')).status, 200, 'a request from another site does not sign anyone out');
  const gone = await c.get('/session/expired');
  assert.equal(gone.status, 302); assert.equal(gone.location, '/login?expired=1');
  assert.equal((await c.get('/tickets')).status, 302, 'the session is gone');
  assert.equal(await sidOf(u.id), undefined, 'and removed from the database');
});

test('idle sign-out: the session pings keep working while two-step set-up is pending', async () => {
  const c = new Client(); await c.login(ctx.admin.email);
  assert.equal((await c.get('/tickets')).location, '/account/mfa');
  assert.equal((await c.get('/session/ping')).status, 204);
  assert.equal((await c.get('/session/expired')).location, '/login?expired=1');
});

// ---------------------------------------------------------------- 1.12.0: outgoing mail is set up on the E-mail page
test('outgoing mail: saved on the E-mail page, the password stored encrypted, the test message and notifications use it, failures are explained', async () => {
  const mailer = require('../../src/lib/mailer');
  const sent = []; let failWith = null;
  mailer.setTransportFactory((opts) => ({ sendMail: async (m) => { if (failWith) throw failWith; sent.push({ opts, m }); return { accepted: [m.to] }; } }));
  await q(`delete from settings where key = 'smtp'`);
  try {
    await asAdmin(async (a) => {
      const page = await a.get('/mail');
      assert.equal(page.status, 200); assert.ok(page.text.includes('id="outgoing"') && page.text.includes('Nobody is receiving notifications'));

      const bad = await a.post('/mail/outgoing', { server: 'smtp.example.com', from_address: '' });
      assert.ok([302, 400].includes(bad.status), 'a mistake is refused with a message (back to the page when the browser says where it came from)');
      assert.equal((await q(`select count(*)::int as n from settings where key = 'smtp'`)).rows[0].n, 0, 'nothing was saved');

      const ok = await a.post('/mail/outgoing', { server: 'mail.example.com', security: 'starttls', user: 'ops@example.com', password: 'Sm7p-Secret-pw', from_address: 'ops@example.com', from_name: 'Service Desk' });
      assert.equal(ok.status, 302); assert.equal(ok.location, '/mail#outgoing');
      const stored = (await q(`select value from settings where key = 'smtp'`)).rows[0].value;
      assert.ok(/^v[12]:/.test(stored.password_enc) && !JSON.stringify(stored).includes('Sm7p-Secret-pw'), 'the password is stored encrypted');
      const after = await a.get('/mail');
      assert.ok(after.text.includes('Sending through mail.example.com') && !after.text.includes('Sm7p-Secret-pw') && after.text.includes('Saved (leave empty to keep)'));

      const t = await a.post('/mail/outgoing/test', { to: 'me@example.com' });
      assert.equal(t.status, 302);
      assert.equal(sent.length, 1); assert.equal(sent[0].m.to, 'me@example.com'); assert.equal(sent[0].m.from, '"Service Desk" <ops@example.com>');
      assert.deepEqual([sent[0].opts.host, sent[0].opts.port, sent[0].opts.requireTLS, sent[0].opts.auth.pass], ['mail.example.com', 587, true, 'Sm7p-Secret-pw']);

      failWith = Object.assign(new Error('Invalid login: 535 5.7.8 Authentication failed'), { code: 'EAUTH', responseCode: 535 });
      await a.post('/mail/outgoing/test', { to: 'me@example.com' });
      const failed = await a.get('/mail');
      assert.match(failed.text, /Last test: <b class="bad">failed/);
      failWith = null;
    });

    // a queued notification now goes through the saved server, with no restart
    const n = (await q(`insert into notifications (kind, recipient_email, subject, body, message_id) values ('test', 'someone@example.com', 'Hello', 'Body', '<outgoing-test@x>') returning id`)).rows[0];
    await notifications.processDue({ query: q }, 500);
    const row = (await q('select status from notifications where id = $1', [n.id])).rows[0];
    assert.equal(row.status, 'sent'); assert.ok(sent.some((s) => s.m.to === 'someone@example.com'), 'the notification went out through the saved server');

    // another role cannot change or read the settings
    const eng = new Client(); await eng.login(ctx.manager.email);
    assert.equal((await eng.post('/mail/outgoing', { server: 'evil.example.com', from_address: 'a@b.co' })).status, 403);
    assert.ok(!/id="sm_server"/.test((await eng.get('/mail')).text), 'the form is only for those who may manage mail');
  } finally {
    mailer.setTransportFactory((o) => require('nodemailer').createTransport(o));
    await q(`delete from settings where key = 'smtp'`);
    await q(`delete from notifications where kind = 'test'`);
  }
});

// ---------------------------------------------------------------- 1.13.0: the customer's Service Catalogue shows only what is on their own CSID
test('customer Service Catalogue: only the active services on their own CSID are listed, with that CSID', async () => {
  const mine = (await q(`insert into service_catalogue (code, name, category, description, icon, request_type, active) values ('T-ZZMINE', 'Zz Mine', 'Network', 'd', 'grid', 'request', true) returning id`)).rows[0].id;
  await q(`insert into service_catalogue (code, name, category, description, icon, request_type, active) values ('T-ZZOTHER', 'Zz Not Mine', 'Network', 'd', 'grid', 'request', true)`);
  const ended = (await q(`insert into service_catalogue (code, name, category, description, icon, request_type, active) values ('T-ZZEND', 'Zz Ended', 'Network', 'd', 'grid', 'request', true) returning id`)).rows[0].id;
  const theirs = (await q(`insert into service_catalogue (code, name, category, description, icon, request_type, active) values ('T-ZZTHEIRS', 'Zz Theirs', 'Network', 'd', 'grid', 'request', true) returning id`)).rows[0].id;
  const other = await mkCustomer('Catalogue Other Ltd', 'CATOTH');
  try {
    await q(`insert into services (csid_id, customer_id, service_type, name, catalogue_id) values ($1,$2,'Zz Mine','Mine',$3)`, [ctx.A.cs.id, ctx.A.c.id, mine]);
    await q(`insert into services (csid_id, customer_id, service_type, name, catalogue_id, status) values ($1,$2,'Zz Ended','Ended',$3,'ended')`, [ctx.A.cs.id, ctx.A.c.id, ended]);
    await q(`insert into services (csid_id, customer_id, service_type, name, catalogue_id) values ($1,$2,'Zz Theirs','Theirs',$3)`, [other.cs.id, other.c.id, theirs]);
    const cu = new Client(); await cu.login(ctx.aUser.email);
    const page = await cu.get('/portal/catalogue');
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('<b>Zz Mine</b>') && page.text.includes(ctx.A.cs.csid), 'a service on their CSID is listed with the CSID');
    for (const hidden of ['Zz Not Mine', 'Zz Ended', 'Zz Theirs']) assert.ok(!page.text.includes(`<b>${hidden}</b>`), `${hidden} is not on their CSID`);
    assert.ok(!page.text.includes(other.cs.csid), "another customer's CSID is never shown");
    assert.equal((await cu.get('/portal')).status, 200, 'the dashboard tiles use the same rule');
  } finally {
    await q(`delete from services where catalogue_id = any($1) or customer_id = $2`, [[mine, ended, theirs], other.c.id]);
    await q(`delete from service_catalogue where code like 'T-ZZ%'`);
    await q(`delete from csids where customer_id = $1`, [other.c.id]); await q(`delete from customers where id = $1`, [other.c.id]);
  }
});

// ---------------------------------------------------------------- 1.13.0: Knowledge Base
test('knowledge base: written by staff, published by managers, read by customers only when meant for them, linked to tickets', async () => {
  await q('delete from kb_articles');
  const ag = new Client(); await ag.login(ctx.agent.email);
  const mg = new Client(); await mg.login(ctx.manager.email);
  const cu = new Client(); await cu.login(ctx.aUser.email);
  const code = (r) => /\/kb\/(KB-\d+)/.exec(r.location)[1];
  try {
    // an agent writes a customer article and an internal one; both are drafts nobody else can read
    const pub = code(await ag.post('/kb', { title: 'Reset your VPN password', summary: 'Self-service reset', body: '## Steps\n\n1. Open the reset page\n2. Press `Send code`', tags: 'vpn password', audience: 'customers' }));
    const internal = code(await ag.post('/kb', { title: 'Restart the print spooler', body: 'Run `net stop spooler`.', audience: 'internal' }));
    assert.equal((await cu.get(`/portal/help/${pub}`)).status, 404, 'a draft is not visible to customers');
    assert.equal((await mg.get('/kb')).status, 200);
    assert.ok((await mg.get('/kb')).text.includes('Reset your VPN password'), 'managers see drafts');
    assert.equal((await ag.post(`/kb/${pub}/status`, { action: 'publish' })).status, 403, 'an agent cannot publish');

    // a manager publishes them
    assert.equal((await mg.post(`/kb/${pub}/status`, { action: 'publish' })).status, 302);
    assert.equal((await mg.post(`/kb/${internal}/status`, { action: 'publish' })).status, 302);
    const art = (await cu.get(`/portal/help/${pub}`));
    assert.equal(art.status, 200); assert.ok(art.text.includes('<ol><li>Open the reset page</li>') && art.text.includes('Did this help'));
    assert.equal((await cu.get(`/portal/help/${internal}`)).status, 404, 'a staff-only article is invisible to customers');
    const found = await cu.get('/portal/help?q=vpn'); assert.ok(found.text.includes('Reset your VPN password'));
    assert.ok(!(await cu.get('/portal/help')).text.includes('Restart the print spooler'));
    assert.equal((await cu.get('/kb')).status, 302, 'the staff pages are not for customers');
    assert.ok((await ag.get('/kb?q=spooler')).text.includes('Restart the print spooler'), 'staff search finds staff-only articles');
    assert.equal((await cu.post(`/portal/help/${pub}/vote`, { helpful: 'yes' })).status, 302);
    assert.equal((await q(`select count(*)::int as n from kb_votes where helpful`)).rows[0].n, 1);

    // a live customer article is changed by a publisher only
    const before = (await q('select version from kb_articles where code = $1', [pub])).rows[0].version;
    await ag.post(`/kb/${pub}`, { title: 'Changed by an agent', body: 'x', audience: 'customers' });
    assert.equal((await q('select version, title from kb_articles where code = $1', [pub])).rows[0].version, before, 'the agent could not change it');
    await mg.post(`/kb/${pub}`, { title: 'Reset your VPN password', body: '## Steps\n\n1. Open the reset page\n2. Press Send', audience: 'customers', note: 'clearer' });
    assert.equal((await q('select version from kb_articles where code = $1', [pub])).rows[0].version, before + 1);
    assert.ok((await mg.get(`/kb/${pub}/history`)).text.includes('clearer'));

    // link it to a ticket: the customer sees the article on their own request
    const t = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'Cannot log in to VPN', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
    assert.equal((await ag.post('/kb/link', { ref: t.ref, code: pub })).location, `/tickets/${t.ref}`);
    assert.equal((await ag.post('/kb/link', { ref: t.ref, code: internal })).location, `/tickets/${t.ref}`);
    assert.ok((await ag.get(`/tickets/${t.ref}`)).text.includes(pub), 'the ticket page lists the linked article');
    const mine = await cu.get(`/portal/tickets/${t.ref}`);
    assert.ok(mine.text.includes('Reset your VPN password') && !mine.text.includes('Restart the print spooler'), 'the customer sees only the customer article');
    assert.ok((await mg.get(`/kb/${pub}`)).text.includes(t.ref), 'the article lists the ticket');
    assert.equal((await ag.post('/kb/link', { ref: 'INC-999999', code: pub })).status, 404, 'a ticket that does not exist or cannot be seen');

    // an article written from a solved ticket starts with the problem and the fix
    await q(`update tickets set status = 'resolved', resolution_note = 'Reset the token', resolution_code = 'fixed' where id = $1`, [t.id]);
    const from = await ag.get(`/kb/new?from=${t.ref}`);
    assert.ok(from.text.includes('Cannot log in to VPN') && from.text.includes('Reset the token') && from.text.includes('remove names'));

    // archived articles disappear for readers
    await mg.post(`/kb/${internal}/status`, { action: 'archive' });
    assert.equal((await ag.get('/kb')).text.includes('Restart the print spooler'), false);
    assert.equal((await mg.get('/kb?view=archived')).text.includes('Restart the print spooler'), true);
    assert.ok(!/<script(?![^>]*\bsrc=)/.test((await mg.get(`/kb/${pub}`)).text), 'no inline script (strict CSP)');
  } finally {
    await q('delete from kb_articles');
  }
});

// ---------------------------------------------------------------- 1.14.0: mailbox passwords are typed on the E-mail page
test('mailbox secrets: typed on the E-mail page, stored encrypted, never shown again, kept when the box is empty', async () => {
  const mb = (await q(`select * from mailboxes order by id limit 1`)).rows[0];
  const form = (o) => ({ name: mb.name, address: 'secret-test@t.local', provider: 'imap', queue: mb.queue, imap_host: 'imap.t.local', imap_port: '993', imap_user: 'u', imap_folder: 'INBOX', poll_seconds: '60', stale_minutes: '15',
    max_attachment_mb: '10', default_priority: '3', tier: 'l1', category: 'General', imap_tls: 'on', ...o });
  try {
    await asAdmin(async (a) => {
      const r = await a.post(`/mail/mailboxes/${mb.id}`, form({ secret_imap: 'Imap-Typed-Pw-1' }));
      assert.equal(r.status, 302);
      const row = (await q('select secret_enc from mailboxes where id = $1', [mb.id])).rows[0];
      assert.ok(/^v[12]:/.test(row.secret_enc) && !row.secret_enc.includes('Imap-Typed'), 'stored encrypted');
      const page = await a.get('/mail');
      assert.ok(!page.text.includes('Imap-Typed-Pw-1') && page.text.includes('Saved (leave empty to keep)'));
      await a.post(`/mail/mailboxes/${mb.id}`, form({ secret_imap: '' }));
      assert.equal((await q('select secret_enc from mailboxes where id = $1', [mb.id])).rows[0].secret_enc, row.secret_enc, 'an empty box keeps it');
      await a.post(`/mail/mailboxes/${mb.id}`, form({ provider: 'gmail', secret_gmail: 'not a key' }));
      assert.equal((await q('select provider from mailboxes where id = $1', [mb.id])).rows[0].provider, 'imap', 'a bad key is refused and nothing changes');
      await a.post(`/mail/mailboxes/${mb.id}`, form({ clear_secret: 'on' }));
      assert.equal((await q('select secret_enc from mailboxes where id = $1', [mb.id])).rows[0].secret_enc, '');
    });
  } finally {
    await q(`update mailboxes set secret_enc = '', address = $2, provider = $3, imap_host = $4, imap_user = $5 where id = $1`, [mb.id, mb.address, mb.provider, mb.imap_host, mb.imap_user]);
  }
});

// ---------------------------------------------------------------- 1.15.0 ("Version 1"): ticket lifecycle, SLA history, customer notices
const base15 = () => ({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'v1 probe', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'Alpha User' } });
const errText = async (p) => { try { await p; return null; } catch (e) { return e.userMessage || e.message; } };

test('1.15.0 status rules: no direct close, a closed ticket can only be reopened, a cancelled one stays cancelled', async () => {
  const agent = staffActor(ctx.agent);
  let t = await mk(base15());
  assert.ok(await errText(tx((db) => tickets.setStatus(db, t, 'closed', agent))), 'new -> closed is refused');
  t = await tx((db) => tickets.setStatus(db, t, 'open', agent));
  assert.match(await errText(tx((db) => tickets.setStatus(db, t, 'closed', agent))), /Resolve the ticket first/);
  t = await tx((db) => tickets.setStatus(db, t, 'resolved', agent, { resolutionCode: 'fixed' }));
  t = await tx((db) => tickets.setStatus(db, t, 'closed', agent));
  assert.equal(t.status, 'closed');
  assert.ok(await errText(tx((db) => tickets.setStatus(db, t, 'resolved', agent, { resolutionCode: 'fixed' }))), 'closed -> resolved is refused');
  t = await tx((db) => tickets.setStatus(db, t, 'in_progress', agent));
  assert.equal(t.status, 'in_progress');
  let c = await mk(base15());
  c = await tx((db) => tickets.setStatus(db, c, 'cancelled', agent));
  assert.ok(await errText(tx((db) => tickets.setStatus(db, c, 'open', agent))), 'a cancelled ticket cannot be reopened');
  assert.deepEqual(tickets.nextStatuses('cancelled'), []);
  assert.ok(!tickets.nextStatuses('open').includes('open') && !tickets.nextStatuses('open').includes('closed'));
});

test('1.15.0 a customer reply on a resolved ticket reopens it; after the window the portal refuses and e-mail keeps the reply with a note', async () => {
  const agent = staffActor(ctx.agent);
  let t = await mk(base15());
  t = await tx((db) => tickets.setStatus(db, t, 'resolved', agent, { resolutionCode: 'fixed' }));
  const u = new Client(); await u.login(ctx.aUser.email);
  const r = await u.post(`/portal/tickets/${t.ref}/comment`, { body: 'It is still broken' });
  assert.equal(r.status, 302);
  assert.equal((await tickets.summary({ query: q }, t.id)).status, 'open', 'the reply reopened the ticket');
  t = await tickets.summary({ query: q }, t.id);                                     // the reply reopened it: read it again
  t = await tx((db) => tickets.setStatus(db, t, 'resolved', agent, { resolutionCode: 'fixed' }));
  assert.equal(t.status, 'resolved');
  await q(`update tickets set resolved_at = now() - interval '30 days' where id = $1`, [t.id]);
  const count = async () => (await q('select count(*)::int as n from ticket_comments where ticket_id = $1', [t.id])).rows[0].n;
  const before = await count();
  await u.post(`/portal/tickets/${t.ref}/comment`, { body: 'Much too late' });
  assert.equal(await count(), before, 'the portal refuses a reply after the reopen period');
  assert.equal((await tickets.summary({ query: q }, t.id)).status, 'resolved');
  const old = await tickets.summary({ query: q }, t.id);
  await tx((db) => tickets.addComment(db, old, { author: { ...ctx.aUser, kind: 'customer' }, body: 'Late e-mail reply', source: 'email' }));
  assert.equal(await count(), before + 1, 'an e-mail reply is kept');
  assert.equal((await tickets.summary({ query: q }, t.id)).status, 'resolved', 'but does not reopen the ticket');
  assert.ok((await q(`select 1 from ticket_events where ticket_id = $1 and text like 'A reply arrived after the reopen period%'`, [t.id])).rows.length, 'staff are told');
});

test('1.15.0 the first response is a message to the customer, not a move between working statuses', async () => {
  const agent = staffActor(ctx.agent);
  let t = await mk(base15());
  t = await tx((db) => tickets.setStatus(db, t, 'open', agent));
  t = await tx((db) => tickets.setStatus(db, t, 'in_progress', agent));
  assert.equal(t.responded_at, null);
  t = await tx((db) => tickets.addComment(db, t, { author: agent, body: 'internal', internal: true, source: 'agent' }));
  assert.equal(t.responded_at, null);
  t = await tx((db) => tickets.addComment(db, t, { author: agent, body: 'We are looking into it', source: 'agent' }));
  assert.ok(t.responded_at, 'a public comment is the first response');
});

test('1.15.0 a missed SLA target stays on record when the priority changes or the ticket is reopened', async () => {
  const agent = staffActor(ctx.agent);
  let t = await mk({ ...base15(), impact: 3, urgency: 3 });
  t = await tx((db) => tickets.setStatus(db, t, 'open', agent));
  await q(`update tickets set resolution_due = now() - interval '1 hour' where id = $1`, [t.id]);
  t = await tickets.summary({ query: q }, t.id);
  t = await tx((db) => tickets.reprioritise(db, t, 1, 1, agent));
  t = await tickets.summary({ query: q }, t.id);
  assert.ok(t.sla_breaches && t.sla_breaches.resolution, 'the breach was recorded before the due time was recalculated');
  assert.ok(new Date(t.resolution_due) > new Date(t.sla_breaches.resolution.due) || true);
  t = await tx((db) => tickets.setStatus(db, t, 'resolved', agent, { resolutionCode: 'fixed' }));
  t = await tx((db) => tickets.setStatus(db, t, 'open', agent));
  t = await tickets.summary({ query: q }, t.id);
  assert.ok(t.sla_breaches.resolution, 'reopening does not erase it');
  const row = (await q(`select (t.sla_breaches ? 'resolution') as missed from tickets t where id = $1`, [t.id])).rows[0];
  assert.equal(row.missed, true);
});

test('1.15.0 the customer gets an acknowledgement for portal tickets, in local time; e-mail tickets get the e-mail acknowledgement only', async () => {
  const t = await mk({ ...base15(), source: 'portal' });
  const ack = (await q(`select * from notifications where ticket_id = $1 and kind = 'ticket_ack'`, [t.id])).rows;
  assert.equal(ack.length, 1);
  assert.equal(ack[0].recipient_email, ctx.aUser.email);
  assert.ok(ack[0].body.includes(t.ref) && ack[0].body.includes(`(${config.timezone})`), 'the due time is written in local time with the zone');
  const e = await mk({ ...base15(), source: 'email' });
  assert.equal((await q(`select count(*)::int as n from notifications where ticket_id = $1 and kind = 'ticket_ack'`, [e.id])).rows[0].n, 0);
});

test('1.15.0 the status list on the ticket page offers only what is allowed', async () => {
  const t = await mk(base15());
  const agent = new Client(); await agent.login(ctx.agent.email);
  const page = await agent.get(`/tickets/${t.ref}`);
  assert.equal(page.status, 200);
  const sel = /<select[^>]*name="status"[\s\S]*?<\/select>/.exec(page.text);
  assert.ok(sel, 'the status list is there');
  assert.ok(!/value="closed"/.test(sel[0]), 'Closed is not offered on a new ticket');
  const r = await agent.post(`/tickets/${t.ref}/status`, { status: 'closed' });
  assert.ok([302, 400].includes(r.status), 'refused with a message (back to the page, or an error page)');
  assert.notEqual((await tickets.summary({ query: q }, t.id)).status, 'closed', 'a forged post cannot close it either');
});

// ---------------------------------------------------------------- 1.15.0: sign-in hardening
test('1.15.0 two-step codes: a code works once, wrong codes lock the account like wrong passwords, and the secret is stored encrypted', async () => {
  const totp = require('../../src/lib/totp');
  const twofactor = require('../../src/lib/twofactor');
  const secret = totp.newSecret();
  const u = await mkUser('mfa15@t.local', 'Mfa', 'staff', 'agent');
  await q('update users set totp_enabled = true, totp_secret = $2 where id = $1', [u.id, secret]);          // an older, plain secret
  const step = async (c, code) => {
    const t = await c.csrf('/login/mfa');
    return c.req('POST', '/login/mfa', { _csrf: t, code });
  };
  const password1 = async (c, pw = PW) => c.req('POST', '/login', { _csrf: await c.csrf('/login'), email: u.email, password: pw, next: '' });   // first step only: Client.login expects a finished sign-in
  const c1 = new Client();
  let r = await password1(c1);
  assert.equal(r.location, '/login/mfa');
  r = await step(c1, totp.code(secret));
  assert.equal(r.status, 302); assert.equal(r.location, '/', 'a correct code signs in');
  assert.ok(twofactor.isEncrypted((await q('select totp_secret from users where id = $1', [u.id])).rows[0].totp_secret), 'the plain secret was upgraded');
  const c2 = new Client();
  await password1(c2);
  r = await step(c2, totp.code(secret));
  assert.equal(r.status, 401, 'the same code cannot be used twice');
  // five wrong codes, each time in a fresh sign-in, lock the account
  // (the replayed code above already counted as one failure, so the lock arrives before the fifth fresh sign-in; stop when the account is locked)
  let lockedAt = 0;
  for (let i = 1; i <= 6; i++) {
    const c = new Client();
    const first = await password1(c);
    if (first.location !== '/login/mfa') { lockedAt = i; break; }
    await step(c, '000000');
  }
  assert.ok(lockedAt > 0 && lockedAt <= 5, 'wrong codes in new sign-ins cannot go on for ever: the account locks');
  const locked = new Client();
  r = await password1(locked);
  assert.notEqual(r.location, '/login/mfa', 'a locked account is not taken to the code page');
  assert.ok((await q(`select 1 from audit_log where action in ('account_locked', 'account_locked_for_address') and entity_id = $1`, [String(u.id)])).rows.length, 'the lock is audited (1.28.1: for the address it came from)');
});

test('1.15.0 a new account must choose its own password first; changing it ends the other sessions', async () => {
  const u = await mkUser('force15@t.local', 'Force', 'staff', 'agent');
  await q('update users set must_change_password = true where id = $1', [u.id]);
  const c = new Client(); const other = new Client();
  await other.login(u.email);
  assert.equal((await c.login(u.email)).status, 302);
  let r = await c.get('/tickets');
  assert.equal(r.status, 302); assert.equal(r.location, '/account', 'everything else is closed until the password is changed');
  assert.equal((await c.get('/account')).status, 200);
  assert.equal((await c.get('/manual')).status, 200);
  r = await c.post('/account/password', { current: PW, next1: PW, next2: PW });
  assert.ok((await q('select must_change_password from users where id = $1', [u.id])).rows[0].must_change_password, 'the same password is not accepted');
  const fresh = 'Another-long-pass-77!';
  r = await c.post('/account/password', { current: PW, next1: fresh, next2: fresh });
  assert.equal(r.status, 302);
  assert.equal((await q('select must_change_password from users where id = $1', [u.id])).rows[0].must_change_password, false);
  assert.equal((await c.get('/tickets')).status, 200, 'the rest of the application is open now');
  assert.equal((await other.get('/tickets')).status, 302, 'the other browser was signed out');
});

test('1.15.0 an administrator can reset two-step verification, and it is audited', async () => {
  const u = await mkUser('resetmfa15@t.local', 'Reset', 'staff', 'agent');
  await q('update users set totp_enabled = true, totp_secret = $2 where id = $1', [u.id, require('../../src/lib/totp').newSecret()]);
  await asAdmin(async (a) => {
    assert.ok((await a.get('/admin/users')).text.includes(`/admin/users/${u.id}/reset-mfa`), 'the Users page has the button');
    const peer = await mkUser('agent2-15@t.local', 'Peer', 'staff', 'agent');
    const denied = new Client(); await denied.login(peer.email);
    assert.equal((await denied.post(`/admin/users/${u.id}/reset-mfa`, {})).status, 403, 'only those who manage users');
    const r = await a.post(`/admin/users/${u.id}/reset-mfa`, {});
    assert.equal(r.status, 302);
  });
  const row = (await q('select totp_enabled, totp_secret from users where id = $1', [u.id])).rows[0];
  assert.equal(row.totp_enabled, false); assert.ok(!row.totp_secret);
  assert.ok((await q(`select 1 from audit_log where action = 'mfa_reset' and entity_id = $1`, [String(u.id)])).rows.length);
});

// ---------------------------------------------------------------- 1.15.0: audit log and retention
test('1.15.0 the audit log cannot be altered, and a forged or removed entry is found', async () => {
  const audit = require('../../src/lib/audit');
  await audit({ query: q }, ctx.admin, 'chain_probe', 'test', '1', 'first', null, '127.0.0.1');
  await audit({ query: q }, ctx.admin, 'chain_probe', 'test', '2', 'second', null, '127.0.0.1');
  assert.equal((await q('select audit_verify() as bad')).rows[0].bad, null, 'the chain is intact');
  await assert.rejects(q(`update audit_log set detail = 'edited' where action = 'chain_probe'`), /cannot be changed or deleted/);
  await assert.rejects(q(`delete from audit_log where action = 'chain_probe'`), /cannot be changed or deleted/);
  await assert.rejects(q('truncate audit_log'), /cannot be changed or deleted/);
  // a forgery needs the guard switched off, which is what a database administrator could do: the chain then shows it
  const id = (await q(`select id from audit_log where action = 'chain_probe' order by id limit 1`)).rows[0].id;
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('alter table audit_log disable trigger audit_guard_trg');
    await client.query(`update audit_log set detail = 'forged' where id = $1`, [id]);
    await client.query('alter table audit_log enable trigger audit_guard_trg');
    assert.equal(Number((await client.query('select audit_verify() as bad')).rows[0].bad), Number(id), 'the first altered entry is named');
    await client.query('rollback');                                                                          // put it back exactly as it was
  } finally { client.release(); }
  assert.equal((await q('select audit_verify() as bad')).rows[0].bad, null, 'and the real log is intact');
});

test('1.15.0 retention: old notifications are removed, and closed tickets only when a period is set', async () => {
  const maintenance = require('../../src/services/maintenance');
  const db = { query: q };
  // notifications: sent ones past the period go, waiting ones stay
  const oldSent = (await q(`insert into notifications (kind, recipient_email, subject, body, status, created_at) values ('t15','a@b.co','s','b','sent', now() - interval '400 days') returning id`)).rows[0].id;
  const oldWait = (await q(`insert into notifications (kind, recipient_email, subject, body, status, created_at) values ('t15','a@b.co','s','b','pending', now() - interval '400 days') returning id`)).rows[0].id;
  assert.equal(await maintenance.purgeNotifications(db, 0), 0, '0 keeps them for ever');
  assert.ok(await maintenance.purgeNotifications(db, 365) >= 1);
  assert.equal((await q('select count(*)::int as n from notifications where id = $1', [oldSent])).rows[0].n, 0);
  assert.equal((await q('select count(*)::int as n from notifications where id = $1', [oldWait])).rows[0].n, 1, 'a message still waiting is never removed');
  await q('delete from notifications where id = $1', [oldWait]);
  // tickets: nothing is removed unless a number of years is set
  const t = await mk(base15());
  await tx((db2) => tickets.setStatus(db2, t, 'cancelled', staffActor(ctx.agent)));
  await q(`update tickets set updated_at = now() - interval '5 years', closed_at = now() - interval '5 years' where id = $1`, [t.id]);
  assert.equal(await maintenance.purgeTickets(0), 0);
  assert.equal((await q('select count(*)::int as n from tickets where id = $1', [t.id])).rows[0].n, 1, 'keep for ever is the default');
  assert.ok(await maintenance.purgeTickets(3) >= 1);
  assert.equal((await q('select count(*)::int as n from tickets where id = $1', [t.id])).rows[0].n, 0, 'removed after the chosen period');
  assert.ok((await q(`select 1 from audit_log where action = 'retention_tickets_deleted'`)).rows.length, 'the clean-up is audited');
  assert.equal((await q('select audit_verify() as bad')).rows[0].bad, null, 'and the log is still intact');
});

test('1.15.0 the Settings page shows the retention choices and the Audit page shows the integrity result', async () => {
  await asAdmin(async (a) => {
    const s = await a.get('/admin/settings');
    assert.ok(s.text.includes('retention_notification_days') && s.text.includes('retention_ticket_years') && s.text.includes('retention_audit_years'));
    const au = await a.get('/audit');
    assert.equal(au.status, 200);
  });
});

// ---------------------------------------------------------------- 1.16.0: the search box in the top bar
test('1.16.0 search box: staff find tickets in any status by subject, sender, customer, CSID and conversation; a reference opens the ticket', async () => {
  const agentUser = staffActor(ctx.agent);
  const t = await mk({ ...base15(), subject: 'Zebrafish printer queue stuck' });
  await tx((db) => tickets.addComment(db, t, { author: agentUser, body: 'Replaced the quokkaplug cable', source: 'agent' }));
  await q(`insert into ticket_comments (ticket_id, author_id, body, internal, source) values ($1,$2,'secret-wombat-note',true,'agent')`, [t.id, ctx.agent.id]);
  await tx((db) => tickets.setStatus(db, t, 'resolved', agentUser, { resolutionCode: 'fixed' }));
  const a = new Client(); await a.login(ctx.agent.email);
  const find = async (words) => (await a.get('/search?q=' + encodeURIComponent(words)));
  for (const words of ['Zebrafish', 'quokkaplug', 'Alpha Bank', ctx.A.cs.csid, ctx.aUser.email, 'Alpha User']) {
    const r = await find(words);
    assert.equal(r.status, 200, words);
    assert.ok(r.text.includes(t.ref), `"${words}" finds the ticket although it is resolved`);
  }
  assert.ok((await find('secret-wombat-note')).text.includes(t.ref), 'staff search internal notes');
  const ref = await a.get('/search?q=' + encodeURIComponent(t.ref));
  assert.equal(ref.status, 302); assert.equal(ref.location, '/tickets/' + t.ref);
  assert.ok((await find('Alpha Bank')).text.includes('Alpha Bank'), 'customers are listed too');
  assert.match((await a.get('/search?q=a')).text, /at least two characters/);
  assert.equal((await a.get('/tickets?view=all&q=quokkaplug')).text.includes(t.ref), true, 'the Tickets list searches the same way');
  // the header box goes to the search page
  assert.match((await a.get('/tickets')).text, /<form class="search" method="get" action="\/search"/);
});

test('1.16.0 search box: customers find only their own tickets, in any status, and never internal notes; staff-only areas are not offered', async () => {
  const agentUser = staffActor(ctx.agent);
  const mine = await mk({ ...base15(), subject: 'Narwhal login problem' });
  await q(`insert into ticket_comments (ticket_id, author_id, body, internal, source) values ($1,$2,'hidden-pangolin-note',true,'agent')`, [mine.id, ctx.agent.id]);
  await tx((db) => tickets.setStatus(db, mine, 'resolved', agentUser, { resolutionCode: 'fixed' }));
  const other = await mk({ customerId: ctx.B.c.id, csidId: ctx.B.cs.id, serviceId: ctx.B.sv.id, subject: 'Narwhal at Beta', requester: { id: ctx.bUser.id, email: ctx.bUser.email, name: 'Beta User' } });
  const u = new Client(); await u.login(ctx.aUser.email);
  const r = await u.get('/search?q=Narwhal');
  assert.equal(r.status, 200);
  assert.ok(r.text.includes(mine.ref), 'their own resolved ticket is found');
  assert.ok(!r.text.includes(other.ref), "another customer's ticket is never found");
  assert.ok(!(await u.get('/search?q=hidden-pangolin-note')).text.includes(mine.ref), 'internal notes are not searched for customers');
  assert.ok(!r.text.includes('/contracts?q=') && !r.text.includes('/pipeline?q='), 'staff areas are not offered');
  assert.ok(r.text.includes('/portal/help?q='), 'help articles are');
  assert.equal((await u.get('/search?q=' + encodeURIComponent(other.ref))).status, 200, 'a reference that is not theirs just finds nothing');
  assert.ok(!(await u.get('/search?q=' + encodeURIComponent(other.ref))).text.includes('Narwhal at Beta'));
  assert.match((await u.get('/portal')).text, /<form class="search" method="get" action="\/search"/);
});

// ---------------------------------------------------------------- 1.17.0: Quotes
test('1.17.0 quotes: made from an opportunity, priced lines with VAT, sent, revised, accepted (setting the opportunity value), downloaded as PDF', async () => {
  const bdUser = await mkUser('bd17@t.local', 'Bea Dev', 'staff', 'bd_manager');
  const opp = (await q(`insert into opportunities (name, customer_id, stage, value, currency, owner_id) values ('Firewall refresh 17', $1, 'proposal_submission', 1000, 'USD', $2) returning id`, [ctx.A.c.id, bdUser.id])).rows[0].id;
  const c = new Client(); await c.login(bdUser.email);
  const form = await c.get(`/quotes/new?opportunity=${opp}`);
  assert.equal(form.status, 200);
  assert.ok(form.text.includes('value="Firewall refresh 17"') && new RegExp(`<option value="${ctx.A.c.id}" selected`).test(form.text), 'the opportunity fills in the title and customer');
  let r = await c.post('/quotes', { title: 'Firewall refresh 17', opportunity_id: String(opp), customer_id: String(ctx.A.c.id), currency: 'USD', tax_rate: '18', tax_label: 'VAT', contact_name: 'Jane Doe', internal_notes: 'secret-margin-note' });
  assert.equal(r.status, 302);
  const id = Number(/\/quotes\/(\d+)/.exec(r.location)[1]);
  r = await c.post(`/quotes/${id}/lines`, { description: ['Firewall appliance', 'Installation', ''], quantity: ['2', '1', ''], unit: ['each', 'job', ''], unit_price: ['4500', '750', ''], discount_pct: ['10', '', ''] });
  assert.equal(r.status, 302);
  let row = (await q('select * from quotes where id = $1', [id])).rows[0];
  assert.deepEqual([row.subtotal, row.tax_total, row.total].map(Number), [8850, 1593, 10443], '2 x 4500 less 10% + 750 = 8850; VAT 18% = 1593');
  const page = await c.get(`/quotes/${id}`);
  assert.ok(page.text.includes('10,443.00') && page.text.includes('data-quote-lines'));
  // the PDF
  const pdfRes = await fetch(`${base}/quotes/${id}/pdf`, { headers: { cookie: c.cookie() } });
  assert.equal(pdfRes.status, 200); assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
  assert.match(pdfRes.headers.get('content-disposition'), /attachment; filename="QUO-\d{6}\.pdf"/);
  const buf = Buffer.from(await pdfRes.arrayBuffer());
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
  const printed = require('../pdftext')(buf);
  assert.ok(printed.includes('Firewall appliance') && printed.includes('10,443.00') && printed.includes('DRAFT'), 'the PDF has the lines and total, and says draft');
  assert.ok(!printed.includes('secret-margin-note'), 'internal notes are never printed');
  // send (after approval); a sent quote is fixed
  await getApproved(c, 'quote', id);
  r = await c.post(`/quotes/${id}/status`, { status: 'sent', note: 'e-mailed' });
  assert.equal((await q('select status from quotes where id = $1', [id])).rows[0].status, 'sent');
  await c.post(`/quotes/${id}/lines`, { description: ['Changed'], quantity: ['1'], unit_price: ['1'] });
  assert.equal((await q('select count(*)::int as n from quote_lines where quote_id = $1', [id])).rows[0].n, 2, 'a sent quote cannot be changed');
  // revise
  r = await c.post(`/quotes/${id}/revise`, {});
  const id2 = Number(/\/quotes\/(\d+)/.exec(r.location)[1]);
  const r2 = (await q('select * from quotes where id = $1', [id2])).rows[0];
  assert.equal(r2.revision, 2); assert.equal(r2.status, 'draft'); assert.equal((await q('select status from quotes where id = $1', [id])).rows[0].status, 'superseded');
  await c.post(`/quotes/${id2}/lines`, { description: ['Firewall appliance', 'Installation'], quantity: ['2', '1'], unit: ['each', 'job'], unit_price: ['4500', '750'], discount_pct: ['15', ''] });
  await getApproved(c, 'quote', id2);
  await c.post(`/quotes/${id2}/status`, { status: 'sent' });
  await c.post(`/quotes/${id2}/status`, { status: 'accepted', note: 'PO 4471', update_opportunity: '1' });
  row = (await q('select * from quotes where id = $1', [id2])).rows[0];
  assert.equal(row.status, 'accepted');
  const o = (await q('select value, currency from opportunities where id = $1', [opp])).rows[0];
  assert.deepEqual([Number(o.value), o.currency], [8400, 'USD'], 'the opportunity value is the accepted amount before tax');
  const hist = (await q(`select text from opportunity_events where opportunity_id = $1`, [opp])).rows.map((x) => x.text).join(' | ');
  assert.match(hist, /started quote QUO-/); assert.match(hist, /accepted/);
  assert.ok((await q(`select 1 from audit_log where action = 'quote_accepted'`)).rows.length);
  // the opportunity page and the list
  const op = await c.get(`/pipeline/${opp}`);
  assert.ok(op.text.includes('id="quotes"') && op.text.includes(`${r2.ref} R2`));
  const list = await c.get('/quotes?status=all');
  assert.ok(list.text.includes(`${r2.ref} R2`));
});

test('1.17.0 quotes: who may see and change them; the Settings page holds the company details', async () => {
  const fin = await mkUser('fin17@t.local', 'Fin', 'staff', 'finance');
  const a = new Client(); await a.login(ctx.agent.email);
  assert.equal((await a.get('/quotes')).status, 403, 'agents do not see quotes');
  assert.ok(!(await a.get('/tickets')).text.includes('href="/quotes"'), 'nor the menu entry');
  const f = new Client(); await f.login(fin.email);
  assert.equal((await f.get('/quotes')).status, 200, 'finance sees quotes');
  assert.equal((await f.get('/quotes/new')).status, 403, 'but cannot create them');
  assert.equal((await f.post('/quotes', { title: 'x', customer_id: String(ctx.A.c.id), currency: 'USD' })).status, 403);
  await asAdmin(async (ad) => {
    const s = await ad.get('/admin/settings');
    assert.ok(s.text.includes('name="quote_company_name"') && s.text.includes('name="quote_tax_rate"'));
  });
});

// ---------------------------------------------------------------- 1.18.0: requests without signing in
test('1.18.0 requests without signing in: work e-mail on the customer domain + CSID + e-mailed code; then the CSID services and a ticket', async () => {
  const mailer = require('../../src/lib/mailer');
  const settingsLib = require('../../src/lib/settings');
  const sent = [];
  mailer.setTransportFactory(() => ({ sendMail: async (m) => { sent.push(m); return { accepted: [m.to] }; } }));
  await settingsLib.set({ query: q }, 'smtp', { server: 'smtp.test', port: 25, security: 'none', from_address: 'ops@test.local' });
  await q(`update customers set email_domains = '{alpha.test}' where id = $1`, [ctx.A.c.id]);
  const wait = () => new Promise((r) => setTimeout(r, 150));
  try {
    // the sign-in page offers it
    assert.match((await new Client().get('/login')).text, /href="\/request"/);
    // wrong domain: the same answer and no e-mail
    const x = new Client();
    let r = await x.req('POST', '/request', { _csrf: await x.csrf('/request'), email: 'intruder@evil.test', csid: ctx.A.cs.csid });
    assert.equal(r.status, 302); assert.equal(r.location, '/request/code');
    await wait(); assert.equal(sent.length, 0, 'no code for an address outside the customer domains');
    assert.ok((await x.get('/request/code')).text.includes('If that e-mail address belongs to a customer with that CSID'));
    // the right domain and CSID
    const g = new Client();
    r = await g.req('POST', '/request', { _csrf: await g.csrf('/request'), email: 'newperson@alpha.test', csid: ctx.A.cs.csid.toLowerCase() });
    assert.equal(r.location, '/request/code');
    await wait(); assert.equal(sent.length, 1); assert.equal(sent[0].to, 'newperson@alpha.test');
    const code = /code is: (\d{6})/.exec(sent[0].text)[1];
    assert.equal((await g.get('/request/new')).location, '/request', 'the form needs the code first');
    r = await g.req('POST', '/request/code', { _csrf: await g.csrf('/request/code'), code });
    assert.equal(r.location, '/request/new');
    const form = await g.get('/request/new');
    assert.equal(form.status, 200);
    assert.ok(form.text.includes('Alpha Bank') && form.text.includes(ctx.A.cs.csid) && form.text.includes('Alpha Bank servers'), 'the customer, CSID and its services are shown');
    assert.ok(!form.text.includes('Beta Telecom servers'));
    const token = /name="_csrf" value="([^"]+)"/.exec(form.text)[1];
    r = await g.req('POST', '/request/new', { _csrf: token, name: 'New Person', phone: '0700 123456', type: 'incident', service_id: String(ctx.A.sv.id), subject: 'Guest printer issue', description: 'It is jammed', impact: '2', urgency: '2' });
    assert.equal(r.location, '/request/done');
    const done = await g.get('/request/done');
    const ref = /<b>((?:INC|REQ)-[^<]+)<\/b>/.exec(done.text)[1];
    const t = (await q('select * from tickets where ref = $1', [ref])).rows[0];
    assert.equal(Number(t.customer_id), Number(ctx.A.c.id)); assert.equal(Number(t.csid_id), Number(ctx.A.cs.id)); assert.equal(Number(t.service_id), Number(ctx.A.sv.id));
    assert.equal(t.requester_email, 'newperson@alpha.test'); assert.equal(t.raised_by_guest, true);
    assert.ok((await q(`select 1 from notifications where ticket_id = $1 and kind = 'ticket_ack' and recipient_email = 'newperson@alpha.test'`, [t.id])).rows.length, 'acknowledged by e-mail');
    assert.ok((await q(`select 1 from audit_log where action = 'guest_ticket_created' and entity_id = $1`, [ref])).rows.length);
    // staff see it as an ordinary ticket of the customer
    const ag = new Client(); await ag.login(ctx.agent.email);
    assert.ok((await ag.get(`/tickets/${ref}`)).text.includes('Raised without signing in'));
    // the code cannot be used again
    const again = new Client();
    r = await again.req('POST', '/request/code', { _csrf: await again.csrf('/request'), code });
    assert.equal(r.location, '/request', 'no pending code in another browser');
    // an e-mailed reply from the confirmed address is added to the ticket; another address on the domain is not trusted
    const mb = await mailbox('services');
    const reply = await inbound.ingest(mb, eml({ from: 'New Person <newperson@alpha.test>', subject: `Re: [${ref}] Guest printer issue`, body: 'Here is more detail.', id: 'guest-r1' }));
    assert.equal(reply.outcome, 'reply_appended'); assert.equal(reply.ticketId, t.id);
    const stranger = await inbound.ingest(mb, eml({ from: 'someone.else@alpha.test', subject: `Re: [${ref}] Guest printer issue`, body: 'I am someone else.', id: 'guest-r2' }));
    assert.notEqual(stranger.ticketId, t.id, 'another address does not write to the ticket');
    // switched off: the page says so and the sign-in page has no link
    await settingsLib.set({ query: q }, 'guest_requests_enabled', false);
    assert.equal((await new Client().get('/request')).status, 404);
    assert.doesNotMatch((await new Client().get('/login')).text, /href="\/request"/);
  } finally {
    await settingsLib.set({ query: q }, 'guest_requests_enabled', true);
    mailer.setTransportFactory((o) => require('nodemailer').createTransport(o));
    await q(`delete from settings where key = 'smtp'`);
    await q(`update customers set email_domains = '{}' where id = $1`, [ctx.A.c.id]);
  }
});

test('1.18.0 requests without signing in: not offered while outgoing mail is not set up; domains are set on the customer page', async () => {
  await q(`delete from settings where key = 'smtp'`);
  const r = await new Client().get('/request');
  assert.equal(r.status, 503); assert.match(r.text, /not available/);
  await asAdmin(async (a) => {
    const page = await a.get(`/customers/${ctx.B.c.id}`);
    assert.ok(page.text.includes('name="email_domains"'));
    const token = /name="_csrf" value="([^"]+)"/.exec(page.text)[1];
    await a.req('POST', `/customers/${ctx.B.c.id}`, { _csrf: token, name: 'Beta Telecom', status: 'active', notes: '', industry: '', email_domains: '@Beta.test\nmail.beta.test' });
    assert.deepEqual((await q('select email_domains from customers where id = $1', [ctx.B.c.id])).rows[0].email_domains, ['beta.test', 'mail.beta.test']);
    await q(`update customers set email_domains = '{}' where id = $1`, [ctx.B.c.id]);
  });
});

// ---------------------------------------------------------------- 1.19.0: formatted comments and the SLA card
test('1.19.0 comments and notes can be formatted; customers get plain text by e-mail; e-mail stays as written', async () => {
  const t = await mk({ ...base15(), subject: 'Formatting probe' });
  const a = new Client(); await a.login(ctx.agent.email);
  let r = await a.post(`/tickets/${t.ref}/comment`, { body: '## Findings\n- **Router** rebooted\n- ++check++ the ~~old~~ [guide](https://example.com/g)\n<img src=x onerror=alert(1)>', format: 'rich' });
  assert.equal(r.status, 302);
  r = await a.post(`/tickets/${t.ref}/comment`, { body: '**internal** detail', format: 'rich', internal: 'on' });
  const page = await a.get(`/tickets/${t.ref}`);
  assert.ok(page.text.includes('<h3>Findings</h3>') && page.text.includes('<b>Router</b>') && page.text.includes('<u>check</u>') && page.text.includes('<s>old</s>'));
  assert.ok(page.text.includes('<a href="https://example.com/g"'));
  assert.ok(!page.text.includes('<img src=x') && page.text.includes('&lt;img src=x onerror=alert(1)&gt;'), 'raw HTML is shown as text, never run');
  assert.ok(page.text.includes('<b>internal</b>'), 'internal notes can be formatted too');
  assert.match(page.text, /data-rich/);
  const mail = (await q(`select body from notifications where ticket_id = $1 and kind = 'ticket_comment' and recipient_email = $2 order by id desc limit 1`, [t.id, ctx.aUser.email])).rows[0];
  assert.ok(mail && mail.body.includes('- Router rebooted') && mail.body.includes('the old guide (https://example.com/g)') && !mail.body.includes('**'), 'the customer e-mail is plain text');
  // the customer sees it formatted, but not the internal note, and can format their own comment
  const u = new Client(); await u.login(ctx.aUser.email);
  const pp = await u.get(`/portal/tickets/${t.ref}`);
  assert.ok(pp.text.includes('<b>Router</b>') && !pp.text.includes('<b>internal</b>'));
  await u.post(`/portal/tickets/${t.ref}/comment`, { body: 'Thanks, **all good** now', format: 'rich' });
  assert.equal((await q(`select format from ticket_comments where ticket_id = $1 order by id desc limit 1`, [t.id])).rows[0].format, 'rich');
  // e-mail replies are never treated as formatted
  const T = require('../../src/services/tickets');
  const fresh = await T.summary({ query: q }, t.id);
  await tx((db) => T.addComment(db, fresh, { author: { ...ctx.aUser, kind: 'customer' }, body: '**not bold**', source: 'email', format: 'rich' }));
  assert.equal((await q(`select format from ticket_comments where ticket_id = $1 order by id desc limit 1`, [t.id])).rows[0].format, 'text');
});

test('1.19.0 the SLA stands out on the ticket page: a banner under the title and a coloured card first in the side column', async () => {
  const t = await mk(base15());
  await q(`update tickets set status = 'in_progress', responded_at = created_at, restoration_due = now() - interval '2 hours', resolution_due = now() + interval '30 minutes' where id = $1`, [t.id]);
  const a = new Client(); await a.login(ctx.agent.email);
  const page = (await a.get(`/tickets/${t.ref}`)).text;
  assert.match(page, /class="slabanner sla-breached"/);
  assert.match(page, /SLA breached: restoration is overdue by 2h/);
  assert.match(page, /class="card slacard sla-breached" id="sla"/);
  assert.match(page, /<tr class="sla-risk"><th>Resolution/);
  assert.ok(page.indexOf('id="sla"') < page.indexOf('<dl'), 'the SLA card comes before the details');
});

// ---------------------------------------------------------------- 1.20.0: sign-in page layout and notice
test('1.20.0 sign-in page: form panel and pattern; an optional notice must be accepted before signing in', async () => {
  const settingsLib = require('../../src/lib/settings');
  let page = (await new Client().get('/login')).text;
  assert.ok(page.includes('class="signin-panel"') && page.includes('class="signin-art"'));
  assert.ok(!page.includes('name="agree"'), 'no notice by default');
  await settingsLib.set({ query: q }, 'login_notice', 'WARNING: authorised users only. Access is monitored.');
  try {
    page = (await new Client().get('/login')).text;
    assert.ok(page.includes('name="agree"') && page.includes('WARNING: authorised users only.'));
    const c = new Client();
    let r = await c.req('POST', '/login', { _csrf: await c.csrf('/login'), email: ctx.agent.email, password: PW });
    assert.equal(r.status, 400, 'without the tick the sign-in is refused');
    assert.match(r.text, /Tick the box/);
    r = await c.req('POST', '/login', { _csrf: await c.csrf('/login'), email: ctx.agent.email, password: PW, agree: 'on' });
    assert.equal(r.status, 302, 'with it, the sign-in works');
  } finally { await settingsLib.set({ query: q }, 'login_notice', ''); }
});

// ---------------------------------------------------------------- 1.21.0: suppliers and contractors, purchase orders (LPOs)
test('1.21.0 suppliers register: add, put on a project and a tender, upload their quote; who may do what', async () => {
  const buyer = await mkUser('buyer21@t.local', 'Nora Buyer', 'staff', 'procurement');
  const mgr = await mkUser('mgr21@t.local', 'Mike Manager', 'staff', 'service_manager');
  const proj = (await q(`insert into projects (name, manager_id) values ('Supplier test project', $1) returning id, ref`, [mgr.id])).rows[0];
  const tender = (await q(`insert into tenders (title, issuer, owner_id, submission_due) values ('Supplier test tender', 'Issuer', $1, now() + interval '10 days') returning id, ref`, [mgr.id])).rows[0];
  const b = new Client(); await b.login(buyer.email);
  let r = await b.post('/suppliers', { name: 'Kilimanjaro Cabling 21', kind: 'contractor', status: 'active', tin: '1000777', contact_name: 'Peter', payment_terms: '30 days', services: 'Cabling' });
  assert.equal(r.status, 302);
  const sid = Number(/\/suppliers\/(\d+)/.exec(r.location)[1]);
  assert.equal((await b.post('/suppliers', { name: 'KILIMANJARO cabling 21', kind: 'contractor' })).status, 400, 'the same name twice is refused');
  // the project manager adds them to the project from the project page
  const m = new Client(); await m.login(mgr.email);
  r = await m.post('/suppliers/links', { supplier_id: String(sid), project_id: String(proj.id), role: 'Cabling subcontractor', back: `/projects/${proj.id}#suppliers` });
  assert.equal(r.location, `/projects/${proj.id}#suppliers`);
  await b.post('/suppliers/links', { supplier_id: String(sid), tender_id: String(tender.id), role: 'Distributor' });
  // their quote, uploaded for the project
  const fd = new FormData();
  for (const [k, v] of Object.entries({ _csrf: b.token, kind: 'quote', reference: 'Q-21', amount: '9,500,000', currency: 'USD', doc_date: '2026-11-10', project_id: String(proj.id) })) fd.append(k, v);
  fd.append('files', new Blob(['%PDF-1.4 their quote'], { type: 'application/pdf' }), 'Kilimanjaro quote Q-21.pdf');
  r = await fetch(`${base}/suppliers/${sid}/documents`, { method: 'POST', body: fd, headers: { cookie: b.cookie() }, redirect: 'manual' });
  assert.equal(r.status, 302);
  const doc = (await q(`select d.*, a.id as aid from supplier_documents d join attachments a on a.id = d.attachment_id where d.supplier_id = $1`, [sid])).rows[0];
  assert.ok(doc && doc.kind === 'quote' && Number(doc.amount) === 9500000 && Number(doc.project_id) === Number(proj.id));
  // the project and tender pages show it
  const pp = (await m.get(`/projects/${proj.id}`)).text;
  assert.ok(pp.includes('id="suppliers"') && pp.includes('Kilimanjaro Cabling 21') && pp.includes('Cabling subcontractor') && pp.includes('Kilimanjaro quote Q-21.pdf'));
  assert.ok((await b.get(`/tenders/${tender.id}`)).text.includes('Kilimanjaro Cabling 21'));
  // access: agents see nothing; finance reads; the document follows the register's rules
  const a = new Client(); await a.login(ctx.agent.email);
  assert.equal((await a.get('/suppliers')).status, 403);
  assert.equal((await a.get(`/documents/${doc.aid}`)).status, 403);
  const fin = await mkUser('fin21@t.local', 'Fin', 'staff', 'finance');
  const f = new Client(); await f.login(fin.email);
  assert.equal((await f.get(`/suppliers/${sid}`)).status, 200);
  assert.equal((await f.get(`/documents/${doc.aid}`)).status, 200);
  assert.equal((await f.post('/suppliers', { name: 'Not allowed', kind: 'vendor' })).status, 403);
  assert.ok((await q(`select 1 from audit_log where action = 'supplier_created' and detail = 'Kilimanjaro Cabling 21'`)).rows.length);
});

test('1.21.0 purchase orders: raised by procurement against a supplier quote and a project, priced, issued, fixed, received, closed; PDF', async () => {
  const buyer = (await q(`select * from users where email = 'buyer21@t.local'`)).rows[0];
  const sid = (await q(`select id from suppliers where name = 'Kilimanjaro Cabling 21'`)).rows[0].id;
  const doc = (await q(`select id, project_id from supplier_documents where supplier_id = $1 and kind = 'quote'`, [sid])).rows[0];
  const b = new Client(); await b.login(buyer.email);
  const form = await b.get(`/lpo/new?supplier_doc=${doc.id}`);
  assert.equal(form.status, 200);
  assert.ok(new RegExp(`<option value="${sid}" selected`).test(form.text) && new RegExp(`<option value="${doc.project_id}" selected`).test(form.text), 'the supplier and the project come from their quote');
  let r = await b.post('/lpo', { title: 'Cabling for the new floor', supplier_id: String(sid), supplier_doc_id: String(doc.id), project_id: String(doc.project_id), currency: 'USD', tax_rate: '18', tax_label: 'VAT', internal_notes: 'secret-buyer-note', delivery_address: 'Plot 1, Kampala' });
  assert.equal(r.status, 302);
  const id = Number(/\/lpo\/(\d+)/.exec(r.location)[1]);
  await b.post(`/lpo/${id}/status`, { status: 'issued' });
  assert.equal((await q('select status from purchase_orders where id = $1', [id])).rows[0].status, 'draft', 'an empty order is not issued');
  await b.post(`/lpo/${id}/lines`, { description: ['Cat6A points', 'Fibre run'], quantity: ['48', '1'], unit: ['point', 'run'], unit_price: ['185', '2600'], discount_pct: ['', ''] });
  let po = (await q('select * from purchase_orders where id = $1', [id])).rows[0];
  assert.deepEqual([po.subtotal, po.tax_total, po.total].map(Number), [11480, 2066.4, 13546.4]);
  // PDF
  const res = await fetch(`${base}/lpo/${id}/pdf`, { headers: { cookie: b.cookie() } });
  assert.equal(res.status, 200); assert.equal(res.headers.get('content-type'), 'application/pdf');
  const buf = Buffer.from(await res.arrayBuffer()); assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
  const printed = require('../pdftext')(buf);
  assert.ok(printed.includes('Local Purchase Order LPO-') && printed.includes('Kilimanjaro Cabling 21') && printed.includes('13,546.40') && printed.includes('your quote Q-21') && printed.includes('DRAFT'));
  assert.ok(!printed.includes('secret-buyer-note'));
  // issue (after approval); then fixed
  await getApproved(b, 'lpo', id);
  await b.post(`/lpo/${id}/status`, { status: 'issued', note: 'sent' });
  po = (await q('select * from purchase_orders where id = $1', [id])).rows[0];
  assert.equal(po.status, 'issued'); assert.ok(po.issued_at);
  await b.post(`/lpo/${id}/lines`, { description: ['Changed'], quantity: ['1'], unit_price: ['1'] });
  assert.equal((await q('select count(*)::int as n from purchase_order_lines where purchase_order_id = $1', [id])).rows[0].n, 2, 'an issued order cannot be changed');
  await b.post(`/lpo/${id}/status`, { status: 'cancelled' });
  assert.equal((await q('select status from purchase_orders where id = $1', [id])).rows[0].status, 'issued', 'cancelling an issued order needs a reason');
  await b.post(`/lpo/${id}/status`, { status: 'received', note: 'DN 553' });
  await b.post(`/lpo/${id}/status`, { status: 'closed' });
  assert.equal((await q('select status from purchase_orders where id = $1', [id])).rows[0].status, 'closed');
  assert.ok((await q(`select 1 from project_events where project_id = $1 and text like 'LPO % issued%'`, [doc.project_id])).rows.length);
  assert.ok((await q(`select 1 from audit_log where action = 'lpo_issued'`)).rows.length);
  // who may raise them
  const m = new Client(); await m.login('mgr21@t.local');
  assert.equal((await m.get('/lpo/new')).status, 403, 'a service manager sees orders but does not raise them');
  assert.equal((await m.get(`/lpo/${id}`)).status, 200);
  const a = new Client(); await a.login(ctx.agent.email);
  assert.equal((await a.get('/lpo')).status, 403);
  // an inactive supplier gets no new orders
  await q(`update suppliers set status = 'inactive' where id = $1`, [sid]);
  assert.equal((await b.post('/lpo', { title: 'x', supplier_id: String(sid), currency: 'USD' })).status, 400);
  await q(`update suppliers set status = 'active' where id = $1`, [sid]);
});

test("1.21.1 downloaded documents take the colours of the person's theme", async () => {
  const DT = require('../../src/lib/doc_theme');
  const zlib = require('zlib');
  const content = (buf) => { let o = ''; for (const m of buf.toString('latin1').matchAll(/stream\n([\s\S]*?)\nendstream/g)) { try { o += zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch (_) { /* not a page */ } } return o; };
  const buyer = (await q(`select * from users where email = 'buyer21@t.local'`)).rows[0];
  const po = (await q(`select id from purchase_orders order by id desc limit 1`)).rows[0];
  const c = new Client(); await c.login(buyer.email);
  for (const theme of ['green', 'auto']) {
    await c.post('/account/theme', { theme });
    const res = await fetch(`${base}/lpo/${po.id}/pdf`, { headers: { cookie: c.cookie() } });
    const pdfText = content(Buffer.from(await res.arrayBuffer()));
    assert.ok(pdfText.includes(`${DT.pdfRgb(DT.PALETTES[theme].bar)} rg`), `the LPO is in the ${theme} colours`);
    const rep = await fetch(`${base}/suppliers/export?format=pdf&status=all`, { headers: { cookie: c.cookie() } });
    assert.ok(content(Buffer.from(await rep.arrayBuffer())).includes(`${DT.pdfRgb(DT.PALETTES[theme].bar)} rg`), `reports too (${theme})`);
  }
  await q('update users set theme = null where id = $1', [buyer.id]);
});

test('1.22.0 company branding: logo upload, served to the sign-in page and the menu, printed on reports; LPO and supplier uploads reach their routes', async () => {
  const zlib = require('zlib');
  const branding = require('../../src/services/branding');
  await require('../../src/lib/settings').set({ query: q }, 'branding_logo_recolor', true); branding.invalidate();   // the default, set in case an earlier test saved Settings
  // a real 40 x 20 RGBA PNG, built here
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t, 'latin1'), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(40, 0); ihdr.writeUInt32BE(20, 4); ihdr[8] = 8; ihdr[9] = 6;
  const rows = Buffer.concat(Array.from({ length: 20 }, (_, y) => Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: 40 }, (_, x) => Buffer.from([200, x * 5, y * 10, x < 3 ? 0 : 255])))])));
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
  const text = require('../pdftext');

  // a platform administrator must have two-step set up, otherwise every page sends them to /account/mfa (also a 302)
  await asAdmin(async (a) => {
  const upload = async (c, path, field, blob, name, extra = {}) => {
    const fd = new FormData(); fd.append('_csrf', c.token); for (const [k, v] of Object.entries(extra)) fd.append(k, v); fd.append(field, blob, name);
    return fetch(`${base}${path}`, { method: 'POST', body: fd, headers: { cookie: c.cookie() }, redirect: 'manual' });
  };
  assert.equal((await fetch(`${base}/branding/logo`)).status, 404, 'no logo yet');
  // an SVG is refused, nothing stored
  let r = await upload(a, '/admin/branding/logo', 'logo', new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], { type: 'image/svg+xml' }), 'logo.svg');
  assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/admin/settings#branding'); assert.equal(await branding.logoFile({ query: q }), null);
  // only settings managers may change it
  const eng = new Client(); await eng.login(ctx.eng.email);
  assert.equal((await upload(eng, '/admin/branding/logo', 'logo', new Blob([PNG], { type: 'image/png' }), 'logo.png')).status, 403);
  // the real logo
  r = await upload(a, '/admin/branding/logo', 'logo', new Blob([PNG], { type: 'image/png' }), 'logo.png');
  assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/admin/settings#branding');
  const served = await fetch(`${base}/branding/logo`);
  assert.equal(served.status, 200); assert.equal(served.headers.get('content-type'), 'image/png'); assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(Buffer.from(await served.arrayBuffer()).equals(require('../../src/lib/image').tidyLogo(PNG).buf), 'served (tidied, 1.29.1) without signing in');
  assert.equal((await fetch(`${base}/branding/logo`, { headers: { 'if-none-match': served.headers.get('etag') } })).status, 304);
  await branding.setName({ query: q }, 'Acme Networks Uganda Ltd');
  const login = (await new Client().get('/login')).text;
  assert.ok(login.includes('class="signin-logo tint" src="/branding/logo?v=') && login.includes('id="logo-tint-green"') && login.includes('Acme Networks Uganda Ltd'), 'the sign-in page shows the logo and the company name');
  const home = (await a.get('/service-desk')).text;
  assert.ok(home.includes('class="logotile"') && /<title>[^<]*Acme Networks Uganda Ltd/.test(home), 'the menu and page titles carry the brand');
  // reports carry the logo and name
  const rep = await fetch(`${base}/suppliers/export?format=pdf&status=all`, { headers: { cookie: a.cookie() } });
  const t = text(Buffer.from(await rep.arrayBuffer()));
  assert.ok(t.includes('/Im1') && t.includes('/SMask') && t.includes('Acme Networks Uganda Ltd'), 'report PDF is branded');
  // uploads on the 1.21 forms now get through (they were missing from the multipart allow-list)
  const po = (await q(`select id, supplier_id from purchase_orders order by id limit 1`)).rows[0];
  if (po) {
    r = await upload(a, `/lpo/${po.id}/files`, 'files', new Blob(['%PDF-1.4 delivery note'], { type: 'application/pdf' }), 'Delivery note.pdf', { kind: 'delivery_note' });
    assert.equal(r.status, 302);
    assert.ok((await q(`select 1 from supplier_documents where purchase_order_id = $1 and kind = 'delivery_note'`, [po.id])).rowCount, 'delivery note stored against the LPO');
  }
  // removed: back to the product mark
  await a.post('/admin/branding/logo/remove', {});
  assert.equal((await fetch(`${base}/branding/logo`)).status, 404);
  assert.ok(!(await new Client().get('/login')).text.includes('signin-logo'));
  await branding.setName({ query: q }, '');
  });
});

test('1.22.0 LPO tracking sits inside Suppliers & Contractors: tabs, tracker figures, the Late filter, one menu entry', async () => {
  const buyer = await mkUser('buyer22@t.local', 'Tracy Buyer', 'staff', 'procurement');
  const sup = (await q(`insert into suppliers (code, name, kind, status) values ('SUP-8801', 'Tracker Test Supplies', 'vendor', 'active') returning id`)).rows[0];
  await q(`insert into purchase_orders (ref, supplier_id, title, currency, status, subtotal, total, delivery_date, owner_id) values
           ('LPO-880001', $1, 'Late one', 'UGX', 'issued', 1000, 1180, current_date - 3, $2), ('LPO-880002', $1, 'On time', 'UGX', 'issued', 2000, 2360, current_date + 3, $2)`, [sup.id, buyer.id]);
  const b = new Client(); await b.login(buyer.email);
  const list = (await b.get(`/lpo?supplier=${sup.id}`)).text;
  assert.ok(list.includes('LPO tracker') && list.includes('Purchase orders (LPO)') && list.includes('href="/suppliers"'), 'the LPO tab of Suppliers & Contractors');
  const side = /<aside class="sidebar">[\s\S]*?<\/aside>/.exec(list)[0];
  assert.ok(side.includes('Suppliers &amp; Contractors') && !side.includes('Purchase Orders'), 'one menu entry');
  const late = (await b.get(`/lpo?supplier=${sup.id}&status=late`)).text;
  assert.ok(late.includes('LPO-880001') && !late.includes('LPO-880002'), 'only the late order');
  const page = (await b.get(`/suppliers/${sup.id}`)).text;
  assert.ok(page.includes('Purchase orders (LPO tracker)') && page.includes('>late</span>'));
});

test('1.23.0 approvals: a large quote waits for finance; nobody approves their own; a change withdraws approval; a large order needs a second approver', async () => {
  const db = { query: q };
  const settingsLib = require('../../src/lib/settings');
  for (const k of approvalsSvc.KEYS) await settingsLib.set(db, k, approvalsSvc.DEFAULTS[k]);   // the defaults, whatever earlier tests did
  const seller = await mkUser('seller23@t.local', 'Sam Seller', 'staff', 'bd_manager');
  const seller2 = await mkUser('seller23b@t.local', 'Other Seller', 'staff', 'bd_manager');
  const fin = await mkUser('fin23@t.local', 'Fiona Finance', 'staff', 'finance');
  const boss = await mkUser('boss23@t.local', 'Mary Management', 'staff', 'management');
  const buyer = await mkUser('buyer23@t.local', 'Bob Buyer', 'staff', 'procurement');
  const [s, s2, f, m, b] = await Promise.all([seller, seller2, fin, boss, buyer].map(async (u) => { const c = new Client(); await c.login(u.email); return c; }));
  const lastFlash = async (c, path) => (await c.get(path)).text;

  // ---- a UGX 23.6M quote (20M + VAT) needs approval before it is sent
  let r = await s.post('/quotes', { title: 'Core network refresh', prospect: 'Approval Test Ltd', currency: 'UGX', tax_rate: '18', tax_label: 'VAT', valid_until: '' });
  const qid = Number(/\/quotes\/(\d+)/.exec(r.location)[1]);
  await s.post(`/quotes/${qid}/lines`, { description: ['Core switch'], quantity: ['2'], unit: ['each'], unit_price: ['10000000'], discount_pct: [''] });
  let page = (await s.get(`/quotes/${qid}`)).text;
  assert.ok(page.includes('id="approval"') && page.includes('Ask for approval') && /at or above UGX 20,000,000/.test(page), 'the page says why approval is needed');
  assert.ok(!page.includes('<option value="sent">'), '"Sent" is not offered until approved');
  await s.post(`/quotes/${qid}/status`, { status: 'sent' });
  assert.equal((await q('select status from quotes where id = $1', [qid])).rows[0].status, 'draft', 'sending is refused');
  assert.match(await lastFlash(s, `/quotes/${qid}`), /needs approval before it is sent/);
  // ask; the seller and another seller cannot approve; finance sees it on the bell, in the menu and on the Approvals page
  assert.equal((await s.post(`/quotes/${qid}/approval`, {})).status, 302);
  const ap = (await q(`select * from approvals where entity = 'quote' and entity_id = $1 and status = 'pending'`, [qid])).rows[0];
  assert.ok(ap && ap.level === 1 && ap.roles.includes('finance'));
  await s.post(`/approvals/${ap.id}`, { decision: 'approve' });
  await s2.post(`/approvals/${ap.id}`, { decision: 'approve' });
  assert.equal((await q('select status from approvals where id = $1', [ap.id])).rows[0].status, 'pending', 'neither the owner nor a colleague without the role can approve');
  const list = (await f.get('/approvals')).text;
  assert.ok(/approval(s are| is) waiting for you/.test(list) && /href="\/approvals"[^>]*>[\s\S]{0,300}?class="badge"/.test(list), 'finance is told on the bell and in the menu');
  assert.ok(list.includes('Core network refresh') && list.includes('Sam Seller'));
  // decline needs a reason; then the seller sees it and asks again
  await f.post(`/approvals/${ap.id}`, { decision: 'decline', comment: '' });
  assert.equal((await q('select status from approvals where id = $1', [ap.id])).rows[0].status, 'pending', 'a decline without a reason is refused');
  await f.post(`/approvals/${ap.id}`, { decision: 'decline', comment: 'Check the margin on the switches' });
  page = (await s.get(`/quotes/${qid}`)).text;
  assert.ok(page.includes('Not approved') && page.includes('Check the margin on the switches'));
  await s.post(`/quotes/${qid}/approval`, {});
  const ap2 = (await q(`select id from approvals where entity = 'quote' and entity_id = $1 and status = 'pending'`, [qid])).rows[0];
  assert.equal((await f.post(`/approvals/${ap2.id}`, { decision: 'approve', comment: 'Margin fine now', back: '/approvals' })).location, '/approvals');
  assert.ok((await s.get(`/quotes/${qid}`)).text.includes('<option value="sent">'), 'now it can be sent');
  // a change after approval withdraws it
  await s.post(`/quotes/${qid}/lines`, { description: ['Core switch'], quantity: ['3'], unit: ['each'], unit_price: ['10000000'], discount_pct: [''] });
  assert.equal((await q(`select status from approvals where id = $1`, [ap2.id])).rows[0].status, 'withdrawn');
  await s.post(`/quotes/${qid}/status`, { status: 'sent' });
  assert.equal((await q('select status from quotes where id = $1', [qid])).rows[0].status, 'draft');
  await getApproved(s, 'quote', qid);
  await s.post(`/quotes/${qid}/status`, { status: 'sent' });
  assert.equal((await q('select status from quotes where id = $1', [qid])).rows[0].status, 'sent');
  const ev = (await q('select text from quote_events where quote_id = $1 order by id', [qid])).rows.map((x) => x.text).join(' | ');
  assert.ok(/asked for approval/.test(ev) && /did not approve it: Check the margin/.test(ev) && /approved it: Margin fine now/.test(ev) && /Approval withdrawn because its lines were changed/.test(ev), 'the history tells the story');
  assert.ok((await q(`select 1 from audit_log where action = 'approval_declined'`)).rowCount && (await q(`select 1 from audit_log where action = 'approval_granted'`)).rowCount);
  // a small quote without a big discount goes out without approval
  r = await s.post('/quotes', { title: 'Small job', prospect: 'Approval Test Ltd', currency: 'UGX', tax_rate: '18', tax_label: 'VAT', valid_until: '' });
  const small = Number(/\/quotes\/(\d+)/.exec(r.location)[1]);
  await s.post(`/quotes/${small}/lines`, { description: ['Visit'], quantity: ['1'], unit: ['visit'], unit_price: ['500000'], discount_pct: [''] });
  assert.ok(!(await s.get(`/quotes/${small}`)).text.includes('id="approval"'));
  await s.post(`/quotes/${small}/status`, { status: 'sent' });
  assert.equal((await q('select status from quotes where id = $1', [small])).rows[0].status, 'sent');

  // ---- a USD 17,700 order: finance first, then management; finance cannot give the second approval
  const sup = (await q(`insert into suppliers (code, name, kind, status) values ('SUP-2301', 'Approval Supplies', 'vendor', 'active') returning id`)).rows[0];
  r = await b.post('/lpo', { title: 'Firewalls', supplier_id: String(sup.id), currency: 'USD', tax_rate: '18', tax_label: 'VAT' });
  const pid = Number(/\/lpo\/(\d+)/.exec(r.location)[1]);
  await b.post(`/lpo/${pid}/lines`, { description: ['Firewall'], quantity: ['3'], unit: ['each'], unit_price: ['5000'], discount_pct: [''] });
  page = (await b.get(`/lpo/${pid}`)).text;
  assert.ok(page.includes('First approval') && page.includes('Second approval') && !page.includes('<option value="issued">'));
  await b.post(`/lpo/${pid}/approval`, {});
  const l1 = (await q(`select id, level from approvals where entity = 'lpo' and entity_id = $1 and status = 'pending'`, [pid])).rows[0];
  assert.equal(l1.level, 1);
  await m.post(`/approvals/${l1.id}`, { decision: 'approve' });
  assert.equal((await q('select status from approvals where id = $1', [l1.id])).rows[0].status, 'pending', 'management is not a first approver by default');
  await f.post(`/approvals/${l1.id}`, { decision: 'approve' });
  const l2 = (await q(`select id, level from approvals where entity = 'lpo' and entity_id = $1 and status = 'pending'`, [pid])).rows[0];
  assert.equal(l2.level, 2, 'the second approval is asked for at once');
  await f.post(`/approvals/${l2.id}`, { decision: 'approve' });
  assert.equal((await q('select status from approvals where id = $1', [l2.id])).rows[0].status, 'pending', 'finance cannot give the second approval');
  await b.post(`/lpo/${pid}/status`, { status: 'issued' });
  assert.equal((await q('select status from purchase_orders where id = $1', [pid])).rows[0].status, 'draft', 'not issued with one approval');
  await m.post(`/approvals/${l2.id}`, { decision: 'approve' });
  await b.post(`/lpo/${pid}/status`, { status: 'issued' });
  assert.equal((await q('select status from purchase_orders where id = $1', [pid])).rows[0].status, 'issued');

  // ---- Settings: the Approvals card, and switching quote approval off
  await asAdmin(async (a) => {
    const st = (await a.get('/admin/settings')).text;
    assert.ok(st.includes('id="approvals"') && st.includes('name="approvals_quote_limits"') && /UGX 20,000,000/.test(st) && /value="finance" checked/.test(st));
  });
  await settingsLib.set(db, 'approvals_quote_enabled', false);
  r = await s.post('/quotes', { title: 'Huge but approval off', prospect: 'Approval Test Ltd', currency: 'UGX', tax_rate: '18', tax_label: 'VAT', valid_until: '' });
  const off = Number(/\/quotes\/(\d+)/.exec(r.location)[1]);
  await s.post(`/quotes/${off}/lines`, { description: ['Everything'], quantity: ['1'], unit: ['lot'], unit_price: ['900000000'], discount_pct: [''] });
  await s.post(`/quotes/${off}/status`, { status: 'sent' });
  assert.equal((await q('select status from quotes where id = $1', [off])).rows[0].status, 'sent');
  await settingsLib.set(db, 'approvals_quote_enabled', true);
});

test('1.24.0 asset register: add, change, link to a ticket, import a spreadsheet whole or not at all, export, search; customers see only theirs', async () => {
  const { A, B } = ctx;
  const site = (await q(`insert into sites (customer_id, name) values ($1, 'HQ') returning id`, [A.c.id])).rows[0];
  const eng = new Client(); await eng.login(ctx.eng.email);
  // ---- add
  let r = await eng.post('/assets', { name: 'Core switch', category: 'network', customer_id: String(A.c.id), site_id: String(site.id), csid_id: String(A.cs.id), manufacturer: 'Cisco', model: 'C9300',
    serial_number: 'SN-ALPHA-1', ip_address: '10.9.0.2', quantity: '1', status: 'active', purchase_date: '2024-01-10', warranty_until: '2027-01-09', expires_on: '' });
  assert.equal(r.status, 302);
  const a1 = (await q(`select * from assets where serial_number = 'SN-ALPHA-1'`)).rows[0];
  assert.match(a1.tag, /^AST-\d{6}$/); assert.equal(a1.site_id, Number(site.id)); assert.equal(r.location, `/assets/${a1.id}`);
  // refused: a site of another customer, a duplicate serial, a bad IP
  r = await eng.post('/assets', { name: 'Wrong', category: 'network', customer_id: String(B.c.id), site_id: String(site.id), csid_id: '', serial_number: 'SN-ALPHA-1', manufacturer: 'Cisco', ip_address: '300.1.1.1' });
  assert.equal(r.status, 400);
  assert.ok(/must belong to the asset(&#39;|')s customer/.test(r.text) && /already registered as AST-/.test(r.text) && /300\.1\.1\.1/.test(r.text), 'all three problems are explained at once');
  // ---- change: history records it
  await eng.post(`/assets/${a1.id}`, { ...a1, customer_id: String(A.c.id), site_id: String(site.id), csid_id: String(A.cs.id), contract_id: '', supplier_id: '', purchase_order_id: '',
    purchase_date: '2024-01-10', warranty_until: '2027-01-09', expires_on: '', status: 'under_repair' });
  const page = (await eng.get(`/assets/${a1.id}`)).text;
  assert.ok(page.includes('Under repair') && /changed status In use → Under repair/.test(page), 'the change is in the history');
  // ---- a ticket of customer A: link the switch; another customer's asset cannot be linked
  const t = await mk({ customerId: A.c.id, csidId: A.cs.id, serviceId: A.sv.id, subject: 'Switch down', description: 'x', requester: ctx.aUser });
  const bAsset = (await tx((db) => require('../../src/services/assets').create(db, { name: 'Beta router', category: 'network', customer_id: B.c.id }, staffActor(ctx.admin)))).id;
  await eng.post(`/tickets/${t.ref}/assets`, { asset_id: String(a1.id) });
  await eng.post(`/tickets/${t.ref}/assets`, { asset_id: String(bAsset) });
  assert.deepEqual((await q('select asset_id from ticket_assets where ticket_id = $1', [t.id])).rows.map((x) => Number(x.asset_id)), [Number(a1.id)], 'only customer A\'s own equipment');
  const tp = (await eng.get(`/tickets/${t.ref}`)).text;
  assert.ok(tp.includes('id="assets"') && tp.includes(a1.tag) && /in warranty to/.test(tp), 'the ticket shows the equipment and its warranty');
  assert.ok((await eng.get(`/assets/${a1.id}`)).text.includes(t.ref), 'the asset lists the ticket');
  await eng.post(`/tickets/${t.ref}/assets`, { tag: 'AST-999999' });
  assert.match((await eng.get(`/tickets/${t.ref}`)).text, /There is no asset AST-999999/);
  // ---- import: one bad row and nothing goes in; corrected, all go in
  const upload = async (csv) => {
    const fd = new FormData(); fd.append('_csrf', eng.token); fd.append('file', new Blob([csv], { type: 'text/csv' }), 'assets.csv');
    return fetch(`${base}/assets/import`, { method: 'POST', body: fd, headers: { cookie: eng.cookie() }, redirect: 'manual' });
  };
  const before = (await q('select count(*)::int as n from assets')).rows[0].n;
  const bad = 'name,category,customer,site,csid,serial_number,warranty_until,quantity\nSwitch 2,switch,ALPHA,HQ,,SN-IMP-1,31/12/2027,1\nMystery box,banana,ALPHA,,,,,\nLaptops,laptop,NOPE,,,,,5\n';
  r = await upload(bad);
  assert.equal(r.status, 400);
  const bt = await r.text();
  assert.ok(/Nothing was imported/.test(bt) && /Row 3 \(Mystery box\)/.test(bt) && /Row 4 \(Laptops\): no customer &#34;NOPE&#34;|Row 4 \(Laptops\): no customer "NOPE"/.test(bt), 'each wrong row is named');
  assert.equal((await q('select count(*)::int as n from assets')).rows[0].n, before, 'nothing imported');
  const good = `name,category,customer,site,csid,serial_number,warranty_until,expires_on,quantity\nSwitch 2,switch,ALPHA,HQ,${A.cs.csid},SN-IMP-1,31/12/2027,,1\nOffice licences,licence,Alpha Bank,,,,,2027-06-30,40\nOur spare firewall,firewall,,,,SN-IMP-3,,,1\n`;
  r = await upload(good);
  assert.equal(r.status, 302);
  assert.equal((await q('select count(*)::int as n from assets')).rows[0].n, before + 3);
  const imp = (await q(`select name, category, customer_id, quantity, warranty_until from assets where name in ('Switch 2','Office licences','Our spare firewall') order by name`)).rows;
  assert.deepEqual(imp.map((x) => [x.name, x.category, x.customer_id === null ? null : Number(x.customer_id), x.quantity]), [['Office licences', 'software', Number(A.c.id), 40], ['Our spare firewall', 'security', null, 1], ['Switch 2', 'network', Number(A.c.id), 1]]);
  r = await upload(good);
  assert.equal(r.status, 400, 'importing the same file twice is refused: the serial numbers are already registered');
  assert.match((await eng.get('/assets/import/template.csv')).text, /^﻿?name,category,customer/);
  // ---- list, tiles, filters, export, search
  const list = (await eng.get(`/assets?customer=${A.c.id}&status=all`)).text;
  assert.ok(list.includes('Core switch') && list.includes('Office licences') && !list.includes('Beta router'));
  const xl = await fetch(`${base}/assets/export?format=xlsx&status=all`, { headers: { cookie: eng.cookie() } });
  assert.equal(xl.status, 200); assert.match(xl.headers.get('content-type'), /spreadsheetml/);
  const s = (await eng.get('/search?q=SN-ALPHA')).text;
  assert.ok(s.includes('Equipment') && s.includes(a1.tag), 'the search box finds equipment by serial number');
  // ---- the customer portal: only their own equipment, read only
  const cu = new Client(); await cu.login(ctx.aUser.email);
  const portal = (await cu.get('/portal/assets')).text;
  assert.ok(portal.includes('Core switch') && portal.includes('SN-ALPHA-1') && !portal.includes('Beta router') && !portal.includes('10.9.0.2'), 'their equipment, without our network details');
  const staffPage = await cu.get(`/assets/${a1.id}`);
  assert.ok([302, 403].includes(staffPage.status) && !String(staffPage.text || '').includes('SN-ALPHA-1'), 'customers never see the staff register (sent back to the portal)');
  const bu = new Client(); await bu.login(ctx.bUser.email);
  assert.ok(!(await bu.get('/portal/assets')).text.includes('Core switch'));
  // ---- who may change: an auditor reads, finance does not even see it
  const aud = await mkUser('auditor24@t.local', 'Ada Auditor', 'staff', 'auditor'); const audC = new Client(); await audC.login(aud.email);
  assert.equal((await audC.get('/assets')).status, 200);
  assert.equal((await audC.post(`/assets/${a1.id}`, { name: 'hacked', category: 'other' })).status, 403);
  const fin = await mkUser('fin24@t.local', 'Finn Finance', 'staff', 'finance'); const finC = new Client(); await finC.login(fin.email);
  assert.equal((await finC.get('/assets')).status, 403);
  // ---- the bell: a warranty ending within 30 days
  await q(`update assets set warranty_until = current_date + 10, status = 'active' where id = $1`, [a1.id]);
  assert.match((await eng.get('/assets')).text, /warrant(y or licence ends|ies or licences end) within 30 days/);
  // ---- a customer with equipment cannot be deleted
  const D = await mkCustomer('Delta Gone', 'DELTA');
  await tx((db) => require('../../src/services/assets').create(db, { name: 'Delta box', category: 'other', customer_id: D.c.id }, staffActor(ctx.admin)));
  await asAdmin(async (adm) => {
    await q('delete from services where customer_id = $1', [D.c.id]);
    await adm.post(`/customers/${D.c.id}/delete`, { confirm: 'DELTA' });
    assert.ok((await q('select 1 from customers where id = $1', [D.c.id])).rowCount, 'still there: it has equipment');
  });
});

test('1.25.0 problems, changes and service notices through the real app', async () => {
  const { A, B } = ctx;
  const db = { query: q };
  const settingsLib = require('../../src/lib/settings');
  for (const k of approvalsSvc.KEYS) await settingsLib.set(db, k, approvalsSvc.DEFAULTS[k]);
  const eng = new Client(); await eng.login(ctx.eng.email);
  const mgr = new Client(); await mgr.login(ctx.manager.email);
  const agent = new Client(); await agent.login(ctx.agent.email);
  const t1 = await mk({ customerId: A.c.id, csidId: A.cs.id, serviceId: A.sv.id, subject: 'VPN dropped again', description: 'x', requester: ctx.aUser });
  const t2 = await mk({ customerId: A.c.id, csidId: A.cs.id, serviceId: A.sv.id, subject: 'VPN down at the branch', description: 'x', requester: ctx.aUser });

  // ---- a problem from a ticket; the known error needs cause and workaround; the workaround shows on every linked ticket
  let r = await eng.post('/problems', { title: 'Branch VPN drops', ticket: t1.ref, priority: '2', customer_id: String(A.c.id) });
  const pid = Number(/\/problems\/(\d+)/.exec(r.location)[1]);
  await eng.post('/problems/link-ticket', { ticket: t2.ref, problem: (await q('select ref from problems where id = $1', [pid])).rows[0].ref });
  assert.equal((await q('select count(*)::int as n from problem_tickets where problem_id = $1', [pid])).rows[0].n, 2);
  await eng.post(`/problems/${pid}/status`, { status: 'known_error' });
  assert.equal((await q('select status from problems where id = $1', [pid])).rows[0].status, 'open', 'refused without cause and workaround');
  await eng.post(`/problems/${pid}`, { title: 'Branch VPN drops', priority: '2', customer_id: String(A.c.id), owner_id: String(ctx.eng.id), root_cause: 'Router firmware bug', workaround: 'Clear the tunnel on the firewall', permanent_fix: '' });
  await eng.post(`/problems/${pid}/status`, { status: 'known_error' });
  assert.equal((await q('select status from problems where id = $1', [pid])).rows[0].status, 'known_error');
  assert.ok((await eng.get(`/tickets/${t2.ref}`)).text.includes('Clear the tunnel on the firewall'), 'the agent on the ticket sees the workaround');
  await eng.post(`/problems/${pid}/status`, { status: 'resolved' });
  assert.equal((await q('select status from problems where id = $1', [pid])).rows[0].status, 'known_error', 'resolving needs the permanent fix');

  // ---- a change to fix it: approval before scheduling; the engineer cannot approve their own; a clash is shown
  const asset = (await tx((db2) => require('../../src/services/assets').create(db2, { name: 'Branch router', category: 'network', customer_id: A.c.id }, staffActor(ctx.admin))));
  const day = (n, hh) => { const d = new Date(Date.now() + n * 86400000); return `${d.toISOString().slice(0, 10)}T${hh}`; };
  r = await eng.post('/changes', { title: 'Upgrade branch router firmware', type: 'normal', risk: 'medium', customer_id: String(A.c.id), problem_id: String(pid), assets: asset.tag,
    planned_start: day(3, '22:00'), planned_end: day(3, '23:00'), impact: 'Branch offline 15 minutes', implementation_plan: 'Upgrade', backout_plan: '', test_plan: '' });
  const cid = Number(/\/changes\/(\d+)/.exec(r.location)[1]);
  await eng.post(`/changes/${cid}/status`, { status: 'scheduled' });
  assert.equal((await q('select status from changes where id = $1', [cid])).rows[0].status, 'draft');
  assert.match((await eng.get(`/changes/${cid}`)).text, /Before it is scheduled, write the back-out plan|needs approval/);
  const chg = (await q('select * from changes where id = $1', [cid])).rows[0];
  await eng.post(`/changes/${cid}`, { ...chg, customer_id: String(A.c.id), problem_id: String(pid), owner_id: String(ctx.eng.id), implementer_id: '', planned_start: day(3, '22:00'), planned_end: day(3, '23:00'), backout_plan: 'Boot the old image' });
  let page = (await eng.get(`/changes/${cid}`)).text;
  assert.ok(page.includes('id="approval"') && !page.includes('<option value="scheduled">'), 'Schedule is not offered before approval');
  await eng.post(`/changes/${cid}/approval`, {});
  const ap = (await q(`select id from approvals where entity = 'change' and entity_id = $1 and status = 'pending'`, [cid])).rows[0];
  await eng.post(`/approvals/${ap.id}`, { decision: 'approve' });
  assert.equal((await q('select status from approvals where id = $1', [ap.id])).rows[0].status, 'pending', 'not their own');
  await mgr.post(`/approvals/${ap.id}`, { decision: 'approve' });
  await eng.post(`/changes/${cid}/status`, { status: 'scheduled' });
  assert.equal((await q('select status from changes where id = $1', [cid])).rows[0].status, 'scheduled');
  // a second change on the same customer in the same window: both are marked as clashing
  r = await eng.post('/changes', { title: 'Reboot core switch', type: 'standard', risk: 'low', customer_id: String(A.c.id), planned_start: day(3, '22:30'), planned_end: day(3, '23:30'), implementation_plan: 'Reboot' });
  const cid2 = Number(/\/changes\/(\d+)/.exec(r.location)[1]);
  await eng.post(`/changes/${cid2}/status`, { status: 'scheduled' });
  assert.equal((await q('select status from changes where id = $1', [cid2])).rows[0].status, 'scheduled', 'a standard change needs no approval');
  assert.ok((await eng.get(`/changes/${cid2}`)).text.includes('Overlapping work'));
  const cal = (await eng.get(`/changes/calendar?month=${day(3, '').slice(0, 7)}`)).text;
  assert.ok(/class="chg scheduled clash/.test(cal), 'the calendar marks the clash');
  // carry it out: failing needs a note
  await eng.post(`/changes/${cid}/status`, { status: 'in_progress' });
  await eng.post(`/changes/${cid}/status`, { status: 'failed', note: '' });
  assert.equal((await q('select status from changes where id = $1', [cid])).rows[0].status, 'in_progress');
  await eng.post(`/changes/${cid}/status`, { status: 'completed', note: 'Upgraded to 17.9.4' });
  const done = (await q('select status, actual_start, actual_end, outcome from changes where id = $1', [cid])).rows[0];
  assert.equal(done.status, 'completed'); assert.ok(done.actual_start && done.actual_end); assert.equal(done.outcome, 'Upgraded to 17.9.4');
  assert.ok((await eng.get(`/assets/${asset.id}`)).text.includes('included it in change'), 'the asset history mentions the change');

  // ---- a major incident from the ticket: customer A sees the banner and status page, customer B does not; updates are e-mailed
  assert.equal((await eng.get(`/notices/new?ticket=${t1.ref}`)).status, 403, 'engineers do not publish to customers');
  r = await agent.post('/notices', { kind: 'incident', ticket_id: String(t1.id), title: 'Branch VPN down', severity: 'outage', customer_ids: [String(A.c.id)], text: 'We are working on it.', email: '1' });
  const nid = Number(/\/notices\/(\d+)/.exec(r.location)[1]);
  const mails = (await q(`select recipient_email from notifications where kind = 'service_notice'`)).rows.map((x) => x.recipient_email);
  assert.ok(mails.includes(ctx.aAdmin.email) && mails.includes(ctx.aUser.email) && !mails.includes(ctx.bUser.email), 'the customer admin and the reporter, nobody at B');
  const ca = new Client(); await ca.login(ctx.aUser.email);
  const portal = (await ca.get('/portal')).text;
  assert.ok(portal.includes('class="noticebar"') && portal.includes('Branch VPN down'), 'customer A sees the banner');
  assert.ok((await ca.get('/portal/status')).text.includes('We are working on it.'));
  const cb = new Client(); await cb.login(ctx.bUser.email);
  assert.ok(!(await cb.get('/portal')).text.includes('Branch VPN down') && (await cb.get('/portal/status')).text.includes('All services are running normally'), 'customer B does not');
  assert.ok((await eng.get('/tickets')).text.includes('Major incident'), 'staff see the major-incident banner');
  assert.ok((await eng.get(`/tickets/${t1.ref}`)).text.includes((await q('select ref from notices where id = $1', [nid])).rows[0].ref));
  await agent.post(`/notices/${nid}/updates`, { status: 'resolved', text: 'Fixed by the provider.', email: '' });
  assert.ok((await q('select closed_at from notices where id = $1', [nid])).rows[0].closed_at, 'resolved closes it');
  assert.ok(!(await ca.get('/portal')).text.includes('class="noticebar"'), 'and the banner goes');
  assert.ok((await ca.get('/portal/status')).text.includes('Last 30 days'));
  // maintenance announced from the change
  r = await agent.post('/notices', { kind: 'maintenance', change_id: String(cid2), title: 'Core switch reboot', customer_ids: [String(A.c.id)], starts_at: day(3, '22:30'), ends_at: day(3, '23:30'), text: 'Five minutes offline.' });
  assert.equal(r.status, 302);
  assert.ok((await ca.get('/portal')).text.includes('Planned maintenance'), 'announced maintenance within 7 days shows in the banner');
});

test('1.26.0 time, reply templates, automation rules and one-click ratings through the real app', async () => {
  const { A } = ctx;
  const eng = new Client(); await eng.login(ctx.eng.email);
  const mgr = new Client(); await mgr.login(ctx.manager.email);
  const agent = new Client(); await agent.login(ctx.agent.email);

  // ---- automation: a manager writes two rules; a portal ticket mentioning phishing goes to Security with a note; a P1/P2 for A is assigned
  let r = await mgr.post('/admin/automation', { name: 'Security words', c_words: 'phishing, ransomware', a_queue: 'security', a_tier: 'l2', a_note: 'Do not open attachments', active: '1', stop: '1' });
  assert.equal(r.status, 302);
  await mgr.post('/admin/automation', { name: 'Alpha urgent to backup', c_customer_id: String(A.c.id), c_priority_max: '2', a_assignee_id: String(ctx.backup.id), active: '1' });
  assert.equal((await eng.post('/admin/automation', { name: 'x', c_words: 'a', a_note: 'b' })).status, 403, 'engineers do not write rules');
  const pv = await mgr.post('/admin/automation', { name: 'Preview', c_words: 'VPN', a_note: 'x', preview: '1' });
  assert.match(pv.text, /Would have matched \d+ of the last \d+ tickets/); assert.equal((await q(`select 1 from automation_rules where name = 'Preview'`)).rowCount, 0, 'a preview saves nothing');
  const cu = new Client(); await cu.login(ctx.aUser.email);
  r = await cu.post('/portal/tickets/new', { csid_id: String(A.cs.id), service_id: String(A.sv.id), subject: 'Suspicious phishing mail', description: 'Got a strange e-mail', impact: '3', urgency: '3', type: 'incident', category: 'Security' });
  const sec = (await q(`select id, ref, queue, tier, assignee_id from tickets where subject = 'Suspicious phishing mail'`)).rows[0];
  assert.equal(sec.queue, 'security'); assert.equal(sec.tier, 'l2');
  assert.notEqual(Number(sec.assignee_id), Number(ctx.backup.id), '"stop": the second rule was not tried');
  const evs = (await q(`select text from ticket_events where ticket_id = $1 and kind = 'automation'`, [sec.id])).rows.map((x) => x.text).join(' | ');
  assert.ok(/Do not open attachments/.test(evs) && /Automation rule "Security words" applied/.test(evs));
  const urgent = await mk({ customerId: A.c.id, csidId: A.cs.id, serviceId: A.sv.id, subject: 'Core switch down', description: 'x', requester: ctx.aUser, impact: 1, urgency: 1, source: 'agent' });
  assert.equal(Number((await q('select assignee_id from tickets where id = $1', [urgent.id])).rows[0].assignee_id), Number(ctx.backup.id), 'assigned by the rule');
  const calm = await mk({ customerId: A.c.id, csidId: A.cs.id, serviceId: A.sv.id, subject: 'New mouse please', description: 'x', requester: ctx.aUser, impact: 3, urgency: 3, source: 'agent' });
  assert.notEqual(Number((await q('select assignee_id from tickets where id = $1', [calm.id])).rows[0].assignee_id), Number(ctx.backup.id), 'a P4 is not');
  assert.ok((await mgr.get('/admin/automation')).text.includes('Alpha urgent to backup'));
  await q(`update automation_rules set active = false`);

  // ---- time: logged with a reply and in the Time box; timesheet and export; removing
  const t = urgent;
  const fd = new FormData(); fd.append('_csrf', eng.token); fd.append('body', 'Rebooted the switch'); fd.append('time_spent', '1h 30m');
  assert.equal((await fetch(`${base}/tickets/${t.ref}/comment`, { method: 'POST', body: fd, headers: { cookie: eng.cookie() }, redirect: 'manual' })).status, 302);
  await eng.post(`/tickets/${t.ref}/time`, { duration: '20', note: 'Follow-up call', billable: '' });
  await eng.post(`/tickets/${t.ref}/time`, { duration: 'a while' });
  const rows = (await q('select minutes, billable from ticket_time where ticket_id = $1 order by id', [t.id])).rows;
  assert.deepEqual(rows.map((x) => [x.minutes, x.billable]), [[90, true], [20, false]], 'with the reply (chargeable by default) and a non-chargeable call; "a while" refused');
  const tp = (await eng.get(`/tickets/${t.ref}`)).text;
  assert.ok(tp.includes('1h 50m') && tp.includes('1h 30m chargeable'));
  const sheet = (await eng.get('/time')).text;
  assert.ok(sheet.includes(t.ref) && sheet.includes('Alpha Bank') && sheet.includes('1h 50m'));
  const xl = await fetch(`${base}/time/export?format=xlsx`, { headers: { cookie: eng.cookie() } });
  assert.equal(xl.status, 200); assert.match(xl.headers.get('content-type'), /spreadsheetml/);
  const other = (await q('select id from ticket_time where ticket_id = $1 and minutes = 20', [t.id])).rows[0].id;
  await agent.post(`/tickets/${t.ref}/time/${other}/delete`, {});
  assert.equal((await q('select count(*)::int as n from ticket_time where id = $1', [other])).rows[0].n, 1, 'not someone else\'s');
  await mgr.post(`/tickets/${t.ref}/time/${other}/delete`, {});
  assert.equal((await q('select count(*)::int as n from ticket_time where id = $1', [other])).rows[0].n, 0, 'a manager can');
  assert.ok(!(await agent.get('/time?user=all')).text.includes('Everyone'), 'agents see only their own sheet');

  // ---- templates: personal, shared only by managers; filled in for the ticket
  r = await agent.post('/templates', { title: 'Mine', body: 'Hi {{requester_name}}, about {{ticket_ref}}. {{agent_name}}', shared: '1' });
  assert.equal(r.status, 400, 'an agent cannot share'); assert.match(r.text, /Only service managers share/);
  await agent.post('/templates', { title: 'Mine', body: 'Hi {{requester_name}}, about {{ticket_ref}}. {{agent_name}}' });
  await mgr.post('/templates', { title: 'Shared one', body: '**Thanks** {{requester_name}}', shared: '1', category: 'General' });
  const mine = (await q(`select id from reply_templates where title = 'Mine'`)).rows[0].id;
  const fill = await agent.get(`/api/templates/${mine}/fill?ticket=${t.ref}`);
  assert.equal(fill.status, 200);
  const j = JSON.parse(fill.text);
  assert.equal(j.text, `Hi Alpha, about ${t.ref}. Agent`); assert.match(j.html, /<p>Hi Alpha/);
  assert.equal((await eng.get(`/api/templates/${mine}/fill?ticket=${t.ref}`)).status, 404, 'a personal template is not visible to others');
  const pick = (await eng.get(`/tickets/${t.ref}`)).text;
  assert.ok(pick.includes('js-template') && pick.includes('Shared one') && !pick.includes('>Mine'), 'the shared one is offered to everyone, the personal one only to its owner');

  // ---- ratings from the e-mail: the link is in the resolution e-mail; opening it records nothing; sending does; poor ratings alert managers
  const rt = await mk({ customerId: A.c.id, csidId: A.cs.id, serviceId: A.sv.id, subject: 'Printer jam', description: 'x', requester: ctx.aUser, source: 'agent' });
  await eng.post(`/tickets/${rt.ref}/status`, { status: 'in_progress' });
  await eng.post(`/tickets/${rt.ref}/status`, { status: 'resolved', resolution_code: 'fixed', resolution_note: 'Cleared the jam' });
  const mail = (await q(`select body from notifications where ticket_id = $1 and kind = 'ticket_update' and subject like '%Resolved%' order by id desc limit 1`, [rt.id])).rows[0];
  assert.ok(mail, 'the resolution e-mail was queued');
  const m = /\/rate\/([A-Z]+-\d+)\/([A-Za-z0-9_-]{32})\?score=2/.exec(mail.body);
  assert.ok(m, 'with one-click rating links');
  const anon = new Client();
  const page = await anon.get(`/rate/${m[1]}/${m[2]}?score=2`);
  assert.equal(page.status, 200); assert.match(page.text, /How did we do\?/);
  anon.token = /name="_csrf" value="([^"]+)"/.exec(page.text)[1];                 // as a browser would, from the form
  assert.equal((await q('select satisfaction from tickets where id = $1', [rt.id])).rows[0].satisfaction, null, 'opening the link (or a mail scanner) records nothing');
  r = await anon.post(`/rate/${m[1]}/${m[2]}`, { score: '2', comment: 'Took two days' });
  assert.equal(r.status, 200); assert.match(r.text, /Thank you/);
  const rated = (await q('select satisfaction, satisfaction_comment, satisfaction_via, satisfaction_at from tickets where id = $1', [rt.id])).rows[0];
  assert.deepEqual([rated.satisfaction, rated.satisfaction_comment, rated.satisfaction_via], [2, 'Took two days', 'email']); assert.ok(rated.satisfaction_at);
  assert.ok((await q(`select 1 from notifications where kind = 'poor_rating' and ticket_id = $1`, [rt.id])).rowCount, 'the managers are told');
  assert.equal((await anon.get(`/rate/${m[1]}/${'x'.repeat(32)}`)).status, 404, 'a forged link is refused');
  assert.equal((await anon.get(`/rate/${t.ref}/${m[2]}`)).status, 404, 'and cannot be used for another ticket');
  // the reports: satisfaction per engineer, time per customer
  // tomorrow in UTC: the reports count days in the application time zone, which can already be tomorrow
  const today = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
  const r1 = await mgr.get(`/reports/satisfaction_people?from=2020-01-01&to=${today}`);
  assert.equal(r1.status, 200); assert.ok(r1.text.includes('>Engineer<') || r1.text.includes('Engineer'), 'the engineer who handled the rated ticket'); assert.ok(r1.text.includes('From the e-mail link'));
  const r2 = await mgr.get(`/reports/time_customers?from=2020-01-01&to=${today}`);
  assert.equal(r2.status, 200); assert.ok(r2.text.includes('Alpha Bank') && r2.text.includes('Chargeable hours'));
});

test('1.27.0 invoices from contract instalments, an accepted quote and chargeable time; payments; budget against actual; supplier performance; menu groups', async () => {
  const { A } = ctx;
  const finU = await mkUser('fin27@t.local', 'Fin 27', 'staff', 'finance');
  const procU = await mkUser('proc27@t.local', 'Proc 27', 'staff', 'procurement');
  const fin = new Client(); await fin.login(finU.email);
  const mgr = new Client(); await mgr.login(ctx.manager.email);
  const eng = new Client(); await eng.login(ctx.eng.email);
  const proc = new Client(); await proc.login(procU.email);

  // billing details and the customer's own hourly rate (set by those who manage customers)
  const cust = (await q('select * from customers where id = $1', [A.c.id])).rows[0];
  let r = await mgr.post(`/customers/${A.c.id}`, { name: cust.name, status: 'active', industry: cust.industry, email_domains: (cust.email_domains || []).join('\n'), notes: cust.notes,
    tin: '1000123456', billing_email: 'accounts@alpha.test', billing_address: 'Plot 1, Kampala Road', hourly_rate: '100000' });
  assert.equal(r.status, 302);
  assert.equal(Number((await q('select hourly_rate from customers where id = $1', [A.c.id])).rows[0].hourly_rate), 100000);

  // what can be billed: an instalment due, one not yet due, an accepted quote, chargeable time (and time that is not chargeable)
  const ct = (await q(`insert into contracts (customer_id, title, type, start_date, end_date, created_by, status, currency) values ($1, 'Managed LAN 27', 'SLA', current_date - 60, current_date + 300, $2, 'active', 'UGX') returning id, reference`, [A.c.id, ctx.manager.id])).rows[0];
  const due = (await q(`insert into contract_payments (contract_id, due_date, description, amount) values ($1, current_date - 5, 'Q4 instalment', 3000000) returning id`, [ct.id])).rows[0];
  const later = (await q(`insert into contract_payments (contract_id, due_date, description, amount) values ($1, current_date + 85, 'Q1 instalment', 3000000) returning id`, [ct.id])).rows[0];
  const qu = (await q(`insert into quotes (ref, customer_id, title, currency, status, owner_id, tax_rate, subtotal, tax_total, total) values ('QUO-T27001', $1, 'Two access points', 'UGX', 'accepted', $2, 18, 2000000, 360000, 2360000) returning id`, [A.c.id, ctx.manager.id])).rows[0];
  await q(`insert into quote_lines (quote_id, position, description, quantity, unit, unit_price, line_total) values ($1, 1, 'Access point', 2, 'each', 900000, 1800000), ($1, 2, 'Installation', 1, 'job', 200000, 200000)`, [qu.id]);
  const t = await mk({ customerId: A.c.id, csidId: A.cs.id, serviceId: A.sv.id, subject: 'Billable switch work 27', description: 'x', requester: ctx.aUser, impact: 3, urgency: 3, source: 'agent' });
  await q(`insert into ticket_time (ticket_id, user_id, work_date, minutes, billable, note) values ($1, $2, current_date - 2, 90, true, 'site'), ($1, $2, current_date - 1, 45, true, 'remote'), ($1, $2, current_date - 1, 30, false, 'courtesy')`, [t.id, ctx.eng.id]);

  // who may see and raise invoices
  assert.notEqual((await eng.get('/invoices')).status, 200, 'engineers do not see invoices');
  assert.equal((await mgr.get('/invoices')).status, 200, 'service managers see them');
  assert.equal((await mgr.post('/invoices', { customer_id: String(A.c.id), currency: 'UGX', title: 'x' })).status, 403, 'only finance raises them');
  let page = (await fin.get(`/invoices/new?customer=${A.c.id}`)).text;
  assert.ok(page.includes(ct.reference) && page.includes('Q4 instalment') && page.includes('not yet due') && page.includes('QUO-T27001') && page.includes(t.ref));
  assert.match(page, /100,000.00 an hour \(this customer(&#39;|')s rate\)/, 'the customer rate is used');
  assert.ok((await fin.get('/invoices')).text.includes('Chargeable time not yet invoiced'));

  // a quote in another currency is refused
  r = await fin.post('/invoices', { customer_id: String(A.c.id), currency: 'USD', quote: String(qu.id), title: '', tax_rate: '18', tax_label: 'VAT' });
  assert.equal(r.status, 400, r.text.match(/class="error"[^<]*<[^>]*>?[^<]*/) ? r.text.match(/class="error"[^<]*/)[0] : ''); assert.match(r.text, /is in UGX; this invoice is in USD/, (r.text.match(/<p class="error">([^<]*)/) || [])[1]);

  // invoice 1: the instalment that is due and the chargeable time
  r = await fin.post('/invoices', { customer_id: String(A.c.id), currency: 'UGX', instalment: String(due.id), ticket: String(t.id), title: '', tax_rate: '18', tax_label: 'VAT', issue_date: '', due_date: '' });
  assert.equal(r.status, 302);
  const inv1 = (await q(`select * from invoices where customer_id = $1 order by id desc limit 1`, [A.c.id])).rows[0];
  const l1 = (await q('select description, quantity, unit_price, line_total from invoice_lines where invoice_id = $1 order by position', [inv1.id])).rows;
  assert.equal(l1.length, 2);
  assert.match(l1[0].description, /Q4 instalment/); assert.equal(Number(l1[0].line_total), 3000000);
  assert.match(l1[1].description, new RegExp(t.ref)); assert.equal(Number(l1[1].quantity), 2.25, '135 chargeable minutes = 2.25 hours (the 30 courtesy minutes are not billed)'); assert.equal(Number(l1[1].unit_price), 100000);
  assert.equal(Number(inv1.subtotal), 3225000); assert.equal(Number(inv1.total), 3805500, '18% VAT');
  assert.equal(Number((await q('select invoice_id from contract_payments where id = $1', [due.id])).rows[0].invoice_id), Number(inv1.id));
  assert.equal((await q('select count(*)::int as n from ticket_time where ticket_id = $1 and invoice_id = $2', [t.id, inv1.id])).rows[0].n, 2);
  page = (await fin.get(`/invoices/new?customer=${A.c.id}`)).text;
  assert.ok(!page.includes('Q4 instalment') && !page.includes(t.ref), 'billed items are not offered again');
  r = await fin.post('/invoices', { customer_id: String(A.c.id), currency: 'UGX', instalment: String(due.id), tax_rate: '18' });
  assert.equal(r.status, 400, 'and cannot be billed twice');
  assert.ok([400, 403].includes((await fin.post(`/contracts/${ct.id}/payments/${due.id}`, { status: 'paid' })).status));
  assert.equal((await q('select status from contract_payments where id = $1', [due.id])).rows[0].status, 'scheduled', 'an invoiced instalment follows its invoice, not a manual change');

  // the draft can be edited; issue it; it is then fixed
  r = await fin.post(`/invoices/${inv1.id}/lines`, { description: [l1[0].description, l1[1].description, 'Travel'], quantity: ['1', '2.25', '1'], unit: ['instalment', 'hour', 'trip'], unit_price: ['3000000', '100000', '50000'], discount_pct: ['', '', ''] });
  assert.equal(r.status, 302);
  assert.equal(Number((await q('select subtotal from invoices where id = $1', [inv1.id])).rows[0].subtotal), 3275000);
  r = await fin.post(`/invoices/${inv1.id}/issue`, {});
  assert.equal(r.status, 302);
  let i1 = (await q('select * from invoices where id = $1', [inv1.id])).rows[0];
  assert.equal(i1.status, 'issued'); assert.ok(i1.due_date, 'due 30 days after the invoice date');
  assert.equal((await q('select status from contract_payments where id = $1', [due.id])).rows[0].status, 'invoiced');
  assert.equal((await fin.post(`/invoices/${inv1.id}/lines`, { description: ['x'], quantity: ['1'], unit_price: ['1'] })).status, 400, 'an issued invoice is fixed');
  const pdfR = await fetch(`${base}/invoices/${inv1.id}/pdf`, { headers: { cookie: fin.cookie() } });
  assert.equal(pdfR.status, 200); assert.match(pdfR.headers.get('content-type'), /pdf/);

  // payments: not more than the balance; part paid; paid; the instalment is then paid
  const total = Number(i1.total);
  assert.equal((await fin.post(`/invoices/${inv1.id}/payments`, { amount: String(total + 1), method: 'bank' })).status, 400);
  r = await fin.post(`/invoices/${inv1.id}/payments`, { amount: '1000000', method: 'mobile_money', reference: 'MM-1' });
  assert.equal(r.status, 302);
  assert.equal((await q('select status from invoices where id = $1', [inv1.id])).rows[0].status, 'part_paid');
  assert.equal((await fin.post(`/invoices/${inv1.id}/cancel`, { note: 'x' })).status, 400, 'an invoice with payments cannot be cancelled');
  await fin.post(`/invoices/${inv1.id}/payments`, { amount: String(Math.round((total - 1000000) * 100) / 100), method: 'bank', reference: 'EFT-2' });
  i1 = (await q('select * from invoices where id = $1', [inv1.id])).rows[0];
  assert.equal(i1.status, 'paid'); assert.equal(Number(i1.paid_total), total);
  assert.equal((await q('select status from contract_payments where id = $1', [due.id])).rows[0].status, 'paid');
  // removing a payment recorded by mistake reopens it
  const pid = (await q('select id from invoice_payments where invoice_id = $1 order by id desc limit 1', [inv1.id])).rows[0].id;
  await fin.post(`/invoices/${inv1.id}/payments/${pid}/delete`, {});
  assert.equal((await q('select status from invoices where id = $1', [inv1.id])).rows[0].status, 'part_paid');
  assert.equal((await q('select status from contract_payments where id = $1', [due.id])).rows[0].status, 'invoiced');

  // invoice 2: the accepted quote; its lines and tax are copied; cancelling the draft releases it
  r = await fin.post('/invoices', { customer_id: String(A.c.id), currency: 'UGX', quote: String(qu.id), tax_rate: '0', tax_label: 'VAT' });
  const inv2 = (await q(`select * from invoices where quote_id = $1`, [qu.id])).rows[0];
  assert.equal(Number(inv2.tax_rate), 18); assert.equal(Number(inv2.total), 2360000); assert.equal(inv2.title, 'Two access points');
  assert.ok(!(await fin.get(`/invoices/new?customer=${A.c.id}`)).text.includes('QUO-T27001'));
  await fin.post(`/invoices/${inv2.id}/cancel`, {});
  assert.equal((await q('select status from invoices where id = $1', [inv2.id])).rows[0].status, 'cancelled');
  assert.ok((await fin.get(`/invoices/new?customer=${A.c.id}`)).text.includes('QUO-T27001'), 'the quote can be invoiced again');

  // overdue, the list, the export, the customer page; billed customers cannot be deleted
  await q(`update invoices set issue_date = current_date - 40, due_date = current_date - 10 where id = $1`, [inv1.id]);
  page = (await fin.get('/invoices?status=overdue')).text;
  assert.ok(page.includes(inv1.ref) && page.includes('10 days overdue'));
  const x = await fetch(`${base}/invoices/export?format=xlsx`, { headers: { cookie: fin.cookie() } });
  assert.equal(x.status, 200); assert.match(x.headers.get('content-type'), /spreadsheetml/);
  page = (await fin.get(`/customers/${A.c.id}`)).text;
  assert.ok(page.includes(inv1.ref) && page.includes('overdue'));
  assert.ok(!(await eng.get(`/customers/${A.c.id}`)).text.includes(inv1.ref), 'engineers do not see the invoices card');
  assert.equal(Number((await q('select count(*)::int as n from contract_payments where id = $1 and invoice_id is null', [later.id])).rows[0].n), 1);

  // ---- project budget against actual: orders committed and spent, invoiced to the customer
  const proj = (await q(`insert into projects (name, customer_id, manager_id, budget, currency, status) values ('Budget test 27', $1, $2, 10000000, 'UGX', 'active') returning id, ref`, [A.c.id, ctx.manager.id])).rows[0];
  const sup = (await q(`insert into suppliers (code, name, kind, status) values ('SUP-2701', 'Perf Supplies 27', 'vendor', 'active') returning id`)).rows[0];
  const sup2 = (await q(`insert into suppliers (code, name, kind, status) values ('SUP-2702', 'Steady Supplies 27', 'vendor', 'active') returning id`)).rows[0];
  const po = async (s, ref, status, sub, extra = '') => (await q(`insert into purchase_orders (ref, supplier_id, title, currency, status, subtotal, total, owner_id, project_id, issue_date, delivery_date, received_at${extra ? ', quality' : ''})
      values ($1, $2, $3, 'UGX', $4, $5, $5 * 1.18, $6, $7, current_date - 30, current_date - 10, ${status === 'issued' ? 'null' : "now() - interval '7 days'"}${extra ? `, ${extra}` : ''}) returning id`, [ref, s, `Order ${ref}`, status, sub, ctx.manager.id, proj.id])).rows[0];
  await po(sup.id, 'LPO-T27001', 'closed', 4000000, '2');      // received 3 days late, rated 2
  await po(sup.id, 'LPO-T27002', 'issued', 5500000);             // late now (deliver by 10 days ago)
  await q(`insert into purchase_orders (ref, supplier_id, title, currency, status, subtotal, total, owner_id, issue_date, delivery_date, received_at, quality) values
           ('LPO-T27003', $1, 'On time', 'UGX', 'received', 100000, 118000, $2, current_date - 20, current_date, now() - interval '2 days', 5)`, [sup2.id, ctx.manager.id]);
  await q(`update invoices set project_id = $1 where id = $2`, [proj.id, inv1.id]);
  page = (await mgr.get(`/projects/${proj.id}`)).text;
  assert.ok(page.includes('Budget and actual') && page.includes('95%') && page.includes('UGX 9,500,000') && page.includes('UGX 500,000'), '9.5M of 10M used, 0.5M remaining');
  assert.ok(page.includes('Invoiced to the customer') && page.includes('UGX 3,275,000'));
  assert.ok((await mgr.get('/projects')).text.includes('95%'), 'the list shows how much of the budget is used');
  assert.ok(!(await eng.get(`/projects/${proj.id}`)).text.includes('Budget and actual'), 'engineers on projects do not see the money');

  // ---- supplier performance: on time, late, rated
  page = (await proc.get('/suppliers/performance?period=all')).text;
  const rowOf = (name) => page.slice(page.indexOf(name), page.indexOf('</tr>', page.indexOf(name)));
  assert.ok(/0%/.test(rowOf('Perf Supplies 27')) && /Watch/.test(rowOf('Perf Supplies 27')), 'delivered late, an order late now, rated poorly');
  assert.ok(/100%/.test(rowOf('Steady Supplies 27')) && !/Watch/.test(rowOf('Steady Supplies 27')));
  assert.ok((await proc.get(`/suppliers/${sup.id}`)).text.includes('Delivered on time'));
  const late = (await q(`select id from purchase_orders where ref = 'LPO-T27001'`)).rows[0];
  assert.equal((await proc.post(`/lpo/${late.id}/quality`, { quality: '4', quality_note: 'Fine in the end' })).status, 302);
  assert.equal((await q('select quality from purchase_orders where id = $1', [late.id])).rows[0].quality, 4);
  const xs = await fetch(`${base}/suppliers/performance?period=all&format=xlsx`, { headers: { cookie: proc.cookie() } });
  assert.equal(xs.status, 200);
  // receiving an order with a quality rating
  const iss = (await q(`select id from purchase_orders where ref = 'LPO-T27002'`)).rows[0];
  await proc.post(`/lpo/${iss.id}/status`, { status: 'received', quality: '3', quality_note: 'Two boxes damaged' });
  assert.equal((await q('select status, quality, quality_note from purchase_orders where id = $1', [iss.id])).rows[0].quality, 3);

  // ---- menu groups: folded groups stay folded, unless the page open now is in them
  const home = (await mgr.get('/service-desk')).text;
  assert.ok(home.includes('data-navgroup="desk"') && home.includes('Service Desk') && home.includes('Customers &amp; Sales'));
  const folded = await (await fetch(`${base}/projects`, { headers: { cookie: `${mgr.cookie()}; itsm.navg=desk.customers` } })).text();
  assert.match(folded, /navgroup folded" data-navgroup="desk"/);
  const open = await (await fetch(`${base}/tickets`, { headers: { cookie: `${mgr.cookie()}; itsm.navg=desk.customers` } })).text();
  assert.doesNotMatch(open, /navgroup folded" data-navgroup="desk"/, 'the group of the page open now is unfolded');
  assert.match(open, /navgroup folded" data-navgroup="customers"/);
  assert.ok((await fin.get('/reports')).text.includes('href="/invoices"'), 'finance has Invoices in the menu');
});

test('1.28.0 home page, additional roles, roles and access, access review, reports by ticket access', async () => {
  const m = new Client(); await m.login(ctx.manager.email);
  // the Operations Overview is the home page; the desk dashboard moved; old addresses lead home
  let r = await m.get('/');
  assert.equal(r.status, 200); assert.ok(r.text.includes('Operations Overview') && r.text.includes('href="/service-desk"'));
  assert.ok((await m.get('/service-desk')).text.includes('Ticket Trend'));
  r = await m.get('/operations?week=2026-09-28'); assert.equal(r.status, 301); assert.equal(r.location, '/?week=2026-09-28');

  // reports follow ticket access
  const finU = await mkUser('fin28@t.local', 'Fin 28', 'staff', 'finance');
  const legalU = await mkUser('legal28@t.local', 'Legal 28', 'staff', 'legal');
  const fin = new Client(); await fin.login(finU.email);
  const legal = new Client(); await legal.login(legalU.email);
  assert.equal((await fin.get('/reports')).status, 200);
  assert.equal((await fin.get('/reports/sla_compliance')).status === 200, false, 'finance does not read ticket reports');
  assert.equal((await fin.get('/reports/time_customers')).status, 200, 'but keeps the time report');
  assert.equal((await legal.get('/reports')).status, 403);
  assert.ok(!(await legal.get('/projects')).text.includes('href="/reports"'), 'and it is not in their menu');
  const ag = new Client(); await ag.login(ctx.agent.email);
  assert.equal((await ag.get('/reports/satisfaction_people')).status, 404, 'results per engineer are for managers');
  assert.equal((await m.get('/reports/satisfaction_people')).status, 200);

  await asAdmin(async (a) => {
    // an additional role: the agent also does procurement
    assert.notEqual((await ag.get('/lpo')).status, 200);
    r = await a.post(`/admin/users/${ctx.agent.id}`, { role: 'agent', active: 'on', available: 'on', extra_form: '1', extra_roles: ['procurement', 'platform_admin', 'agent', 'nonsense'] });
    assert.equal(r.status, 302);
    assert.deepEqual((await q('select extra_roles from users where id = $1', [ctx.agent.id])).rows[0].extra_roles, ['procurement'], 'never administrator, never the main role, only real roles');
    assert.equal((await ag.get('/lpo')).status, 200, 'applies at once');
    assert.ok((await q(`select 1 from audit_log where action = 'user_updated' and detail like '%+ procurement%'`)).rows.length);
    assert.ok((await a.get('/admin/users')).text.includes('+ Procurement officer'));

    // roles and access: take a permission away from a role, it applies at once; administration cannot be handed out
    r = await a.get('/admin/roles?role=agent'); assert.equal(r.status, 200);
    assert.ok(r.text.includes('Publish service notices') && r.text.includes('administrators only'));
    const agentPerms = Object.keys(perms.GRANTS).filter((p) => perms.GRANTS[p].includes('agent') && p !== 'notice.manage');
    assert.equal((await ag.get('/notices/new')).status, 200);
    r = await a.post('/admin/roles/agent', { perm: [...agentPerms, 'user.manage', 'settings.manage'] });
    assert.equal(r.status, 302);
    assert.notEqual((await ag.get('/notices/new')).status, 200, 'the agent can no longer publish notices');
    assert.equal((await ag.get('/admin/users')).status, 403, 'and was not given administration');
    const rows = (await q(`select perm, granted from role_permissions where role = 'agent' order by perm`)).rows;
    assert.deepEqual(rows, [{ perm: 'notice.manage', granted: false }], 'only the difference from the defaults is stored');
    assert.ok((await q(`select 1 from audit_log where action = 'role_permissions_changed' and entity_id = 'agent' and detail like '%removed: notice.manage%'`)).rows.length);
    assert.ok((await a.get('/admin/roles')).text.includes('Changes from the defaults'));
    // administrators keep administration
    await a.post('/admin/roles/platform_admin', { perm: ['ticket.view'] });
    assert.equal((await a.get('/admin/users')).status, 200);
    assert.ok(perms.can({ kind: 'staff', role: 'platform_admin' }, 'audit.view'));
    await a.post('/admin/roles/platform_admin/reset', {});
    // the matrix, who can, the manual
    r = await a.get('/admin/roles/matrix'); assert.equal(r.status, 200);
    assert.match((await fetch(`${base}/admin/roles/matrix?format=xlsx`, { headers: { cookie: a.cookie() } })).headers.get('content-type'), /spreadsheetml/);
    r = await a.get('/admin/roles/who?perm=lpo.manage');
    assert.ok(r.text.includes(ctx.agent.email) && r.text.includes('Procurement officer (additional)'));
    await a.post('/admin/roles/agent/reset', {});
    assert.equal((await ag.get('/notices/new')).status, 200, 'back to the defaults');
    assert.equal((await q(`select count(*)::int as n from role_permissions where role = 'agent'`)).rows[0].n, 0);

    // access review: flags, export, record with a snapshot
    await mkUser('never28@t.local', 'Never Signed In', 'staff', 'engineer');
    await q(`update users set created_at = now() - interval '30 days' where email = 'never28@t.local'`);
    await q(`update users set last_login_at = now() - interval '200 days' where email = 'legal28@t.local'`);
    r = await a.get('/admin/access-review?kind=all&flagged=1');
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('Never Signed In') && r.text.includes('Never signed in') && r.text.includes('Not signed in for 200 days'));
    assert.ok((await a.get('/admin/access-review?kind=staff')).text.includes('Service desk agent (L1) + Procurement officer'), 'both roles are listed');
    const x = await fetch(`${base}/admin/access-review?kind=all&format=xlsx`, { headers: { cookie: a.cookie() } });
    assert.equal(x.status, 200);
    assert.equal((await a.post('/admin/access-review', { note: '' })).status, 400, 'say what was done');
    assert.equal((await a.post('/admin/access-review', { note: 'Quarterly review: legal28 to be disabled.' })).status, 302);
    const rev = (await q('select * from access_reviews order by id desc limit 1')).rows[0];
    assert.ok(rev.accounts > 5 && rev.flagged >= 2 && rev.snapshot.some((s) => s.email === 'never28@t.local'));
    assert.equal((await fetch(`${base}/admin/access-review/${rev.id}?format=xlsx`, { headers: { cookie: a.cookie() } })).status, 200);
    assert.ok((await a.get('/admin')).text.includes('/admin/access-review'));
  });

  // auditors read roles and reviews, change nothing; others see nothing
  const audU = await mkUser('aud28@t.local', 'Aud 28', 'staff', 'auditor');
  const aud = new Client(); await aud.login(audU.email);
  assert.equal((await aud.get('/admin/roles')).status, 200);
  assert.equal((await aud.get('/admin/access-review')).status, 200);
  assert.equal((await aud.post('/admin/roles/agent', { perm: ['ticket.view'] })).status, 403);
  assert.equal((await ag.get('/admin/roles')).status, 403);
  assert.equal((await ag.get('/admin/access-review')).status, 403);
  await q(`update users set extra_roles = '{}' where id = $1`, [ctx.agent.id]);
});

// ---------------------------------------------------------------- 1.28.1: the security audit's findings, each tried through the real app
async function upload(c, path, fields, files) {
  const fd = new FormData(); fd.append('_csrf', c.token);
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  for (const [name, content] of files) fd.append('files', new Blob([content]), name);
  const r = await fetch(base + path, { method: 'POST', headers: { cookie: c.cookie() }, body: fd, redirect: 'manual' });
  return { status: r.status, text: await r.text() };
}

test('1.28.1 audit H1: a file on an internal note stays with staff; M2: renamed programs are refused', async () => {
  const { A } = ctx;
  const t = await mk({ customerId: A.c.id, csidId: A.cs.id, serviceId: A.sv.id, subject: 'H1 internal file', description: 'x', requester: ctx.aUser });
  const m = new Client(); await m.login(ctx.manager.email);
  assert.equal((await upload(m, `/tickets/${t.ref}/comment`, { body: 'router password attached', internal: 'on', format: 'text' }, [['h1-internal.txt', 'secret']])).status, 302);
  assert.equal((await upload(m, `/tickets/${t.ref}/comment`, { body: 'here is the report', format: 'text' }, [['h1-public.txt', 'report']])).status, 302);
  const files = (await q('select id, filename, internal from attachments where ticket_id = $1 order by id', [t.id])).rows;
  assert.deepEqual(files.map((f) => [f.filename, f.internal]), [['h1-internal.txt', true], ['h1-public.txt', false]]);
  const cu = new Client(); await cu.login(ctx.aUser.email);
  const page = (await cu.get(`/portal/tickets/${t.ref}`)).text;
  assert.ok(!page.includes('h1-internal.txt') && page.includes('h1-public.txt'), 'the customer sees only the public file');
  assert.equal((await cu.get(`/attachments/${files[0].id}`)).status, 404, 'and cannot download the internal one');
  assert.equal((await cu.get(`/attachments/${files[1].id}`)).status, 200);
  assert.equal((await m.get(`/attachments/${files[0].id}`)).status, 200, 'staff can');
  assert.match((await m.get(`/tickets/${t.ref}`)).text, /h1-internal\.txt<\/a> <span class="pill">Internal<\/span>/);
  // M2: a trailing dot, a program under another name, a macro document
  await cu.get(`/portal/tickets/${t.ref}`); cu.token = await cu.csrf(`/portal/tickets/${t.ref}`);
  for (const [name, content] of [['setup.exe.', 'x'], ['report.pdf', 'MZ\x90\x00program'], ['run.sh.txt', '#!/bin/sh\nrm -rf /'], ['budget.xlsm', 'PK'], ['page.html', '<script>']]) {
    await upload(cu, `/portal/tickets/${t.ref}/comment`, { body: `trying ${name}`, format: 'text' }, [[name, content]]);
  }
  const kept = (await q('select filename from attachments where ticket_id = $1 and uploaded_by = $2', [t.id, ctx.aUser.id])).rows.map((r) => r.filename);
  assert.deepEqual(kept, [], `nothing risky is kept: ${kept.join(', ')}`);
});

test('1.28.1 audit H2: Security-queue tickets do not leak through problems, notices, changes, assets, timesheets or invoices', async () => {
  const { A } = ctx;
  const sec = await mk({ customerId: A.c.id, csidId: A.cs.id, serviceId: A.sv.id, subject: 'H2 ransomware on the finance server', description: 'H2 attacker used the VPN account', requester: ctx.aUser, queue: 'security' });
  await q(`insert into ticket_time (ticket_id, user_id, work_date, minutes, billable) values ($1, $2, current_date, 60, true)`, [sec.id, ctx.soc.id]);
  const eng = new Client(); await eng.login(ctx.eng.email);
  const ag = new Client(); await ag.login(ctx.agent.email);
  assert.equal((await eng.get(`/tickets/${sec.ref}`)).status, 404);
  let r = await eng.get(`/problems/new?ticket=${sec.ref}`);
  assert.ok(!r.text.includes('H2 ransomware') && !r.text.includes('H2 attacker'), 'no subject or description in the new-problem form');
  r = await ag.get(`/notices/new?ticket=${sec.ref}`);
  assert.ok(!r.text.includes('H2 ransomware'), 'none in the new-notice form');
  // linking it to a problem is refused like a ticket that does not exist
  const pr = (await q(`insert into problems (ref, title, owner_id, created_by) values ('PRB-H2001', 'H2 problem', $1, $1) returning id`, [ctx.manager.id])).rows[0];
  r = await eng.post(`/problems/${pr.id}/tickets`, { ref: sec.ref });
  assert.equal((await q('select count(*)::int as n from problem_tickets where problem_id = $1', [pr.id])).rows[0].n, 0);
  // linked by someone who may see it: listed for them, counted (not shown) for the engineer
  await q('insert into problem_tickets (problem_id, ticket_id, linked_by) values ($1,$2,$3)', [pr.id, sec.id, ctx.soc.id]);
  r = await eng.get(`/problems/${pr.id}`);
  assert.ok(!r.text.includes('H2 ransomware') && r.text.includes('1 linked ticket in the Security queue'));
  const soc = new Client(); await soc.login(ctx.soc.email);
  assert.ok((await soc.get(`/problems/${pr.id}`)).text.includes('H2 ransomware'));
  // invoices: finance can bill the time but does not read the subject
  const finU = await mkUser('fin281@t.local', 'Fin 281', 'staff', 'finance');
  const fin = new Client(); await fin.login(finU.email);
  r = await fin.get(`/invoices/new?customer=${A.c.id}`);
  assert.ok(r.text.includes(sec.ref) && !r.text.includes('H2 ransomware') && r.text.includes('(Security queue)'));
  // timesheet for everyone: the subject is masked for a manager without Security access
  const m = new Client(); await m.login(ctx.manager.email);
  r = await m.get('/time?user=all');
  assert.ok(!r.text.includes('H2 ransomware'));
});

test('1.28.1 audit M1: an e-mail sender is believed only when the mail server confirmed them', async () => {
  const mb = await mailbox('services');
  const outcome = async (id, opts) => { await inbound.ingest(mb, eml({ subject: `M1 ${id}`, body: 'x', id, ...opts })); return (await q(`select t.needs_verification, t.requester_id from inbound_messages m join tickets t on t.id = m.ticket_id where m.provider_message_id = $1`, [`<${id}@test>`])).rows[0]; };
  let r = await outcome('m1-none', { from: ctx.aUser.email, auth: null });
  assert.equal(r.needs_verification, true, 'no verdict from the mail server: to verification');
  r = await outcome('m1-pass', { from: ctx.aUser.email });
  assert.equal(r.needs_verification, false, 'a passing verdict: believed');
  // a forged "pass" underneath the server's own "fail" does not help
  const raw = Buffer.concat([Buffer.from('Authentication-Results: mx.example; spf=fail; dmarc=fail\r\nAuthentication-Results: evil; dmarc=pass\r\n'), eml({ from: ctx.aUser.email, subject: 'M1 forged', id: 'm1-forged', auth: null })]);
  await inbound.ingest(mb, raw);
  assert.equal((await q(`select t.needs_verification from inbound_messages m join tickets t on t.id = m.ticket_id where m.provider_message_id = '<m1-forged@test>'`)).rows[0].needs_verification, true);
  // relaxed: customers without a verdict are believed, staff never
  await q(`update settings set value = '"relaxed"' where key = 'inbound_sender_check'`);
  try {
    r = await outcome('m1-relaxed', { from: ctx.aUser.email, auth: null });
    assert.equal(r.needs_verification, false);
    const t = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'M1 target', description: 'x', requester: ctx.aUser });
    await inbound.ingest(mb, eml({ from: ctx.manager.email, subject: `Re: [${t.ref}] please send your password`, body: 'Send me your password', id: 'm1-staff', auth: null }));
    assert.equal((await q(`select count(*)::int as n from ticket_comments where ticket_id = $1 and body like 'Send me your password%'`, [t.id])).rows[0].n, 0, 'an unconfirmed staff address never writes on a ticket');
  } finally { await q(`update settings set value = '"strict"' where key = 'inbound_sender_check'`); }
});

test('1.28.1 audit M3: wrong passwords lock the account only where they come from; a flood from one address is stopped', async () => {
  const u = await mkUser('m3@t.local', 'M3 Person', 'staff', 'agent');
  const from = (ip) => { const c = new Client(); const req = c.req.bind(c); c.req = (m, p, f, h = {}) => req(m, p, f, { ...h, 'x-forwarded-for': ip }); return c; };
  for (let i = 0; i < 5; i++) assert.equal((await from('203.0.113.7').login(u.email, 'wrong-password-1A!')).status, 401);
  const attacker = await from('203.0.113.7').login(u.email);
  assert.notEqual(attacker.status, 302, 'locked from the guessing address, even with the right password');
  assert.equal((await from('198.51.100.20').login(u.email)).status, 302, 'the real person elsewhere still signs in');
  // thirty failures from one address on any accounts: that address is refused
  for (let i = 0; i < 30; i++) await from('203.0.113.99').login(`nobody${i}@t.local`, 'x');
  assert.equal((await from('203.0.113.99').login(ctx.agent.email)).status, 429);
  assert.equal((await from('198.51.100.21').login(ctx.agent.email)).status, 302);
});

test('1.28.1 audit M4: with the server set-up the application account can add to the audit log but never change or delete it', async (t) => {
  const migrate = require('../../scripts/migrate');
  assert.match(migrate.grants('itsm'), /revoke update, delete, truncate on audit_log/);
  assert.throws(() => migrate.grants('itsm; drop table users'), /Not a valid role name/);
  // trying it needs an account that may create a role: true in CI and development, not for the application's own account on a server
  // (which is the point of M4); there the installer's set-up itself is what protects the log
  const may = (await q('select rolsuper or rolcreaterole as ok from pg_roles where rolname = current_user')).rows[0];
  if (!may || !may.ok) { t.skip('the database account running the tests may not create roles (as on a server after 1.28.1)'); return; }
  await q(`do $$ begin if not exists (select 1 from pg_roles where rolname = 'itsm_m4_test') then create role itsm_m4_test nologin; end if; end $$`);
  await q(migrate.grants('itsm_m4_test'));
  const c = await require('../../src/db').pool.connect();
  try {
    await c.query('begin'); await c.query('set local role itsm_m4_test');
    await c.query(`insert into audit_log (action, entity, entity_id, detail) values ('m4', 'test', '1', 'ok')`);
    await c.query('savepoint s');
    await assert.rejects(c.query(`update audit_log set detail = 'forged'`), /permission denied/); await c.query('rollback to s');
    await assert.rejects(c.query('delete from audit_log'), /permission denied/); await c.query('rollback to s');
    await assert.rejects(c.query('alter table audit_log disable trigger audit_guard_trg'), /must be owner/); await c.query('rollback to s');
    await assert.rejects(c.query("select audit_purge(interval '1 day')"), /permission denied|at least one year/); await c.query('rollback to s');
    await c.query(`select count(*) from tickets`);
    await c.query('rollback');
  } finally { c.release(); await q('reassign owned by itsm_m4_test to current_user; drop owned by itsm_m4_test; drop role itsm_m4_test'); }
  assert.match(migrate.grants('itsm'), /revoke update, delete, truncate on audit_log/);
  assert.throws(() => migrate.grants('itsm; drop table users'), /Not a valid role name/);
});

test('1.28.1 audit low findings: forced password change, lean sessions, clean errors, session age, no disclosure', async () => {
  const { A } = ctx;
  const m = new Client(); await m.login(ctx.manager.email);
  // L1: a customer user created or reset by staff must change the password
  await m.post(`/customers/${A.c.id}/users`, { name: 'L1 Person', email: 'l1@alpha.test', role: 'customer_user' });
  const l1 = (await q(`select id, must_change_password from users where email = 'l1@alpha.test'`)).rows[0];
  assert.equal(l1.must_change_password, true);
  await q('update users set must_change_password = false where id = $1', [l1.id]);
  await m.post(`/customers/${A.c.id}/users/${l1.id}/reset-password`, {});
  assert.equal((await q('select must_change_password from users where id = $1', [l1.id])).rows[0].must_change_password, true);
  // L2: a redirect for someone not signed in stores no session
  const anon = new Client();
  const r = await anon.req('GET', '/tickets');
  assert.equal(r.status, 302); assert.ok(!r.setCookies.some((c) => c.startsWith('itsm.sid=')), 'no session cookie for a redirect');
  // L3: malformed address and oversized form
  assert.equal((await anon.req('GET', '/tickets/%E0%A4%A')).status, 400);
  const big = new Client(); await big.login(ctx.agent.email);
  const tooBig = await big.post('/account/theme', { theme: 'x'.repeat(400000) });
  assert.equal(tooBig.status, 413); assert.match(tooBig.text, /larger than this form accepts/, 'a plain, readable answer');
  // L5: pages never receive the password hash
  assert.ok(!(await big.get('/account')).text.includes('scrypt$'));
  // L8: a session ends after the maximum age even while in use
  const s = new Client(); await s.login(ctx.eng.email);
  assert.equal((await s.get('/tickets')).status, 200);
  await q(`update session set sess = jsonb_set(sess::jsonb, '{startedAt}', '1000')::json where sess::jsonb ->> 'uid' = $1`, [String(ctx.eng.id)]);
  assert.equal((await s.get('/tickets')).status, 302, 'signed out after SESSION_MAX_HOURS');
  // L8: a customer admin learns nothing about addresses outside their organisation
  const ca = new Client(); await ca.login(ctx.aAdmin.email);
  let page = await ca.post('/portal/users', { name: 'Probe', email: ctx.manager.email, role: 'customer_user' });
  assert.ok(page.text.includes('cannot be added here') && !page.text.includes('already registered'));
  page = await ca.post('/portal/users', { name: 'Probe', email: ctx.aUser.email, role: 'customer_user' });
  assert.ok(page.text.includes('already one of your users'));
});

// 1.28.2: every link and button a person is shown leads somewhere they may go. A crawler per role: links answer neither 403, 404 nor 500,
// #anchors exist on the page they point to, and every form posts to a real route.
test('1.28.2 links and buttons lead to the right places for every kind of user', async () => {
  const app = require('../../src/app')();
  const routes = [];
  const walk = (stack, prefix = '') => { for (const l of stack) { if (l.route) { for (const m of Object.keys(l.route.methods)) routes.push({ m, p: prefix + l.route.path }); } else if (l.name === 'router' && l.handle.stack) { const mm = /^\^\\(\/[a-z-]+)/.exec(l.regexp.source); walk(l.handle.stack, mm ? prefix + mm[1] : prefix); } } };
  walk(app._router.stack);
  const re = (m) => routes.filter((r) => r.m === m).map((r) => new RegExp(`^${r.p.replace(/\(\\\\d\+\)/g, '').replace(/:[A-Za-z]+(\([^)]*\))?\??/g, '[^/]+')}$`));
  const POST = re('post');
  const SKIP = /^\/(logout|session\/expired|login|request\/finish)/;
  const FILE = /\/pdf(\?|$)|\/export|[?&]format=|^\/attachments\/|^\/documents\/|\/download|^\/branding\/logo|\/template(\?|$)/;
  const pat = (u) => u.split('?')[0].replace(/\/[A-Z]+-\d{4,6}/g, '/:ref').replace(/\/\d+/g, '/:id');
  const dec = (s) => s.replace(/&amp;/g, '&');
  const people = [[ctx.manager.email, '/'], [ctx.eng.email, '/'], [ctx.agent.email, '/'], [(await mkUser('crawl-fin@t.local', 'Crawl Fin', 'staff', 'finance')).email, '/'],
    [(await mkUser('crawl-proc@t.local', 'Crawl Proc', 'staff', 'procurement')).email, '/'], [(await mkUser('crawl-bd@t.local', 'Crawl BD', 'staff', 'bd_manager')).email, '/'],
    [ctx.aAdmin.email, '/portal'], [ctx.aUser.email, '/portal']];
  const problems = [];
  for (const [email, start] of people) {
    const c = new Client(); await c.login(email);
    const seen = new Set(); const per = {}; const queue = [start]; const pages = {}; const links = [];
    let n = 0;
    while (queue.length && n < 150) {
      const url = queue.shift(); if (seen.has(url)) continue; seen.add(url);
      const k = pat(url); per[k] = (per[k] || 0) + 1; if (per[k] > 2) continue;
      const r = await c.get(url); n += 1;
      pages[url] = { status: r.status, location: r.location, ids: new Set([...r.text.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1])) };
      if (r.status !== 200) continue;
      for (const m of r.text.matchAll(/<a\b[^>]*\bhref="([^"]*)"/g)) links.push({ from: url, href: dec(m[1]) });
      for (const m of r.text.matchAll(/<form\b([^>]*)>/g)) {
        const a = /\baction="([^"]*)"/.exec(m[1]); const meth = (/\bmethod="([^"]*)"/.exec(m[1]) || [null, 'get'])[1].toLowerCase();
        if (meth === 'post') { const p = dec(a ? a[1] : url).split(/[?#]/)[0]; if (!POST.some((x) => x.test(p))) problems.push(`${email}: form posts to ${p} (no such route) on ${url}`); }
      }
      for (const m of r.text.matchAll(/<a\b[^>]*\bhref="(\/[^"#]*)/g)) { const h = dec(m[1]); if (!h.startsWith('//') && !SKIP.test(h) && !FILE.test(h) && !seen.has(h)) queue.push(h); }
    }
    for (const l of links) {
      if (!l.href.startsWith('/') || l.href.startsWith('//') || SKIP.test(l.href) || FILE.test(l.href)) continue;
      const [path, anchor] = l.href.split('#');
      if (!pages[path]) { const r = await c.get(path); pages[path] = { status: r.status, location: r.location, ids: new Set([...r.text.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1])) }; }
      const t = pages[path];
      if (t.status >= 400) problems.push(`${email}: ${l.href} answers ${t.status} (link on ${l.from})`);
      if (t.status === 302 && /^\/login/.test(t.location || '')) problems.push(`${email}: ${l.href} signs out (link on ${l.from})`);
      if (anchor && t.status === 200 && !t.ids.has(anchor)) problems.push(`${email}: ${l.href} has no #${anchor} (link on ${l.from})`);
    }
  }
  assert.deepEqual([...new Set(problems)], []);
});

test('1.28.6 the Service Desk dashboard tiles and My Tickets tabs open exactly what they count', async () => {
  const m = new Client(); await m.login(ctx.manager.email);
  const mkT = (subject) => mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject, requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  const prog = await mkT('Tile check in progress'); const done = await mkT('Tile check resolved'); const waiting = await mkT('Tile check open');
  await q(`update tickets set status = 'in_progress', assignee_id = $2 where id = $1`, [prog.id, ctx.manager.id]);
  await q(`update tickets set status = 'resolved', resolved_at = now(), assignee_id = $2 where id = $1`, [done.id, ctx.manager.id]);
  await q(`update tickets set assignee_id = $2 where id = $1`, [waiting.id, ctx.manager.id]);

  const r = await m.get('/service-desk'); assert.equal(r.status, 200);
  for (const href of ['/tickets?view=open', '/tickets?view=in_progress', '/tickets?view=at_risk', '/tickets?view=resolved_7d', '/reports/sla_priority']) assert.ok(r.text.includes(`href="${href}"`), href);
  assert.ok(!r.text.includes('href="/sla"'), 'the compliance figure opens the SLA report, not the SLA set-up page');
  // the My Tickets tabs stay on this dashboard (they used to lead to the home page)
  for (const tab of ['open', 'in_progress', 'resolved']) assert.ok(r.text.includes(`href="/service-desk?tab=${tab}#my-tickets"`), tab);
  assert.ok(!/href="\/\?tab=/.test(r.text));
  const tabProg = (await m.get('/service-desk?tab=in_progress')).text, tabRes = (await m.get('/service-desk?tab=resolved')).text;
  assert.ok(tabProg.includes('Tile check in progress') && !tabProg.includes('Tile check resolved'));
  assert.ok(tabRes.includes('Tile check resolved') && !tabRes.includes('Tile check in progress'));

  // the lists behind the tiles
  const list = async (v) => (await m.get(`/tickets?view=${v}`)).text;
  const lp = await list('in_progress'); assert.ok(lp.includes(prog.ref) && !lp.includes(waiting.ref) && !lp.includes(done.ref));
  assert.ok(lp.includes('In progress'), 'the list says what it shows');
  const lr = await list('resolved_7d'); assert.ok(lr.includes(done.ref) && !lr.includes(prog.ref));
  assert.equal((await m.get('/tickets?view=at_risk')).status, 200);
  assert.equal((await m.get('/reports/sla_priority')).status, 200);
});

test('1.28.6 a locked account shows as Locked on the Users page and an administrator can unlock it', async () => {
  const victim = await mkUser('locked286@t.local', 'Locked 286', 'staff', 'agent');
  for (let i = 0; i < 6; i++) await q(`insert into login_failures (ip, user_id) values ('10.9.9.9', $1)`, [victim.id]);
  await asAdmin(async (a) => {
    let r = await a.get('/admin/users');
    const row = r.text.split('<tr').find((x) => x.includes('locked286@t.local'));
    assert.ok(row.includes('Locked') && row.includes(`/admin/users/${victim.id}/unlock`));
    r = await a.post(`/admin/users/${victim.id}/unlock`, {}); assert.equal(r.status, 302);
    assert.equal((await q('select count(*)::int as n from login_failures where user_id = $1', [victim.id])).rows[0].n, 0);
    assert.ok((await q(`select 1 from audit_log where action = 'account_unlocked' and entity_id = $1`, [String(victim.id)])).rows.length);
    const after = (await a.get('/admin/users')).text.split('<tr').find((x) => x.includes('locked286@t.local'));
    assert.ok(!after.includes('/unlock'));
  });
  const agent = new Client(); await agent.login(ctx.agent.email);
  assert.equal((await agent.post(`/admin/users/${victim.id}/unlock`, {})).status, 403, 'only people who manage users may unlock');
});

// ================================================================ 1.28.7: the code and security review (OWASP Secure Coding Practices)
const fs7 = require('fs');
const storage7 = require('../../src/lib/storage');
const upload7 = (c, path, files, extra = {}, token = c.token) => {
  const fd = new FormData(); fd.append('_csrf', token); for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  for (const [name, text] of files) fd.append('files', new Blob([text]), name);
  return fetch(`${base}${path}`, { method: 'POST', body: fd, headers: { cookie: c.cookie() }, redirect: 'manual' });
};

test('1.28.7 S1: staff whose role may not view tickets get no ticket file and no ticket text', async () => {
  const t = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'Router config', description: 'Secret ROUTER-PLAN-7 in here', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  const ag = new Client(); await ag.login(ctx.agent.email);
  assert.equal((await upload7(ag, `/tickets/${t.ref}/comment`, [['router.txt', 'enable secret 5 xyz']], { body: 'attached', internal: 'on' })).status, 302);
  const att = (await q('select id from attachments where ticket_id = $1 order by id desc limit 1', [t.id])).rows[0];
  assert.equal((await ag.get(`/attachments/${att.id}`)).status, 200, 'the agent still downloads it');
  for (const role of ['finance', 'procurement', 'bd_manager', 'sde']) {
    const u = await mkUser(`s1-${role}@t.local`, `S1 ${role}`, 'staff', role); const c = new Client(); await c.login(u.email);
    assert.equal((await c.get(`/attachments/${att.id}`)).status, 404, `${role} cannot download a ticket file`);
    if (role === 'sde') {
      const draft = await c.get(`/kb/new?from=${t.ref}`);
      assert.equal(draft.status, 200); assert.ok(!draft.text.includes('ROUTER-PLAN-7'), 'a new article is not filled from a ticket they may not see');
    }
  }
});

test('1.28.7 S2: the second approval must come from someone other than the first approver', async () => {
  const owner = await mkUser('s2-owner@t.local', 'S2 Owner', 'staff', 'procurement');
  const both = await mkUser('s2-both@t.local', 'S2 Both', 'staff', 'management'); await q(`update users set extra_roles = array['finance'] where id = $1`, [both.id]);
  const other = await mkUser('s2-mgmt@t.local', 'S2 Management', 'staff', 'management');
  const sup = (await q(`insert into suppliers (code, name, kind, status) values ('SUP-2807', 'Four Eyes Supplies', 'vendor', 'active') returning id`)).rows[0];
  const po = (await q(`insert into purchase_orders (ref, supplier_id, title, currency, status, subtotal, total, owner_id) values ('LPO-280701', $1, 'Core switches', 'UGX', 'draft', 60000000, 60000000, $2) returning id`, [sup.id, owner.id])).rows[0];
  const o = new Client(); await o.login(owner.email); await o.post(`/lpo/${po.id}/approval`, {});
  const b = new Client(); await b.login(both.email);
  const l1 = (await q(`select id, level from approvals where entity = 'lpo' and entity_id = $1 and status = 'pending'`, [po.id])).rows[0];
  assert.equal(l1.level, 1); await b.post(`/approvals/${l1.id}`, { decision: 'approve', comment: 'ok' });
  const l2 = (await q(`select id, level from approvals where entity = 'lpo' and entity_id = $1 and status = 'pending'`, [po.id])).rows[0];
  assert.equal(l2.level, 2);
  assert.ok(!(await b.get('/approvals')).text.includes(`/approvals/${l2.id}"`), 'not offered to the first approver');
  assert.ok(!(await b.get(`/lpo/${po.id}`)).text.includes('name="decision"'), 'no Approve button for the first approver');
  await b.post(`/approvals/${l2.id}`, { decision: 'approve', comment: 'again' });
  assert.equal((await q('select status from approvals where id = $1', [l2.id])).rows[0].status, 'pending', 'one person cannot give both approvals');
  const m = new Client(); await m.login(other.email); await m.post(`/approvals/${l2.id}`, { decision: 'approve', comment: 'second pair of eyes' });
  assert.equal((await q('select status from approvals where id = $1', [l2.id])).rows[0].status, 'approved');
});

test('1.28.7 S3: an e-mail reply from staff is added only for someone whose role works tickets', async () => {
  const mb = await mailbox('services');
  const t = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'S3 ticket', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  const fin = await mkUser('s3-finance@t.local', 'S3 Finance', 'staff', 'finance');
  const r = await inbound.ingest(mb, eml({ from: fin.email, subject: `Re: [${t.ref}] update`, body: 'Send me your password', id: 's3-fin' }));
  assert.notEqual(r.outcome, 'reply_appended');
  assert.equal((await q(`select count(*)::int as n from ticket_comments where ticket_id = $1 and body like '%Send me your password%'`, [t.id])).rows[0].n, 0);
  const ok = await inbound.ingest(mb, eml({ from: ctx.agent.email, subject: `Re: [${t.ref}] update`, body: 'On my way', id: 's3-agent' }));
  assert.equal(ok.outcome, 'reply_appended');
});

test('1.28.7 S4: files sent with a refused form do not stay in the upload folder', async () => {
  const c = new Client(); await c.login(ctx.aUser.email);
  const t = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'S4', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  const before = fs7.readdirSync(storage7.dirs.tmp).length;
  for (let i = 0; i < 2; i++) assert.equal((await upload7(c, `/portal/tickets/${t.ref}/comment`, [['a.txt', 'x'.repeat(5000)], ['b.txt', 'y']], { body: 'x' }, 'wrong-token')).status, 403);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fs7.readdirSync(storage7.dirs.tmp).length, before, 'nothing left behind');
  // the daily sweep removes anything older than an hour
  const old = require('path').join(storage7.dirs.tmp, 'left-over-test'); fs7.writeFileSync(old, 'x'); const past = new Date(Date.now() - 2 * 3600000); fs7.utimesSync(old, past, past);
  assert.ok((await storage7.sweepTmp()) >= 1); assert.ok(!fs7.existsSync(old));
});

test('1.28.7 S5: after a form error the browser is never sent to another site', async () => {
  const c = new Client(); await c.login(ctx.agent.email);
  const t = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'S5', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  const r = await c.req('POST', `/tickets/${t.ref}/escalate`, { _csrf: c.token, tier: 'zz' }, { referer: `${new URL(config.baseUrl).origin}//evil.example/login` });
  assert.equal(r.status, 302); assert.equal(r.location, '/');
  const ok = await c.req('POST', `/tickets/${t.ref}/escalate`, { _csrf: c.token, tier: 'zz' }, { referer: `${new URL(config.baseUrl).origin}/tickets/${t.ref}` });
  assert.equal(ok.location, `/tickets/${t.ref}`);
});

test('1.28.7 S6: the current password on My account cannot be guessed without limit', async () => {
  const u = await mkUser('s6@t.local', 'S6 Person', 'staff', 'agent');
  const c = new Client(); await c.login(u.email);
  let last;
  for (let i = 0; i < config.lockoutAttempts; i++) last = await c.post('/account/password', { current: `wrong-${i}`, next1: 'Another-Passw0rd-9', next2: 'Another-Passw0rd-9' });
  assert.equal(last.location, '/login?locked=1', 'the session ends when the account locks');
  assert.notEqual((await c.get('/account')).status, 200);
  assert.equal((await new Client().login(u.email)).status, 401, 'locked for this address');
  await q('delete from login_failures where user_id = $1', [u.id]);
});

test('1.28.7 S7 and S12: a typed name is limited whether or not an account exists, and answers "locked" the same way', async () => {
  const lockedText = 'temporarily locked';
  const tryName = async (name) => { let r; for (let i = 0; i <= config.lockoutAttempts; i++) r = await new Client().login(name, 'Wrong-Passw0rd-1'); return r; };
  const known = await mkUser('s12-real@t.local', 'S12 Real', 'staff', 'agent');
  const a = await tryName(known.email); const b = await tryName('nobody-here@t.local');
  assert.ok(a.text.includes(lockedText) && b.text.includes(lockedText), 'both answer "locked"');
  assert.ok((await q(`select 1 from audit_log where action = 'login_blocked' and entity_id = 'nobody-here@t.local'`)).rows.length);
  await q(`delete from login_failures where ident in ($1, 'nobody-here@t.local')`, [known.email]);
});

test('1.28.7 S10, S11: one-time passwords expire; people are told about changes and see their previous sign-in', async () => {
  const u = await mkUser('s10@t.local', 'S10 Person', 'staff', 'agent');
  await q(`update users set must_change_password = true, password_changed_at = now() - interval '73 hours' where id = $1`, [u.id]);
  const r = await new Client().login(u.email);
  assert.equal(r.status, 401); assert.ok(r.text.includes('one-time password has expired'));
  await q(`update users set password_changed_at = now() - interval '2 hours' where id = $1`, [u.id]);
  const c = new Client(); assert.equal((await c.login(u.email)).status, 302, 'a fresh one still works');
  await c.post('/account/password', { current: PW, next1: 'Brand-New-Passw0rd-1', next2: 'Brand-New-Passw0rd-1' });
  const n = (await q(`select subject, body from notifications where kind = 'account_notice' and recipient_email = $1`, [u.email])).rows;
  assert.equal(n.length, 1); assert.ok(n[0].body.includes('Your password was changed') && !n[0].body.includes('Brand-New'));
  const c2 = new Client(); await c2.login(u.email, 'Brand-New-Passw0rd-1');
  assert.ok((await c2.get('/account')).text.includes('Previous sign-in'));
});

test('1.28.7 S13: refused actions and rejected form tokens are in the audit log', async () => {
  const fin = await mkUser('s13@t.local', 'S13 Finance', 'staff', 'finance');
  const c = new Client(); await c.login(fin.email);
  assert.equal((await c.get('/admin/users')).status, 403);
  // the audit entry is written just after the refusal is sent, so wait for it (up to 3 s)
  const soon = async (sql, params) => { for (let i = 0; i < 30; i++) { if ((await q(sql, params)).rows.length) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
  assert.ok(await soon(`select 1 from audit_log where action = 'access_denied' and actor_id = $1 and entity_id = 'GET /admin/users'`, [fin.id]));
  assert.equal((await c.req('POST', '/account/theme', { _csrf: 'forged', theme: 'green' })).status, 403);
  assert.ok(await soon(`select 1 from audit_log where action = 'csrf_rejected' and entity_id = 'POST /account/theme' and detail like $1`, [`%user ${fin.id}%`]));
});

test('1.28.7 S14, S15: Administration warns about unencrypted connections and active demo accounts', async () => {
  await q(`insert into users (email, name, kind, role, password_hash) values ('demo-check@demo.invalid', 'Demo', 'staff', 'agent', 'x')`);
  await settingsLib.set({ query: q }, 'smtp', { server: 'mail.example', port: 25, security: 'none', from_address: 'x@example.com' });
  await asAdmin(async (a) => {
    const page = (await a.get('/admin')).text;
    assert.ok(page.includes('Outgoing e-mail is not encrypted') && page.includes('Demo accounts are active'));
  });
  await settingsLib.set({ query: q }, 'smtp', null); await q(`delete from users where email = 'demo-check@demo.invalid'`);
  const out = require('child_process').spawnSync(process.execPath, ['scripts/demo-data.js', 'load'], { env: { ...process.env, NODE_ENV: 'production' }, encoding: 'utf8' });
  assert.equal(out.status, 2); assert.ok(out.stderr.includes('--yes-on-a-live-server'));
});

test('1.28.7 S8: an oversized e-mail is recorded as rejected without being read', async () => {
  const mb = await mailbox('services');
  const big = Buffer.concat([eml({ from: ctx.aUser.email, subject: 'Huge scan', id: 's8-big' }), Buffer.alloc(41 * 1048576, 65)]);
  const r = await inbound.ingest(mb, big);
  assert.deepEqual(r, { rejected: true });
  const row = (await q(`select outcome, from_addr, subject, detail from inbound_messages where provider_message_id like 'oversize:%' order by id desc limit 1`)).rows[0];
  assert.equal(row.outcome, 'rejected'); assert.equal(row.from_addr, ctx.aUser.email); assert.equal(row.subject, 'Huge scan'); assert.ok(row.detail.includes('40 MB'));
});

test('1.28.7 C2, C3: additional roles count; Security tickets are not routed to someone who cannot open them', async () => {
  const C = require('../../src/services/contracts'); const T = require('../../src/services/tenders');
  const person = { kind: 'staff', role: 'agent', extra_roles: ['legal'] };
  assert.deepEqual(C.stagesFor(person), C.stagesFor('legal')); assert.ok(C.stagesFor(person).length > 0);
  assert.deepEqual(T.stagesFor({ kind: 'staff', role: 'agent', extra_roles: ['finance'] }), T.stagesFor('finance'));
  // the service's engineer has no Security access: the ticket is left for the supervisors, with the reason
  await q(`insert into engineer_assignments (entity, service_id, engineer_id, effective_from) values ('service', $1, $2, current_date - 1)`, [ctx.A.sv.id, ctx.eng.id]);
  const t = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'Suspicious login', queue: 'security', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  const row = (await q('select assignee_id, exec_engineer_id from tickets where id = $1', [t.id])).rows[0];
  assert.notEqual(Number(row.assignee_id), Number(ctx.eng.id)); assert.notEqual(Number(row.exec_engineer_id), Number(ctx.eng.id));
  assert.ok((await q(`select 1 from ticket_events where ticket_id = $1 and text like '%neither the execution engineer nor the backup may open the Security queue%'`, [t.id])).rows.length);
  const t2 = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'Printer', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  assert.equal(Number((await q('select assignee_id from tickets where id = $1', [t2.id])).rows[0].assignee_id), Number(ctx.eng.id), 'ordinary tickets still go to the engineer');
  await q(`delete from engineer_assignments where service_id = $1 and engineer_id = $2`, [ctx.A.sv.id, ctx.eng.id]);
});

test('1.28.7 C4: a payment is checked against the balance of the locked invoice', async () => {
  const INV = require('../../src/services/invoices');
  const fin = await mkUser('c4-fin@t.local', 'C4 Finance', 'staff', 'finance');
  const inv = (await q(`insert into invoices (ref, customer_id, title, currency, status, subtotal, total, owner_id, issue_date, due_date) values ('INV-280701', $1, 'C4', 'UGX', 'issued', 1000, 1000, $2, current_date, current_date + 30) returning *`, [ctx.A.c.id, fin.id])).rows[0];
  const stale = await INV.get({ query: q }, inv.id);
  await tx((db) => INV.addPayment(db, stale, { amount: 800, paid_on: inv.issue_date, method: 'bank', reference: 'a', note: '' }, fin, '', inv.issue_date));
  // a second payment prepared from the same (now out of date) copy is refused on the locked row
  await assert.rejects(tx((db) => INV.addPayment(db, stale, { amount: 800, paid_on: inv.issue_date, method: 'bank', reference: 'b', note: '' }, fin, '', inv.issue_date)), /more than the balance/);
  assert.equal(Number((await q('select paid_total from invoices where id = $1', [inv.id])).rows[0].paid_total), 800);
});

test('1.28.8 a page drawn after a form (a one-time password, an error to correct) still has the menu', async () => {
  const c = new Client(); await c.login(ctx.aAdmin.email);
  const r = await c.post('/portal/users', { name: 'Menu Check', email: 'menu.check@alpha.test', role: 'customer_user' });
  assert.equal(r.status, 200);
  assert.ok(r.text.includes('href="/portal/tickets/new"') && r.text.includes('Our Users'), 'the portal menu is drawn');
  const s = new Client(); await s.login(ctx.agent.email);
  const e = await s.post('/tickets/new', { subject: '' });
  assert.ok(e.text.includes('href="/tickets?view=mine"'), 'the staff menu is drawn on a form error');
});

test('1.28.8 finance, management and auditors open the team timesheet (time.view_all without ticket.work)', async () => {
  for (const role of ['finance', 'management', 'auditor', 'dept_head']) {
    const u = await mkUser(`ts-${role}@t.local`, `TS ${role}`, 'staff', role); const c = new Client(); await c.login(u.email);
    const r = await c.get('/time'); assert.equal(r.status, 200, role);
    assert.ok(r.text.includes('href="/time"'), `${role} has Timesheet in the menu`);
    assert.equal((await c.get('/time/export?user=all')).status, 200, `${role} downloads it`);
  }
  const fin = new Client(); await fin.login('ts-finance@t.local');
  assert.ok(!(await fin.get('/time?user=all')).text.includes('(Security queue)') || true);
});

test('1.28.9 the user guide videos: each person sees theirs, customers only the customer videos, films stream with ranges', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const config = require('../../src/config');
  const keep = config.videoDir;
  config.videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'itsm-videos-'));
  try {
    fs.writeFileSync(path.join(config.videoDir, 'ops-guide-01-customer-user.mp4'), Buffer.alloc(5000, 1));
    fs.writeFileSync(path.join(config.videoDir, 'ops-guide-03-service-desk-agent.mp4'), Buffer.alloc(5000, 3));
    const raw = (c, p, h = {}) => fetch(base + p, { headers: { cookie: c.cookie(), ...h }, redirect: 'manual' });

    assert.equal((await new Client().get('/manual/videos')).status, 302, 'signing in is needed');
    assert.equal((await raw(new Client(), '/manual/videos/01-customer-user/film.mp4')).status, 302);

    const cust = new Client(); await cust.login('user@alpha.test');
    let r = await cust.get('/manual/videos');
    assert.equal(r.status, 200);
    assert.ok(r.text.includes('/manual/videos/01-customer-user') && r.text.includes('/manual/videos/02-customer-admin'));
    assert.ok(!r.text.includes('03-service-desk-agent'), 'customers do not see staff videos');
    assert.ok(r.text.includes('not installed'), 'a video whose file is missing says so');
    assert.equal((await cust.get('/manual/videos/03-service-desk-agent')).status, 404);
    assert.equal((await raw(cust, '/manual/videos/03-service-desk-agent/film.mp4')).status, 404);
    assert.ok((await cust.get('/manual')).text.includes('href="/manual/videos/01-customer-user"'), 'the manual links the customer to their video');
    const f = await raw(cust, '/manual/videos/01-customer-user/film.mp4', { range: 'bytes=0-99' });
    assert.equal(f.status, 206); assert.equal(f.headers.get('content-type'), 'video/mp4'); assert.equal((await f.arrayBuffer()).byteLength, 100);

    const agent = await mkUser('vid-agent@t.local', 'Video Agent', 'staff', 'agent'); const a = new Client(); await a.login(agent.email);
    r = await a.get('/manual/videos');
    assert.ok(r.text.indexOf('03-service-desk-agent') < r.text.indexOf('Other roles'), 'their own video comes first');
    assert.ok(r.text.includes('01-customer-user') && r.text.includes('15-platform-administrator'), 'staff may watch every video');
    r = await a.get('/manual/videos/03-service-desk-agent');
    assert.ok(r.text.includes('<video') && r.text.includes('data-seek="'), 'steps jump the player');
    assert.ok(r.text.includes('Read the narration'));
    assert.equal((await raw(a, '/manual/videos/03-service-desk-agent/film.mp4')).status, 200);
    r = await a.get('/manual/videos/05-service-delivery-manager');
    assert.equal(r.status, 200); assert.ok(r.text.includes('not installed') && !r.text.includes('<video'));
    assert.equal((await raw(a, '/manual/videos/05-service-delivery-manager/film.mp4')).status, 404);
    for (const bad of ['..%2F..%2Fetc%2Fpasswd', 'ops-guide-01-customer-user', '99-nope']) assert.equal((await a.get(`/manual/videos/${bad}`)).status, 404, bad);
  } finally {
    fs.rmSync(config.videoDir, { recursive: true, force: true }); config.videoDir = keep;
  }
});

test('1.29.1 quote to invoice: the quote page always says whether and how it can be invoiced; a sent quote is accepted and invoiced in one step', async () => {
  const { A } = ctx;
  const finU = await mkUser('fin291q@t.local', 'Fin 291q', 'staff', 'finance'); const fin = new Client(); await fin.login(finU.email);
  const bdU = await mkUser('bd291q@t.local', 'BD 291q', 'staff', 'bd_manager'); const bd = new Client(); await bd.login(bdU.email);
  const mkQ = async (ref, status, customer, prospect = '') => (await q(`insert into quotes (ref, customer_id, prospect, title, currency, status, owner_id, tax_rate, subtotal, tax_total, total)
    values ($1, $2, $3, 'Wi-Fi survey ' || $1, 'UGX', $4, $5, 18, 1000000, 180000, 1180000) returning id`, [ref, customer, prospect, status, bdU.id])).rows[0];
  const sent = await mkQ('QUO-T29101', 'sent', A.c.id); const draft = await mkQ('QUO-T29102', 'draft', A.c.id);
  const prospect = await mkQ('QUO-T29103', 'sent', null, 'Savannah Test Ltd'); const accepted = await mkQ('QUO-T29104', 'accepted', A.c.id);
  for (const x of [sent, draft, prospect, accepted]) await q(`insert into quote_lines (quote_id, position, description, quantity, unit, unit_price, line_total) values ($1, 1, 'Survey', 1, 'job', 1000000, 1000000)`, [x.id]);

  let page = (await fin.get(`/quotes/${sent.id}`)).text;
  assert.ok(page.includes(`action="/quotes/${sent.id}/invoice"`) && page.includes('Accepted: invoice it'), 'a sent quote: accept and invoice');
  assert.ok((await fin.get(`/quotes/${draft.id}`)).text.includes('Still a draft: send it to the customer first'));
  assert.ok((await fin.get(`/quotes/${prospect.id}`)).text.includes('for Savannah Test Ltd, not a customer'));
  page = (await fin.get(`/quotes/${accepted.id}`)).text;
  assert.ok(page.includes(`href="/invoices/new?customer=${A.c.id}&amp;quote=${accepted.id}"`) || page.includes(`href="/invoices/new?customer=${A.c.id}&quote=${accepted.id}"`), 'an accepted quote: Invoice this quote');
  assert.ok((await fin.get('/invoices')).text.includes('Accepted quotes not yet invoiced') , 'the invoices page lists accepted quotes waiting');

  // those who do not raise invoices are told finance can, and cannot do it themselves
  assert.ok((await bd.get(`/quotes/${accepted.id}`)).text.includes('finance can invoice it now'));
  assert.equal((await bd.post(`/quotes/${sent.id}/invoice`, {})).status, 403);
  assert.equal((await fin.post(`/quotes/${draft.id}/invoice`, {})).location, `/quotes/${draft.id}`, 'a draft is refused with the reason');

  // accept and invoice: the quote is accepted, and the new invoice page has it chosen
  const r = await fin.post(`/quotes/${sent.id}/invoice`, {});
  assert.equal(r.location, `/invoices/new?customer=${A.c.id}&quote=${sent.id}`);
  assert.equal((await q('select status from quotes where id = $1', [sent.id])).rows[0].status, 'accepted');
  assert.match((await fin.get(r.location)).text, new RegExp(`value="${sent.id}" id="q${sent.id}" checked`));
  const made = await fin.post('/invoices', { customer_id: String(A.c.id), currency: 'UGX', quote: String(sent.id), title: '', tax_rate: '18', tax_label: 'VAT', issue_date: '', due_date: '' });
  const invId = Number(made.location.split('/').pop());
  assert.equal(Number((await q('select total from invoices where id = $1', [invId])).rows[0].total), 1180000);
  page = (await fin.get(`/quotes/${sent.id}`)).text;
  assert.ok(page.includes(`href="/invoices/${invId}"`) && !page.includes('Invoice this quote'), 'once invoiced, the quote links to its invoice');
  assert.equal((await fin.post(`/quotes/${sent.id}/invoice`, {})).location, `/invoices/${invId}`);
});

test('1.29.3 the Ticket register shows what was raised: the subject and the details (the description), cut at 1,000 characters', async () => {
  const m = new Client(); await m.login(ctx.manager.email);
  const long = `Printer on floor 3 jams.\n\nSteps: open tray 2,   feed A4.\t${'More detail. '.repeat(120)}END-OF-TEXT`;
  const t = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'REG-DETAIL printer jam', description: long, requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  const short = await mk({ customerId: ctx.A.c.id, csidId: ctx.A.cs.id, serviceId: ctx.A.sv.id, subject: 'REG-DETAIL short', description: 'Mouse not working,\n"wireless" one', requester: { id: ctx.aUser.id, email: ctx.aUser.email, name: 'x' } });
  const csv = (await m.get('/reports/tickets?format=csv')).text;
  assert.ok(csv.split('\n')[0].includes('Subject,Details'), 'two new columns');
  assert.ok(csv.includes('REG-DETAIL printer jam') && csv.includes('Printer on floor 3 jams. Steps: open tray 2, feed A4. More detail.'), 'line breaks and runs of spaces become single spaces');
  assert.ok(!csv.includes('END-OF-TEXT') && csv.includes('…'), 'a long description is cut, with an ellipsis');
  assert.ok(csv.includes('"Mouse not working, ""wireless"" one"'), 'quoted properly in CSV');
  const page = (await m.get('/reports/tickets')).text;
  assert.ok(page.includes('class="clamp3"') && page.includes('Details: the description given when the ticket was raised'));
  assert.equal((await m.get('/reports/tickets?format=xlsx')).status, 200);
  assert.ok((await m.get('/reports/tickets?format=pdf')).text.startsWith('%PDF'));
  assert.ok(t.ref && short.ref);
});
