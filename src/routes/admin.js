'use strict';
// Users, settings, audit log and reports.
const express = require('express');
const { q, tx } = require('../db');
const perms = require('../lib/perms');
const settings = require('../lib/settings');
const config = require('../config');
const password = require('../lib/password');
const audit = require('../lib/audit');
const u = require('../lib/util');
const tickets = require('../services/tickets');
const directory = require('../services/directory');
const contracts = require('../services/contracts');
const tenders = require('../services/tenders');
const pipeline = require('../services/pipeline');
const ldap = require('../lib/ldap');
const { wrap, upload } = require('./util');
const csrf = require('../lib/csrf');
const storage = require('../lib/storage');
const fs = require('fs');
const branding = require('../services/branding');
const { requireStaff, requirePerm } = require('../middleware/auth');

const router = express.Router();

// ---------------------------------------------------------------- administration hub
// Settings, users, directory and audit are kept off the sidebar; they are reached from here (user menu, top right).
const adminTiles = require('../lib/admin_tiles').tiles;
router.get('/admin', requireStaff, wrap(async (req, res) => {
  const tiles = adminTiles(req.user);
  if (!tiles.length) throw new tickets.UserError('You do not have access to any administration functions.', 403);
  // what an administrator should know about the set-up (from the 1.28.0 security audit)
  const checks = [];
  if (perms.can(req.user, 'settings.manage') || perms.can(req.user, 'user.manage')) {
    if (!config.avCommand) checks.push(['Virus scanning is off', 'Uploaded and e-mailed files are not scanned. Re-run the installer with --with-clamav, or install ClamAV and set AV_COMMAND in /etc/itsm/itsm.env (README, Security set-up).']);
    if (!config.secureCookies) checks.push(['The site is not on HTTPS', `BASE_URL is ${config.baseUrl}. Passwords and sessions cross the network unprotected. Run the installer with a certificate.`]);
    if ((await settings.get({ query: q }, 'inbound_sender_check', 'strict')) === 'relaxed') checks.push(['E-mail senders are trusted without confirmation', 'Settings, Security: customers are believed when the mail server reports nothing. Use the strict setting if your mail server adds SPF/DKIM/DMARC results.']);
    const lr = (await q('select max(reviewed_at) as at from access_reviews')).rows[0].at;
    if (!lr || Date.now() - new Date(lr).getTime() > 90 * 864e5) checks.push(['Access review due', lr ? 'The last access review is more than 90 days old.' : 'No access review has been recorded yet.', '/admin/access-review']);
    // connections that send passwords unencrypted (1.28.7, review S14)
    const smtp = (await settings.get({ query: q }, 'smtp', null)) || {};
    if (smtp.server && smtp.security === 'none') checks.push(['Outgoing e-mail is not encrypted', `The mail server ${smtp.server} is used without TLS, so its password and every message cross the network readable. Choose STARTTLS or SSL/TLS.`, '/mail#outgoing']);
    else if (smtp.server && smtp.allow_untrusted) checks.push(['The mail server certificate is not checked', `Messages to ${smtp.server} are encrypted, but any certificate is accepted. Install the server's certificate and turn the exception off.`, '/mail#outgoing']);
    const dir = (await settings.get({ query: q }, 'ldap', null)) || {};
    if (dir.enabled && dir.security === 'none') checks.push(['Active Directory passwords are sent unencrypted', 'Directory sign-in uses plain LDAP, so every password typed at sign-in crosses the network readable. Choose LDAPS or StartTLS.', '/admin/users#directory']);
    // demo accounts sign in with a password published in the code (1.28.7, review S15)
    const demo = (await q(`select count(*)::int as n from users where active and email like '%@demo.invalid'`)).rows[0].n;
    if (demo) checks.push(['Demo accounts are active', `${demo} demo account${demo === 1 ? '' : 's'} can sign in with the password published in the code. Remove them before real use: node scripts/demo-data.js remove (README, Demo data).`]);
    const noMfa = (await q(`select count(*)::int as n from users where kind = 'staff' and active and not totp_enabled and (role = 'platform_admin')`)).rows[0].n;
    if (noMfa) checks.push(['Administrators without two-step verification', `${noMfa} administrator account${noMfa === 1 ? '' : 's'} can sign in with a password alone.`, '/admin/access-review?flagged=1']);
  }
  res.render('admin/index', { title: 'Administration', tiles, checks });
}));

