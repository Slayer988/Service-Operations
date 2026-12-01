'use strict';
// 1.28.0: several roles per person, administrator changes on top of the default grants, administration kept with administrators.
const test = require('node:test');
const assert = require('node:assert/strict');
const perms = require('../../src/lib/perms');

test.afterEach(() => perms.setOverrides([]));

test('a person can do what any of their roles allows; customers never get staff roles', () => {
  const sm = { kind: 'staff', role: 'service_manager', extra_roles: [] };
  assert.equal(perms.can(sm, 'lpo.manage'), false);
  assert.equal(perms.can({ ...sm, extra_roles: ['procurement'] }, 'lpo.manage'), true, 'service manager who also raises orders');
  assert.equal(perms.can({ ...sm, extra_roles: ['nonsense'] }, 'lpo.manage'), false);
  assert.equal(perms.can({ kind: 'customer', role: 'customer_user', extra_roles: ['platform_admin'] }, 'user.manage'), false);
  assert.deepEqual(perms.rolesOf({ kind: 'staff', role: 'agent', extra_roles: ['finance'] }), ['agent', 'finance']);
  assert.equal(perms.hasRole({ kind: 'staff', role: 'agent', extra_roles: ['finance'] }, ['finance']), true);
  assert.equal(perms.can(null, 'ticket.view'), false);
  assert.equal(perms.can(sm, 'no.such.permission'), false);
});

test('the administrator adds and removes permissions per role; the defaults stay underneath', () => {
  const eng = { kind: 'staff', role: 'engineer' };
  assert.equal(perms.can(eng, 'notice.manage'), false);
  assert.equal(perms.can(eng, 'kb.write'), true);
  perms.setOverrides([{ role: 'engineer', perm: 'notice.manage', granted: true }, { role: 'engineer', perm: 'kb.write', granted: false }]);
  assert.equal(perms.can(eng, 'notice.manage'), true);
  assert.equal(perms.can(eng, 'kb.write'), false);
  assert.ok(perms.GRANTS['kb.write'].includes('engineer'), 'the default list is not changed');
  perms.setOverrides([]);
  assert.equal(perms.can(eng, 'kb.write'), true);
});

test('administration stays with administrators, whatever is stored', () => {
  perms.setOverrides([
    { role: 'finance', perm: 'user.manage', granted: true }, { role: 'agent', perm: 'settings.manage', granted: true },
    { role: 'platform_admin', perm: 'user.manage', granted: false }, { role: 'platform_admin', perm: 'audit.view', granted: false },
    { role: 'customer_admin', perm: 'ticket.view', granted: true },
  ]);
  assert.equal(perms.can({ kind: 'staff', role: 'finance' }, 'user.manage'), false);
  assert.equal(perms.can({ kind: 'staff', role: 'agent' }, 'settings.manage'), false);
  assert.equal(perms.can({ kind: 'staff', role: 'platform_admin' }, 'user.manage'), true);
  assert.equal(perms.can({ kind: 'staff', role: 'platform_admin' }, 'audit.view'), true);
  assert.equal(perms.can({ kind: 'customer', role: 'customer_admin' }, 'ticket.view'), false, 'customer roles are not changed here');
});

test('every permission is described, in a module; every role is described', () => {
  for (const p of Object.keys(perms.GRANTS)) assert.ok(perms.PERM_LABELS[p], p);
  for (const r of perms.STAFF_ROLES) assert.ok(perms.ROLE_DESCRIPTIONS[r] && perms.ROLE_LABELS[r], r);
});

test('Service Desk reports follow ticket access; results per engineer are for managers; finance keeps the time report', () => {
  const R = require('../../src/services/ticket_reports');
  const ids = (role) => R.catalogue({ kind: 'staff', role }).flatMap((c) => c.reports.map((r) => r.id));
  assert.deepEqual(ids('finance'), ['time_customers']);
  assert.equal(R.anyReport({ kind: 'staff', role: 'legal' }), false);
  assert.equal(R.anyReport({ kind: 'staff', role: 'bd_manager' }), false);
  const agent = ids('agent');
  assert.ok(agent.includes('time_customers') && !agent.includes('satisfaction_people'));
  assert.ok(!R.catalogue({ kind: 'staff', role: 'agent' }).some((c) => c.id === 'people'));
  assert.ok(ids('service_manager').includes('satisfaction_people'));
  assert.ok(R.catalogue({ kind: 'staff', role: 'service_manager' }).some((c) => c.id === 'people'));
});
