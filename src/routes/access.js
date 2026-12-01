'use strict';
// Roles and access (1.28.0): what each role may do (the built-in defaults plus the administrator's changes), who has a permission,
// and the access review (every account, its roles, last sign-in and two-step verification, with what needs a look), recorded as evidence.
const express = require('express');
const { q, tx } = require('../db');
const perms = require('../lib/perms');
const audit = require('../lib/audit');
const settings = require('../lib/settings');
const reporting = require('../lib/reporting');
const u = require('../lib/util');
const tickets = require('../services/tickets');
const { wrap } = require('./util');
const { requireStaff } = require('../middleware/auth');

const router = express.Router();
const config = require('../config');
// "2026-11-20 14:05" in the application time zone, or "never"
const when = (d) => (d ? new Intl.DateTimeFormat('sv-SE', { timeZone: config.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(d)) : 'never');
const db0 = { query: q };
// administrators change; auditors read
const canRead = (user) => perms.can(user, 'user.manage') || perms.can(user, 'audit.view');
const read = [requireStaff, (req, res, next) => (canRead(req.user) ? next() : res.status(403).render('error', { title: 'Not allowed', message: 'Only administrators and auditors can see roles and access.' }))];
const manage = [requireStaff, (req, res, next) => (perms.can(req.user, 'user.manage') ? next() : res.status(403).render('error', { title: 'Not allowed', message: 'Only administrators can change roles and access.' }))];
const ALL_PERMS = () => perms.MODULES.flatMap(([, , list]) => list.map(([p]) => p));

/** How many people hold each role, as their main role and as an additional one. */
async function roleCounts() {
  const rows = (await q(`select r as role, sum(main)::int as main, sum(extra)::int as extra from (
      select role as r, 1 as main, 0 as extra from users where kind = 'staff' and active
      union all select unnest(extra_roles), 0, 1 from users where kind = 'staff' and active) x group by r`)).rows;
  return Object.fromEntries(rows.map((r) => [r.role, r]));
}
async function changes() {
  return (await q(`select rp.role, rp.perm, rp.granted, rp.changed_at, u.name as changed_by_name from role_permissions rp left join users u on u.id = rp.changed_by order by rp.role, rp.perm`)).rows;
}

router.get('/admin/roles', ...read, wrap(async (req, res) => {
  await perms.refresh(db0, true);
  const role = u.oneOf(req.query.role, perms.STAFF_ROLES, 'service_manager');
  const diff = (await changes()).filter((c) => c.role === role);
  const changed = Object.fromEntries(diff.map((c) => [c.perm, c]));
  const allChanges = await changes();
  res.render('admin/roles', { title: 'Roles and access', role, perms, counts: await roleCounts(), changed, allChanges, canManage: perms.can(req.user, 'user.manage'),
    has: (p) => perms.rolesFor(p).includes(role), byDefault: (p) => (perms.GRANTS[p] || []).includes(role) });
}));

router.post('/admin/roles/:role', ...manage, wrap(async (req, res) => {
  const role = u.oneOf(req.params.role, perms.STAFF_ROLES);
  if (!role) return res.status(404).render('error', { title: 'Not found', message: 'No such role.' });
  const want = new Set([].concat(req.body.perm || []).filter((p) => perms.GRANTS[p]));
  const added = []; const removed = [];
  await tx(async (db) => {
    for (const p of ALL_PERMS()) {
      const def = perms.GRANTS[p].includes(role);
      let on = want.has(p);
      if ((perms.LOCKED[role] || []).includes(p)) on = true;                          // administrators keep administration
      if (perms.ADMIN_ONLY.includes(p) && role !== 'platform_admin') on = false;     // and nobody else gets it
      const before = perms.rolesFor(p).includes(role);
      if (on === def) await db.query('delete from role_permissions where role = $1 and perm = $2', [role, p]);
      else await db.query(`insert into role_permissions (role, perm, granted, changed_by, changed_at) values ($1,$2,$3,$4,now())
                             on conflict (role, perm) do update set granted = excluded.granted, changed_by = excluded.changed_by, changed_at = now()`, [role, p, on, req.user.id]);
      if (on && !before) added.push(p); if (!on && before) removed.push(p);
    }
    if (added.length || removed.length) {
      await audit(db, req.user, 'role_permissions_changed', 'role', role, [added.length && `added: ${added.join(', ')}`, removed.length && `removed: ${removed.join(', ')}`].filter(Boolean).join('; '), null, req.ip);
    }
  });
  await perms.refresh(db0, true);
  req.flash('success', added.length || removed.length ? `${perms.ROLE_LABELS[role]}: ${added.length} permission(s) added, ${removed.length} removed. It applies at once to everyone with this role.` : 'Nothing changed.');
  res.redirect(`/admin/roles?role=${role}`);
}));

router.post('/admin/roles/:role/reset', ...manage, wrap(async (req, res) => {
  const role = u.oneOf(req.params.role, perms.STAFF_ROLES);
  if (!role) return res.status(404).render('error', { title: 'Not found', message: 'No such role.' });
  const r = await q('delete from role_permissions where role = $1 returning perm', [role]);
  if (r.rows.length) await audit(db0, req.user, 'role_permissions_reset', 'role', role, `back to the defaults (${r.rows.map((x) => x.perm).join(', ')})`, null, req.ip);
  await perms.refresh(db0, true);
  req.flash('success', `${perms.ROLE_LABELS[role]} is back to the default permissions.`);
  res.redirect(`/admin/roles?role=${role}`);
}));

// every role against every permission, on screen or as Excel / PDF / CSV
router.get('/admin/roles/matrix', ...read, wrap(async (req, res) => {
  await perms.refresh(db0, true);
  const rows = perms.MODULES.flatMap(([, title, list]) => list.map(([p, what]) => {
    const r = { module: title, perm: p, what };
    for (const role of perms.STAFF_ROLES) r[role] = perms.rolesFor(p).includes(role) ? 'Yes' : '';
    return r;
  }));
  const columns = [{ key: 'module', header: 'Module', width: 18 }, { key: 'what', header: 'Permission', width: 40, weight: 4 }, { key: 'perm', header: 'Code', width: 22 },
    ...perms.STAFF_ROLES.map((r) => ({ key: r, header: perms.ROLE_LABELS[r], width: 12 }))];
  const format = u.oneOf(req.query.format, reporting.FORMATS, 'html');
  if (format !== 'html') {
    await audit(db0, req.user, 'report_exported', 'report', 'role_matrix', format, null, req.ip);
    if (reporting.send(res, format, { title: 'Roles and permissions', subtitle: 'Defaults plus the administrator\'s changes', columns, rows }, req.user)) return undefined;
  }
  return res.render('admin/role_matrix', { title: 'Roles and permissions', rows, perms });
}));

// who has a permission now (through their main role or an additional one)
router.get('/admin/roles/who', ...read, wrap(async (req, res) => {
  await perms.refresh(db0, true);
  const perm = perms.GRANTS[req.query.perm] ? req.query.perm : 'ticket.view';
  const roles = perms.rolesFor(perm);
  const people = (await q(`select id, name, email, role, extra_roles, last_login_at, totp_enabled from users where kind = 'staff' and active and (role = any($1::text[]) or extra_roles && $1::text[]) order by name`, [roles])).rows;
  res.render('admin/role_who', { title: 'Who can', perm, roles, people, perms });
}));

// ---------------------------------------------------------------- access review
async function reviewRows(dormantDays, mfaRoles) {
  const rows = (await q(`select u.id, u.name, u.email, u.kind, u.role, u.extra_roles, u.auth_source, u.totp_enabled, u.last_login_at, u.created_at, u.must_change_password,
                                c.name as customer_name, c.status as customer_status
                           from users u left join customers c on c.id = u.customer_id where u.active order by u.kind desc, u.name`)).rows;
  const now = Date.now(); const day = 864e5;
  return rows.map((r) => {
    const flags = [];
    const last = r.last_login_at ? new Date(r.last_login_at).getTime() : null;
    if (!last && now - new Date(r.created_at).getTime() > 14 * day) flags.push(['never', 'Never signed in']);
    if (last && now - last > dormantDays * day) flags.push(['dormant', `Not signed in for ${Math.floor((now - last) / day)} days`]);
    if (r.kind === 'staff' && !r.totp_enabled && perms.hasRole(r, mfaRoles)) flags.push(['mfa', 'Role requires two-step verification; not set up']);
    if (r.kind === 'staff' && perms.hasRole(r, ['platform_admin']) && !r.totp_enabled) flags.push(['admin_mfa', 'Administrator without two-step verification']);
    if ((r.extra_roles || []).length >= 3) flags.push(['many', `${(r.extra_roles || []).length} additional roles`]);
    if (r.customer_status === 'suspended') flags.push(['suspended', 'Customer is suspended']);
    const roles = perms.rolesOf(r).map((x) => perms.ROLE_LABELS[x] || x);
    return { ...r, flags, roles, rolesText: roles.join(' + '), flagsText: flags.map((f) => f[1]).join('; '), admin: perms.hasRole(r, ['platform_admin']) };
  });
}
const lastReview = async () => (await q('select id, reviewer_name, reviewed_at, accounts, flagged, note from access_reviews order by reviewed_at desc limit 1')).rows[0] || null;

router.get('/admin/access-review', ...read, wrap(async (req, res) => {
  const dormantDays = Number(await settings.get(db0, 'access_dormant_days', 90)) || 90;
  const mfaRoles = (await settings.get(db0, 'mfa_required_roles', ['platform_admin'])) || [];
  const all = await reviewRows(dormantDays, mfaRoles);
  const f = { kind: u.oneOf(req.query.kind, ['staff', 'customer', 'all'], 'staff'), flagged: req.query.flagged === '1', role: u.oneOf(req.query.role, [...perms.STAFF_ROLES, ...perms.CUSTOMER_ROLES], '') };
  const rows = all.filter((r) => (f.kind === 'all' || r.kind === f.kind) && (!f.flagged || r.flags.length) && (!f.role || perms.rolesOf(r).includes(f.role)));
  const format = u.oneOf(req.query.format, reporting.FORMATS, 'html');
  if (format !== 'html') {
    const columns = [{ key: 'name', header: 'Name', width: 22, weight: 2 }, { key: 'email', header: 'E-mail', width: 28, weight: 2 }, { key: 'kind', header: 'Type', width: 9 },
      { key: 'customer_name', header: 'Customer', width: 20 }, { key: 'rolesText', header: 'Roles', width: 30, weight: 2 }, { key: 'auth_source', header: 'Sign-in', width: 10 },
      { key: 'totp_enabled', header: 'Two-step', width: 9 }, { key: 'last_text', header: 'Last sign-in', width: 17 }, { key: 'flagsText', header: 'Needs a look', width: 36, weight: 3 }];
    await audit(db0, req.user, 'report_exported', 'report', 'access_review', `${format}, ${rows.length} accounts`, null, req.ip);
    if (reporting.send(res, format, { title: 'Access review', subtitle: `${rows.length} active accounts`, columns, rows: rows.map((r) => ({ ...r, totp_enabled: r.totp_enabled ? 'on' : 'off', last_text: when(r.last_login_at) })) }, req.user)) return undefined;
  }
  const past = (await q('select id, reviewer_name, reviewed_at, accounts, flagged, note from access_reviews order by reviewed_at desc limit 20')).rows;
  const summary = { staff: all.filter((r) => r.kind === 'staff').length, customers: all.filter((r) => r.kind === 'customer').length, flagged: all.filter((r) => r.flags.length).length,
    admins: all.filter((r) => r.admin).length, noMfaStaff: all.filter((r) => r.kind === 'staff' && !r.totp_enabled).length };
  const lr = past[0] || null;
  res.render('admin/access_review', { title: 'Access review', rows, f, summary, past, last: lr, overdue: !lr || Date.now() - new Date(lr.reviewed_at).getTime() > 90 * 864e5,
    dormantDays, perms, canManage: perms.can(req.user, 'user.manage') });
}));

// Record that the review was done: who, when, what was seen (all active accounts) and a note. Administrators and auditors may record it.
router.post('/admin/access-review', ...read, wrap(async (req, res) => {
  const note = u.str(req.body.note, 2000);
  if (!note) throw new tickets.UserError('Say what was checked and what was done (for example: three dormant accounts disabled, two roles reduced).');
  const dormantDays = Number(await settings.get(db0, 'access_dormant_days', 90)) || 90;
  const mfaRoles = (await settings.get(db0, 'mfa_required_roles', ['platform_admin'])) || [];
  const all = await reviewRows(dormantDays, mfaRoles);
  const snapshot = all.map((r) => ({ name: r.name, email: r.email, kind: r.kind, customer: r.customer_name || '', roles: r.rolesText, two_step: r.totp_enabled, last_sign_in: r.last_login_at, needs_a_look: r.flagsText }));
  const flagged = all.filter((r) => r.flags.length).length;
  const r = (await q(`insert into access_reviews (reviewed_by, reviewer_name, accounts, flagged, note, snapshot) values ($1,$2,$3,$4,$5,$6) returning id`,
    [req.user.id, req.user.name, all.length, flagged, note, JSON.stringify(snapshot)])).rows[0];
  await audit(db0, req.user, 'access_review_recorded', 'access_review', String(r.id), `${all.length} accounts, ${flagged} needing a look: ${note}`.slice(0, 500), null, req.ip);
  req.flash('success', `Access review recorded (${all.length} accounts). The list as it was now is kept with it.`);
  res.redirect('/admin/access-review');
}));

router.get('/admin/access-review/:id(\\d+)', ...read, wrap(async (req, res) => {
  const r = (await q('select * from access_reviews where id = $1', [u.id(req.params.id)])).rows[0];
  if (!r) return res.status(404).render('error', { title: 'Not found', message: 'That review does not exist.' });
  const columns = [{ key: 'name', header: 'Name', width: 22, weight: 2 }, { key: 'email', header: 'E-mail', width: 28, weight: 2 }, { key: 'kind', header: 'Type', width: 9 },
    { key: 'customer', header: 'Customer', width: 20 }, { key: 'roles', header: 'Roles', width: 30, weight: 2 }, { key: 'two_step_text', header: 'Two-step', width: 9 },
    { key: 'last_text', header: 'Last sign-in', width: 17 }, { key: 'needs_a_look', header: 'Needs a look', width: 36, weight: 3 }];
  const rows = (r.snapshot || []).map((x) => ({ ...x, two_step_text: x.two_step ? 'on' : 'off', last_text: when(x.last_sign_in) }));
  const format = u.oneOf(req.query.format, reporting.FORMATS, 'xlsx');
  const day = when(r.reviewed_at).slice(0, 10);
  if (reporting.send(res, format === 'html' ? 'xlsx' : format, { title: `Access review ${day}`, subtitle: `By ${r.reviewer_name}: ${r.note}`, columns, rows }, req.user)) return undefined;
  return res.redirect('/admin/access-review');
}));

module.exports = router;