// ---------------------------------------------------------------- users
router.get('/admin/users', requireStaff, requirePerm('user.manage'), wrap(async (req, res) => {
  await usersPage(req, res);
}));

// locked: locked for everyone (locked_until), or by too many wrong passwords or codes from one address in the lock-out window (1.28.6)
const userRows = async () => (await q(`select u.id, u.name, u.email, u.auth_source, u.kind, u.role, u.extra_roles, u.role_locked, u.active, u.available, u.totp_enabled, u.last_login_at, c.name as customer_name,
    (coalesce(u.locked_until > now(), false) or exists (select 1 from login_failures f where f.user_id = u.id and f.at > now() - ($1 || ' minutes')::interval
       group by f.ip having count(*) >= $2)) as locked
  from users u left join customers c on c.id = u.customer_id order by u.kind, u.name`, [String(config.lockoutMinutes), config.lockoutAttempts])).rows;

router.post('/admin/users', requireStaff, requirePerm('user.manage'), wrap(async (req, res) => {
  const email = u.email(req.body.email); const name = u.str(req.body.name, 120);
  const role = u.oneOf(req.body.role, perms.STAFF_ROLES);
  if (!email || !name || !role) throw new tickets.UserError('Enter a name, a valid email address and a role.');
  if ((await q('select 1 from users where lower(email) = $1', [email])).rows.length) throw new tickets.UserError('That email address is already registered.');
  const temp = password.randomPassword();
  const r = await q(`insert into users (email, name, kind, role, password_hash, password_changed_at, must_change_password) values ($1,$2,'staff',$3,$4,now(),true) returning id`, [email, name, role, await password.hash(temp)]);
  await audit({ query: q }, req.user, 'user_created', 'user', r.rows[0].id, `${email} as ${role}`, null, req.ip);
  await usersPage(req, res, { newPassword: { email, password: temp, hours: Number(await settings.get({ query: q }, 'one_time_password_hours', 72)) || 72 } });
}));

router.post('/admin/users/:id(\\d+)', requireStaff, requirePerm('user.manage'), wrap(async (req, res) => {
  const id = u.id(req.params.id);
  await tx(async (db) => {
    const target = (await db.query('select * from users where id = $1 for update', [id])).rows[0];
    if (!target) throw new tickets.UserError('User not found.', 404);
    const active = req.body.active === 'on'; const available = req.body.available === 'on';
    const role = target.kind === 'staff' ? u.oneOf(req.body.role, perms.STAFF_ROLES, target.role) : target.role;
    if (target.id === req.user.id && (!active || role !== 'platform_admin')) throw new tickets.UserError('You cannot disable or demote your own account.');
    if (target.role === 'platform_admin' && (!active || role !== 'platform_admin')) {
      const others = (await db.query(`select count(*)::int as n from users where role = 'platform_admin' and active and id <> $1`, [id])).rows[0].n;
      if (!others) throw new tickets.UserError('There must be at least one active platform administrator.');
    }
    // additional roles (1.28.0): staff only; never the main role again, never platform administrator (that is always a main role)
    const extra = target.kind === 'staff' && req.body.extra_form === '1'
      ? [...new Set([].concat(req.body.extra_roles || []).filter((r) => perms.STAFF_ROLES.includes(r) && r !== role && r !== 'platform_admin'))]
      : (target.extra_roles || []).filter((r) => r !== role);
    await db.query('update users set active = $2, available = $3, role = $4, extra_roles = $5 where id = $1', [id, active, available, role, extra]);
    if (!active) await db.query(`delete from session where sess::jsonb ->> 'uid' = $1`, [String(id)]);   // end open sessions at once
    const was = (target.extra_roles || []).slice().sort().join(','); const now = extra.slice().sort().join(',');
    await audit(db, req.user, 'user_updated', 'user', id, `${target.email}: role ${role}${extra.length ? ` + ${extra.join(', ')}` : ''}, active ${active}, available ${available}${was !== now ? ` (additional roles were: ${was || 'none'})` : ''}`, target.customer_id, req.ip);
  });
  req.flash('success', 'Saved.');
  res.redirect('/admin/users');
}));

