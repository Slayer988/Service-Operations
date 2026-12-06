'use strict';
// 1.28.7 (OWASP Secure Coding Practices, access control: "deny by default"). Every address the application answers is listed here by
// how it is protected. A new route that is neither signed-in-only with a permission check, nor on one of the short lists below, fails
// this test: whoever adds it has to decide its access on purpose.
const test = require('node:test');
const assert = require('node:assert');

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-test-secret-test-secret-1234';
const createApp = require('../../src/app');

function routes() {
  const out = [];
  const walk = (stack, prefix) => {
    for (const l of stack) {
      if (l.route) {
        const h = l.route.stack.map((s) => s.handle);
        const path = prefix + (l.route.path instanceof RegExp ? String(l.route.path) : l.route.path);
        for (const m of Object.keys(l.route.methods)) {
          out.push({ key: `${m.toUpperCase()} ${path}`, names: h.map((f) => f.name), guarded: h.some((f) => f.permissionGuard) });
        }
      } else if (l.name === 'router' && l.handle.stack) {
        const mm = /^\^\\(\/[a-z-]+)/.exec((l.regexp && l.regexp.source) || '');
        walk(l.handle.stack, prefix + (mm && !l.regexp.fast_slash ? mm[1] : ''));
      }
    }
  };
  walk(createApp()._router.stack, '');
  return out;
}

// open to everyone: signing in, the guest request pages (their own code check), rating links (signed), health and the logo
const PUBLIC = new Set([
  'GET /branding/logo', 'GET /healthz', 'GET /login', 'POST /login', 'GET /login/mfa', 'POST /login/mfa', 'POST /logout',
  'GET /session/ping', 'GET /session/expired', 'GET /request', 'POST /request', 'GET /request/code', 'POST /request/code',
  'GET /request/new', 'POST /request/new', 'GET /request/done', 'POST /request/finish', 'GET /rate/:ref/:token', 'POST /rate/:ref/:token',
]);
// staff pages any member of staff may open; what they show is limited inside (each line says how)
const ANY_STAFF = new Set([
  'GET /', 'GET /business', 'GET /operations',               // the home page: each part checks its own permission, else redirects
  'GET /service-desk',                                        // redirects without ticket.view
  'GET /catalogue', 'GET /catalogue/:id',                     // the service catalogue is reference information for all staff
  'GET /documents/:id',                                       // checks the permission of the record the document belongs to
  'GET /^\\/renewals(?:\\/(\\d+))?$/',                        // a redirect to /contracts
  'GET /approvals', 'POST /approvals/:id(\\d+)',              // only requests the person's role may decide (approvals.canDecide)
  'GET /admin', 'GET /admin/directory',                       // the hub shows only the tiles the person may use; a redirect
]);

test('1.28.7 every route is public on purpose, or signed-in with a permission check (deny by default)', () => {
  const all = routes();
  assert.ok(all.length > 300, `found ${all.length} routes`);
  const signedIn = (r) => r.names.some((n) => ['requireLogin', 'requireStaff', 'requireCustomer'].includes(n));
  const open = all.filter((r) => !signedIn(r)).map((r) => r.key);
  assert.deepStrictEqual(open.filter((k) => !PUBLIC.has(k)), [], 'routes open without signing in that are not on the public list');
  const staffUnchecked = all.filter((r) => r.names.includes('requireStaff') && !r.guarded).map((r) => r.key);
  assert.deepStrictEqual(staffUnchecked.filter((k) => !ANY_STAFF.has(k)), [], 'staff routes without a permission check that are not on the any-staff list');
  for (const k of [...PUBLIC, ...ANY_STAFF]) assert.ok(all.some((r) => r.key === k), `${k} is listed but no longer exists`);
});
