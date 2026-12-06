'use strict';
const { q } = require('../db');
const perms = require('../lib/perms');
const settings = require('../lib/settings');
const config = require('../config');
const sessionLib = require('../lib/session');

let mfaCache = { at: 0, roles: ['platform_admin'] };
async function mfaRoles() {
  if (Date.now() - mfaCache.at > 30000) {
    mfaCache = { at: Date.now(), roles: (await settings.get({ query: q }, 'mfa_required_roles', ['platform_admin'])) || [] };
  }
  return mfaCache.roles;
}

/** Load the signed-in user on every request, so disabling an account or customer takes effect at once (IAM-004, CUS-005). */
async function loadUser(req, res, next) {
  try {
    req.user = null;
    await perms.refresh({ query: q });                    // the administrator's changes to what roles may do
    let uid = req.session && req.session.uid;
    // however active, a session ends after SESSION_MAX_HOURS (audit L8); one from before 1.28.1 starts counting now
    if (uid && req.session) {
      if (!req.session.startedAt) req.session.startedAt = Date.now();
      else if (Date.now() - req.session.startedAt > config.sessionMaxHours * 3600 * 1000) { req.session.uid = null; uid = null; }
    }
    if (uid) {
      const r = await q(
        `select u.*, c.status as customer_status, c.name as customer_name
           from users u left join customers c on c.id = u.customer_id where u.id = $1`, [uid]);
      const u = r.rows[0];
      if (u && u.active && u.customer_status !== 'suspended') req.user = u;
      else req.session.uid = null;
    }
    // pages get the person without the password hash and the two-step secret (audit L5); routes keep the full row in req.user
    if (req.user) { const { password_hash: _p, totp_secret: _t, ...pub } = req.user; res.locals.user = pub; } else res.locals.user = null;
    res.locals.can = (p) => perms.can(req.user, p);
    const marked = sessionLib.hasMarker(req.headers && req.headers.cookie);
    if (req.user) {
      res.locals.idleSeconds = config.sessionIdleMinutes * 60;                                    // the page signs the person out after this much inactivity
      if (!marked) res.cookie(sessionLib.MARKER, '1', { httpOnly: true, sameSite: 'lax', secure: config.secureCookies, maxAge: 24 * 3600 * 1000 });
    } else if (marked) req.sessionEnded = true;                                                   // was signed in, session is gone
    next();
  } catch (err) { next(err); }
}

const toLogin = (req, res) => res.redirect(sessionLib.loginUrl(req.originalUrl, !!req.sessionEnded));

function requireLogin(req, res, next) {
  if (!req.user) return toLogin(req, res);
  return next();
}

/** A password that someone else chose (a new account, an administrator's reset) has to be replaced before anything else is used. */
function enforcePasswordChange(req, res, next) {
  if (!req.user || !req.user.must_change_password || req.user.auth_source === 'ldap') return next();
  if (req.path.startsWith('/account') || req.path === '/logout' || req.path === '/manual' || req.path.startsWith('/session/') || req.path.startsWith('/static/')) return next();
  if (req.method === 'GET' && req.flash) req.flash('error', 'Choose your own password before you continue. The one you were given is only for the first sign-in.');
  return res.redirect('/account');
}

/** Staff must have MFA when their role requires it (IAM-003). */
async function enforceMfaEnrolment(req, res, next) {
  try {
    if (!req.user || req.user.totp_enabled) return next();
    if (req.path.startsWith('/account') || req.path === '/logout' || req.path === '/manual' || req.path.startsWith('/session/')) return next();
    if (perms.hasRole(req.user, await mfaRoles())) return res.redirect('/account/mfa');
    return next();
  } catch (err) { return next(err); }
}

function requireStaff(req, res, next) {
  if (!req.user) return toLogin(req, res);
  if (req.user.kind !== 'staff') return res.redirect('/portal');
  return next();
}
function requireCustomer(req, res, next) {
  if (!req.user) return toLogin(req, res);
  if (req.user.kind !== 'customer') return res.redirect('/');
  return next();
}
/**
 * Marks a middleware as a permission check, so the route test (test/unit/route_guards.test.js) can tell guarded routes from
 * those that check inside the handler (1.28.7, OWASP access control: deny by default). Returns the same function.
 */
function guard(fn, label) { fn.permissionGuard = label || true; return fn; }

function requirePerm(perm) {
  return guard((req, res, next) => {
    if (!req.user) return toLogin(req, res);
    if (!perms.can(req.user, perm)) return res.status(403).render('error', { title: 'Not allowed', message: 'Your role does not allow this action.' });
    return next();
  }, perm);
}

/** Any one of several permissions. */
function requireAnyPerm(...list) {
  return guard((req, res, next) => {
    if (!req.user) return toLogin(req, res);
    if (!list.some((p) => perms.can(req.user, p))) return res.status(403).render('error', { title: 'Not allowed', message: 'Your role does not allow this action.' });
    return next();
  }, list.join('|'));
}

module.exports = { loadUser, requireLogin, requireStaff, requireCustomer, requirePerm, requireAnyPerm, guard, enforceMfaEnrolment, enforcePasswordChange };