router.post('/admin/users/:id(\\d+)/reset-password', requireStaff, requirePerm('user.manage'), wrap(async (req, res) => {
  const id = u.id(req.params.id);
  const temp = password.randomPassword();
  const r = await q(`update users set password_hash = $2, password_changed_at = now(), must_change_password = true, failed_logins = 0, locked_until = null where id = $1 and auth_source = 'local' returning id, email, name, customer_id`, [id, await password.hash(temp)]);
  await q('delete from login_failures where user_id = $1', [id]);
  if (!r.rows[0]) throw new tickets.UserError('User not found, or the password is managed in Active Directory.', 404);
  await q(`delete from session where sess::jsonb ->> 'uid' = $1`, [String(id)]);
  await audit({ query: q }, req.user, 'password_reset', 'user', id, r.rows[0].email, r.rows[0].customer_id, req.ip);
  await require('../lib/account_notice').send({ query: q }, r.rows[0], 'password_reset');
  await usersPage(req, res, { newPassword: { email: r.rows[0].email, password: temp, hours: Number(await settings.get({ query: q }, 'one_time_password_hours', 72)) || 72 } });
}));

// Locked out by wrong passwords or codes (1.28.6): unlock without changing the password or two-step set-up.
router.post('/admin/users/:id(\\d+)/unlock', requireStaff, requirePerm('user.manage'), wrap(async (req, res) => {
  const id = u.id(req.params.id);
  const r = await q('update users set failed_logins = 0, locked_until = null where id = $1 returning email, customer_id', [id]);
  if (!r.rows[0]) throw new tickets.UserError('User not found.', 404);
  await q('delete from login_failures where user_id = $1', [id]);
  await audit({ query: q }, req.user, 'account_unlocked', 'user', id, r.rows[0].email, r.rows[0].customer_id, req.ip);
  req.flash('success', `${r.rows[0].email} can sign in again.`);
  res.redirect('/admin/users');
}));

// Two-step verification lost (phone lost, or the secret can no longer be read): the person enrols again at the next sign-in.
router.post('/admin/users/:id(\\d+)/reset-mfa', requireStaff, requirePerm('user.manage'), wrap(async (req, res) => {
  const id = u.id(req.params.id);
  const r = await q(`update users set totp_secret = null, totp_enabled = false, totp_last_step = null, failed_logins = 0, locked_until = null where id = $1 and totp_enabled returning id, email, name, customer_id`, [id]);
  await q('delete from login_failures where user_id = $1', [id]);
  if (!r.rows[0]) throw new tickets.UserError('That person does not have two-step verification switched on.', 404);
  await q(`delete from session where sess::jsonb ->> 'uid' = $1`, [String(id)]);
  await audit({ query: q }, req.user, 'mfa_reset', 'user', id, r.rows[0].email, r.rows[0].customer_id, req.ip);
  await require('../lib/account_notice').send({ query: q }, r.rows[0], 'mfa_reset');
  req.flash('success', `Two-step verification was switched off for ${r.rows[0].email}. If their role requires it, they are asked to set it up again at their next sign-in.`);
  res.redirect('/admin/users');
}));

// ---------------------------------------------------------------- settings
const SETTING_KEYS = ['one_time_password_hours', 'priority_matrix', 'categories', 'resolution_codes', 'sla_pause_statuses', 'reopen_window_days', 'auto_close_days', 'mfa_required_roles', 'attachment_blocked_ext', 'attachment_max_mb', 'sla_warn_percent', 'email_ack_per_sender_per_hour', 'default_sla_policy', 'default_currency', 'retention_notification_days', 'retention_audit_years', 'retention_ticket_years', 'quote_company', 'quote_tax_rate', 'quote_tax_label', 'quote_validity_days', 'quote_terms', 'guest_requests_enabled', 'login_notice', 'lpo_terms', 'lpo_delivery_address', 'invoice_terms', 'invoice_due_days', 'invoice_bank_details', 'invoice_hourly_rate', 'access_dormant_days', 'inbound_sender_check', 'tender_reminder_days', 'contract_types', 'contract_reminder_days', 'contract_expiring_days', 'tender_types', 'tender_require_reviews', 'tender_status_labels', 'pipeline_probabilities', 'pipeline_stage_labels', 'opportunity_categories', 'currencies', 'departments', 'branding_logo_recolor'];

