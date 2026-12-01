'use strict';
// 1.28.5: with DATA_KEY set, 1.28.1-1.28.4 encrypted every "v2:" two-step secret again each time the worker started, and signing in
// with a code failed with a 500 ("Invalid base32"). These tests repeat that on a stand-in database.
const test = require('node:test');
const assert = require('node:assert');

function withKey(fn) {
  const old = process.env.DATA_KEY;
  process.env.DATA_KEY = 'a'.repeat(64);
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret-test-secret-test-secret-1234';
  return Promise.resolve().then(fn).finally(() => { if (old === undefined) delete process.env.DATA_KEY; else process.env.DATA_KEY = old; });
}

function fakeDb(users) {
  return {
    async query(sql, params) {
      if (/^select id, totp_secret from users/.test(sql)) return { rows: users.filter((u) => u.totp_secret).map((u) => ({ ...u })) };
      if (/^update users set totp_secret/.test(sql)) { users.find((u) => u.id === params[0]).totp_secret = params[1]; return { rowCount: 1 }; }
      throw new Error('unexpected ' + sql);
    },
  };
}

test('1.28.5 a two-step secret is encrypted once, however often the worker starts', () => withKey(async () => {
  const secrets = require('../../src/lib/secrets');
  const twofactor = require('../../src/lib/twofactor');
  const { protectTotpSecrets } = require('../../src/services/maintenance');
  const users = [{ id: 1, totp_secret: 'JBSWY3DPEHPK3PXP' }, { id: 2, totp_secret: twofactor.protect('KRSXG5CTMVRXEZLU') }];
  const db = fakeDb(users);
  await protectTotpSecrets(db); await protectTotpSecrets(db); await protectTotpSecrets(db);
  for (const [u, plain] of [[users[0], 'JBSWY3DPEHPK3PXP'], [users[1], 'KRSXG5CTMVRXEZLU']]) {
    assert.ok(u.totp_secret.startsWith('v2:'));
    assert.strictEqual(secrets.decrypt(u.totp_secret), plain, 'one layer only');
  }
  assert.strictEqual(twofactor.protect(users[1].totp_secret), users[1].totp_secret, 'protect never wraps an encrypted value');
}));

test('1.28.5 secrets already encrypted several times can be used, and are stored back with one layer', () => withKey(async () => {
  const secrets = require('../../src/lib/secrets');
  const twofactor = require('../../src/lib/twofactor');
  const totp = require('../../src/lib/totp');
  const { protectTotpSecrets } = require('../../src/services/maintenance');
  const plain = 'JBSWY3DPEHPK3PXP';
  const layered = secrets.encrypt(secrets.encrypt(secrets.encrypt(plain)));
  assert.strictEqual(twofactor.reveal(layered), plain);
  const now = Date.now();
  assert.notStrictEqual(totp.matchStep(twofactor.reveal(layered), totp.code(plain, now), now), null, 'the person can sign in again');
  const users = [{ id: 1, totp_secret: layered }];
  assert.strictEqual(await protectTotpSecrets(fakeDb(users)), 1);
  assert.strictEqual(secrets.decrypt(users[0].totp_secret), plain);
}));

test('1.28.5 an unreadable secret is a wrong code, not a server error', () => {
  const totp = require('../../src/lib/totp');
  assert.strictEqual(totp.matchStep('v2:abc/def+==', '123456'), null);
  assert.strictEqual(totp.matchStep(null, '123456'), null);
});