router.get('/admin/settings', requireStaff, requirePerm('settings.manage'), wrap(async (req, res) => {
  const s = await settings.getAll({ query: q }, SETTING_KEYS);
  const policies = (await q('select id, name from sla_policies where active order by name')).rows;
  res.render('admin/settings', { title: 'Settings', s, policies, apRules: await require('../services/approvals').rules({ query: q }), apRoles: require('../services/approvals').APPROVER_ROLES, tenderStatuses: tenders.STATUS_LABELS, pipelineStages: pipeline.STAGE_LABELS, pipelineDefaults: pipeline.DEFAULT_PROB, contractTypes: contracts.DEFAULT_TYPES, tenderTypes: tenders.DEFAULT_TYPES, roles: [...perms.STAFF_ROLES, ...perms.CUSTOMER_ROLES], statuses: tickets.ALL_STATUSES });
}));

const lines = (v, max = 60) => String(v || '').split(/\r?\n/).map((x) => u.str(x, max)).filter(Boolean);

router.post('/admin/settings', requireStaff, requirePerm('settings.manage'), wrap(async (req, res) => {
  const b = req.body;
  const matrix = {};
  for (const i of [1, 2, 3]) { matrix[i] = {}; for (const g of [1, 2, 3]) { const p = u.intIn(b[`m_${i}_${g}`], 1, 4); if (!p) throw new tickets.UserError('Every impact and urgency combination needs a priority from 1 to 4.'); matrix[i][g] = p; } }
  const cats = lines(b.categories); const codes = lines(b.resolution_codes).map((c) => c.toLowerCase().replace(/[^a-z0-9_]+/g, '_'));
  if (!cats.length || !codes.length) throw new tickets.UserError('Categories and resolution codes cannot be empty.');
  const arr = (v) => (Array.isArray(v) ? v : v ? [v] : []);
  // approvals card: read and check before anything is saved
  let ap = null;
  if (b.approvals_form !== undefined) {
    const A = require('../services/approvals');
    const pick = (v) => arr(v).filter((r) => A.APPROVER_ROLES.includes(r));
    ap = {
      approvals_quote_enabled: b.approvals_quote_enabled === '1', approvals_quote_limits: A.parseLimits(b.approvals_quote_limits),
      approvals_quote_discount_pct: u.intIn(b.approvals_quote_discount_pct, 0, 100) ?? 0, approvals_quote_roles: pick(b.approvals_quote_roles),
      approvals_lpo_enabled: b.approvals_lpo_enabled === '1', approvals_lpo_roles: pick(b.approvals_lpo_roles),
      approvals_lpo_l2_limits: A.parseLimits(b.approvals_lpo_l2_limits), approvals_lpo_l2_roles: pick(b.approvals_lpo_l2_roles),
      approvals_change_enabled: b.approvals_change_enabled === '1', approvals_change_roles: pick(b.approvals_change_roles), approvals_change_l2_roles: pick(b.approvals_change_l2_roles),
    };
    if (ap.approvals_change_enabled && !ap.approvals_change_roles.length) throw new tickets.UserError('Choose at least one role that approves changes, or turn change approval off.');
    if (ap.approvals_quote_enabled && !ap.approvals_quote_roles.length) throw new tickets.UserError('Choose at least one role that approves quotes, or turn quote approval off.');
    if (ap.approvals_lpo_enabled && !ap.approvals_lpo_roles.length) throw new tickets.UserError('Choose at least one role that approves purchase orders, or turn LPO approval off.');
    if (ap.approvals_lpo_enabled && Object.keys(ap.approvals_lpo_l2_limits).length && !ap.approvals_lpo_l2_roles.length) throw new tickets.UserError('Choose who gives the second approval of large purchase orders, or leave its limits empty.');
  }
  await tx(async (db) => {
    const set = (k, v) => settings.set(db, k, v);
    if (ap) for (const [k, v] of Object.entries(ap)) await set(k, v);
    await set('priority_matrix', matrix);
    await set('categories', cats); await set('resolution_codes', codes);
    await set('sla_pause_statuses', arr(b.sla_pause_statuses).filter((x) => tickets.ALL_STATUSES.includes(x)));
    await set('mfa_required_roles', arr(b.mfa_required_roles).filter((x) => [...perms.STAFF_ROLES, ...perms.CUSTOMER_ROLES].includes(x)));
    await set('reopen_window_days', u.intIn(b.reopen_window_days, 0, 365) ?? 5);
    await set('auto_close_days', u.intIn(b.auto_close_days, 1, 365) ?? 3);
    await set('attachment_max_mb', u.intIn(b.attachment_max_mb, 1, 25) ?? 10);
    await set('attachment_blocked_ext', String(b.attachment_blocked_ext || '').split(/[,\s]+/).map((x) => x.toLowerCase().replace(/[^a-z0-9]/g, '')).filter(Boolean));
    await set('sla_warn_percent', u.intIn(b.sla_warn_percent, 1, 90) ?? 20);
    await set('email_ack_per_sender_per_hour', u.intIn(b.email_ack_per_sender_per_hour, 1, 50) ?? 3);
    await set('retention_notification_days', u.intIn(b.retention_notification_days, 0, 3650) ?? 365);
    await set('retention_audit_years', u.intIn(b.retention_audit_years, 0, 50) ?? 0);
    await set('retention_ticket_years', u.intIn(b.retention_ticket_years, 0, 50) ?? 0);
    await set('default_sla_policy', u.id(b.default_sla_policy));
    if (b.login_notice !== undefined) await set('login_notice', u.str(b.login_notice, 1000));
    if (b.guest_requests_enabled !== undefined) await set('guest_requests_enabled', b.guest_requests_enabled !== 'off');
    if (b.quote_company_name !== undefined) await set('branding_logo_recolor', b.branding_logo_recolor === '1');   // the box sits beside the company name
    if (b.quote_company_name !== undefined) {                       // the Quotes card (absent from older forms: then nothing changes)
      await set('quote_company', { name: u.str(b.quote_company_name, 120), address: u.str(b.quote_company_address, 500), phone: u.str(b.quote_company_phone, 60),
        email: u.str(b.quote_company_email, 120), website: u.str(b.quote_company_website, 120), tax_id: u.str(b.quote_company_tax_id, 60) });
      const rate = u.money(b.quote_tax_rate, 100);
      if (rate === null || Number.isNaN(rate)) throw new tickets.UserError('The quote tax rate is a percentage from 0 to 100.');
      await set('quote_tax_rate', rate);
      await set('quote_tax_label', u.str(b.quote_tax_label, 20) || 'VAT');
      await set('quote_validity_days', u.intIn(b.quote_validity_days, 0, 365) ?? 30);
      await set('quote_terms', u.str(b.quote_terms, 4000));
      if (b.lpo_terms !== undefined) await set('lpo_terms', u.str(b.lpo_terms, 4000));
      if (b.lpo_delivery_address !== undefined) await set('lpo_delivery_address', u.str(b.lpo_delivery_address, 500));
      if (b.inbound_sender_check !== undefined) await set('inbound_sender_check', u.oneOf(b.inbound_sender_check, ['strict', 'relaxed'], 'strict'));
      if (b.access_dormant_days !== undefined) await set('access_dormant_days', u.intIn(b.access_dormant_days, 14, 730) ?? 90);
      if (b.one_time_password_hours !== undefined) await set('one_time_password_hours', u.intIn(b.one_time_password_hours, 1, 720) ?? 72);
      if (b.invoice_terms !== undefined) await set('invoice_terms', u.str(b.invoice_terms, 4000));
      if (b.invoice_bank_details !== undefined) await set('invoice_bank_details', u.str(b.invoice_bank_details, 1000));
      if (b.invoice_due_days !== undefined) await set('invoice_due_days', u.intIn(b.invoice_due_days, 0, 365) ?? 30);
      if (b.invoice_hourly_rate !== undefined) {
        const hr = u.money(String(b.invoice_hourly_rate).trim() === '' ? '0' : b.invoice_hourly_rate, 1e12);
        if (hr === null || Number.isNaN(hr)) throw new tickets.UserError('The hourly rate must be a number (0 or more).');
        await set('invoice_hourly_rate', hr);
      }
    }
    const currencies = [...new Set(String(b.currencies || '').split(/[,\s]+/).map((x) => x.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 8)).filter(Boolean))];
    const defCur = (u.str(b.default_currency, 8) || 'UGX').toUpperCase();
    if (!currencies.includes(defCur)) currencies.unshift(defCur);
    await set('default_currency', defCur); await set('currencies', currencies);
    const days = (v, fallback, max = 3650) => { const d = [...new Set(String(v || '').split(/[,\s]+/).map((x) => u.intIn(x, 1, max)).filter(Boolean))].sort((x, y) => y - x); return d.length ? d : fallback; };
    await set('tender_reminder_days', days(b.tender_reminder_days, [14, 7, 3, 1], 365));
    await set('contract_reminder_days', days(b.contract_reminder_days, [90, 60, 30, 14, 7]));
    await set('contract_expiring_days', u.intIn(b.contract_expiring_days, 1, 365) ?? 90);
    await set('tender_require_reviews', b.tender_require_reviews === 'on');
    const list = (v, fallback) => { const l = lines(v, 60); return l.length ? [...new Set(l)] : fallback; };
    await set('contract_types', list(b.contract_types, contracts.DEFAULT_TYPES)); await set('tender_types', list(b.tender_types, tenders.DEFAULT_TYPES));
    await set('opportunity_categories', list(b.opportunity_categories, ['Service', 'Solution', 'Product', 'Other']));
    await set('departments', lines(b.departments, 60));
    const probs = {}; const plabels = {}; const tlabels = {};
    for (const k of pipeline.STAGES) {
      const n = u.intIn(b[`prob_${k}`], 0, 100); if (n !== null && k !== 'won' && k !== 'lost') probs[k] = n;
      const l = u.str(b[`plabel_${k}`], 40); if (l && l !== pipeline.STAGE_LABELS[k]) plabels[k] = l;
    }
    for (const k of tenders.STATUSES) { const l = u.str(b[`tlabel_${k}`], 40); if (l && l !== tenders.STATUS_LABELS[k]) tlabels[k] = l; }
    await set('pipeline_probabilities', probs); await set('pipeline_stage_labels', plabels); await set('tender_status_labels', tlabels);
    await audit(db, req.user, 'settings_changed', 'settings', '', 'Settings were saved.', null, req.ip);
  });
  branding.invalidate();
  req.flash('success', 'Settings saved.');
  res.redirect('/admin/settings');
}));

// ---------------------------------------------------------------- company logo
router.post('/admin/branding/logo', requireStaff, requirePerm('settings.manage'), upload.single('logo'), csrf.protect, wrap(async (req, res) => {
  try {
    if (!req.file) { req.flash('error', 'Choose an image file to upload.'); return res.redirect('/admin/settings#branding'); }
    const buf = await fs.promises.readFile(req.file.path);
    try {
      const r = await branding.setLogo({ query: q }, buf, req.user);
      await audit({ query: q }, req.user, 'branding_logo_changed', 'settings', 'logo', `${u.str(req.file.originalname, 200)} (${r.width} x ${r.height})`, null, req.ip);
      req.flash('success', 'Logo saved. It now shows on the sign-in page, in the menu and on every document.');
    } catch (err) {
      if (!(err instanceof tickets.UserError)) throw err;
      req.flash('error', err.userMessage);
    }
    return res.redirect('/admin/settings#branding');
  } finally { await storage.removeTmp(req.file ? [req.file] : []); }
}));

router.post('/admin/branding/logo/remove', requireStaff, requirePerm('settings.manage'), wrap(async (req, res) => {
  await branding.removeLogo({ query: q });
  await audit({ query: q }, req.user, 'branding_logo_removed', 'settings', 'logo', 'Logo removed.', null, req.ip);
  req.flash('success', 'Logo removed.');
  res.redirect('/admin/settings#branding');
}));

// ---------------------------------------------------------------- audit log
router.get('/audit', requireStaff, requirePerm('audit.view'), wrap(async (req, res) => {
  const params = []; const where = ['true'];
  const action = u.str(req.query.action, 60); if (action) { params.push(action); where.push(`action = $${params.length}`); }
  const who = u.str(req.query.actor, 120).toLowerCase(); if (who) { params.push(`%${who.replace(/[%_\\]/g, '\\$&')}%`); where.push(`lower(actor_email) like $${params.length}`); }
  const page = Math.max(1, u.intIn(req.query.page, 1, 100000) || 1);
  const rows = (await q(`select * from audit_log where ${where.join(' and ')} order by id desc limit 100 offset ${(page - 1) * 100}`, params)).rows;
  const actions = (await q('select distinct action from audit_log order by action')).rows.map((r) => r.action);
  res.render('admin/audit', { title: 'Audit log', rows, actions, f: { action, actor: who }, page, integrity: await settings.get({ query: q }, 'audit_verify', null) });
}));

// ---------------------------------------------------------------- Active Directory (part of User management)
const MAX_IMPORT = 200;
async function usersPage(req, res, extra = {}) {
  const cfg = await directory.loadConfig({ query: q });
  const counts = (await q(`select count(*) filter (where active)::int as active, count(*)::int as total from users where auth_source = 'ldap'`)).rows[0];
  res.render('admin/users', {
    title: 'Users', rows: await userRows(), staffRoles: perms.STAFF_ROLES, newPassword: null, info: null,
    ad: { cfg, counts, canConfigure: perms.can(req.user, 'settings.manage'), configured: ldap.isConfigured(cfg), roleLabels: perms.ROLE_LABELS }, ...extra,
  });
}

router.post('/admin/users/directory', requireStaff, requirePerm('settings.manage'), wrap(async (req, res) => {
  const b = req.body;
  const saved = await directory.saveConfig({ query: q }, { enabled: b.enabled, server: b.server, port: b.port, domain: b.domain, service_user: b.service_user, password: b.password, base_dn: b.base_dn, ca_file: b.ca_file, default_role: b.default_role, security: b.security });
  if (saved.error) throw new tickets.UserError(saved.error);
  await audit({ query: q }, req.user, 'directory_settings_saved', 'settings', 'ldap', `enabled=${saved.config.enabled}, security=${saved.config.security}${b.password ? ', password changed' : ''}`, null, req.ip);
  req.flash('success', saved.config.enabled ? 'Saved. Use "Test connection" to check it, then import people.' : 'Saved. Active Directory sign-in is switched off.');
  if (saved.config.enabled && saved.config.security === 'none') req.flash('error', 'Warning: plain LDAP sends every password typed at sign-in across the network readable. Choose LDAPS or StartTLS for real use.');
  res.redirect('/admin/users#directory');
}));

/** The saved settings, ready to connect with; sends the person back with a message when something is missing. */
async function connectable(req, res) {
  const cfg = await directory.loadConfig({ query: q });
  if (!ldap.isConfigured(cfg)) { req.flash('error', 'Enter and save the server, domain and service account first.'); res.redirect('/admin/users#directory'); return null; }
  if (!directory.bindPassword(cfg)) { req.flash('error', 'Enter and save the service account password first.'); res.redirect('/admin/users#directory'); return null; }
  return cfg;
}

router.post('/admin/users/directory/discover', requireStaff, requirePerm('settings.manage'), wrap(async (req, res) => {
  const b = req.body;
  const have = !!(b.password || directory.bindPassword(await directory.loadConfig({ query: q })));
  const input = { enabled: have ? b.enabled : undefined, server: b.server, port: b.port, security: b.security, domain: b.domain, service_user: b.service_user, password: b.password, base_dn: b.base_dn, ca_file: b.ca_file, default_role: b.default_role };
  const saved = await directory.saveConfig({ query: q }, input);                     // what was typed is kept, so nothing has to be typed again
  if (saved.error) throw new tickets.UserError(saved.error);
  const cfg = await connectable(req, res); if (!cfg) return;
  try {
    const found = await ldap.discover(cfg, directory.bindPassword(cfg));
    await directory.saveConfig({ query: q }, { ...saved.config, enabled: saved.config.enabled ? 'on' : undefined, base_dn: found.base_dn, password: '' });
    await audit({ query: q }, req.user, 'directory_discovered', 'settings', 'ldap', found.base_dn, null, req.ip);
    req.flash('success', `Connected. ${found.user_dn ? `Your service account is ${found.user_dn}. ` : ''}The search base is now ${found.base_dn}. ${saved.config.enabled ? '' : 'Tick the sign-in box and press Save when you are ready.'}`.trim());
  } catch (err) {
    req.flash('error', `Could not connect: ${ldap.explain(err, cfg, directory.bindPassword(cfg))}`);
  }
  res.redirect('/admin/users#directory');
}));

router.post('/admin/users/directory/test', requireStaff, requirePerm('settings.manage'), wrap(async (req, res) => {
  const cfg = await connectable(req, res); if (!cfg) return;
  try {
    const r = await ldap.testConnection(cfg, directory.bindPassword(cfg));
    await audit({ query: q }, req.user, 'directory_tested', 'settings', 'ldap', 'ok', null, req.ip);
    req.flash('success', `Connected to ${cfg.server}. ${r.more ? 'Over 1000' : r.people} people found. You can now import users.`);
  } catch (err) {
    await audit({ query: q }, req.user, 'directory_tested', 'settings', 'ldap', 'failed', null, req.ip);
    req.flash('error', `Could not connect: ${ldap.explain(err, cfg, directory.bindPassword(cfg))}`);
  }
  res.redirect('/admin/users#directory');
}));

router.get('/admin/users/import', requireStaff, requirePerm('user.manage'), wrap(async (req, res) => {
  const cfg = await connectable(req, res); if (!cfg) return;
  const term = u.str(req.query.q, 100);
  let found = { users: [], tooMany: false }; let error = '';
  if (req.query.go !== undefined || term) {
    try { found = await ldap.searchUsers(cfg, directory.bindPassword(cfg), term); } catch (err) { error = `Could not search the directory: ${ldap.explain(err, cfg, directory.bindPassword(cfg))}`; }
  }
  const known = new Map((await q('select lower(email) as email, lower(ldap_dn) as dn, auth_source from users')).rows.flatMap((r) => [[r.email, r.auth_source], [r.dn, r.auth_source]]));
  const users = found.users.map((x) => ({ ...x, status: x.disabled ? 'disabled' : (known.get(x.dn.toLowerCase()) || known.get(x.email)) ? ((known.get(x.dn.toLowerCase()) || known.get(x.email)) === 'ldap' ? 'imported' : 'local') : 'new' }));
  res.render('admin/directory_import', { title: 'Import from Active Directory', cfg, term, users, tooMany: found.tooMany, error, searched: req.query.go !== undefined || !!term, staffRoles: perms.STAFF_ROLES, roleLabels: perms.ROLE_LABELS, max: MAX_IMPORT });
}));

router.post('/admin/users/import', requireStaff, requirePerm('user.manage'), wrap(async (req, res) => {
  const cfg = await connectable(req, res); if (!cfg) return;
  const raw = [].concat(req.body.dn || []).map((x) => u.str(x, 500)).filter(Boolean);
  const dns = [...new Set(raw)].slice(0, MAX_IMPORT);
  if (!dns.length) throw new tickets.UserError('Tick at least one person to import.');
  const role = u.oneOf(req.body.role, perms.STAFF_ROLES);
  if (!role) throw new tickets.UserError('Choose a role for the people you import.');
  const results = await ldap.recheck(cfg, directory.bindPassword(cfg), dns);          // the details come from the directory, not from the form
  const out = await tx((db) => directory.importUsers(db, results, role, req.user, req.ip));
  const parts = [];
  if (out.imported.length) parts.push(`Imported ${out.imported.length} ${out.imported.length === 1 ? 'person' : 'people'} as ${perms.ROLE_LABELS[role]}: ${out.imported.join(', ')}.`);
  if (out.skipped.length) parts.push(`Skipped: ${out.skipped.map((x) => `${x.name} ${x.why}`).join('; ')}.`);
  req.flash(out.imported.length ? 'success' : 'error', parts.join(' '));
  res.redirect('/admin/users');
}));

// the earlier separate page
router.get('/admin/directory', requireStaff, (req, res) => res.redirect(301, '/admin/users#directory'));

module.exports = router;
