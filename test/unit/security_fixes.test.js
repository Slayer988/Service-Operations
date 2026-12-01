'use strict';
// 1.28.1: pure parts of the security-audit fixes.
const test = require('node:test');
const assert = require('node:assert/strict');

test('M1: the mail server must confirm the sender (DMARC, or DKIM/SPF for the From domain)', () => {
  const { senderCheck } = require('../../src/services/inbound');
  const h = (a) => ({ 'x-auth-top': a });
  assert.equal(senderCheck(h('mx; dmarc=pass action=none header.from=alpha.test'), 'u@alpha.test'), 'pass');
  assert.equal(senderCheck(h('mx; dkim=pass header.d=alpha.test; dmarc=none'), 'u@alpha.test'), 'pass');
  assert.equal(senderCheck(h('mx; dkim=pass header.d=mail.alpha.test'), 'u@alpha.test'), 'pass', 'a related domain');
  assert.equal(senderCheck(h('mx; dkim=pass header.d=evil.test; spf=pass smtp.mailfrom=bounce@evil.test'), 'u@alpha.test'), 'none', 'someone else\'s signature proves nothing');
  assert.equal(senderCheck(h('mx; spf=pass smtp.mailfrom=alpha.test'), 'u@alpha.test'), 'pass');
  assert.equal(senderCheck(h('mx; spf=fail; dmarc=pass'), 'u@alpha.test'), 'fail', 'any failure wins');
  assert.equal(senderCheck({}, 'u@alpha.test'), 'none');
  assert.equal(senderCheck(h('mx; dkim=pass header.d=notalpha.test'), 'u@alpha.test'), 'none', 'a look-alike domain does not match');
});

test('M2: names are cleaned and programs are recognised by their content', () => {
  const s = require('../../src/lib/storage');
  assert.equal(s.safeName('setup.exe.'), 'setup.exe');
  assert.equal(s.safeName('setup.exe . .'), 'setup.exe');
  assert.equal(s.safeName('invoice‮txt.exe'), 'invoice_txt.exe', 'right-to-left trick removed');
  assert.equal(s.executableKind(Buffer.from('MZ\x90\x00')), 'Windows');
  assert.equal(s.executableKind(Buffer.from('\x7fELF')), 'Linux');
  assert.equal(s.executableKind(Buffer.from('#!/bin/sh')), 'script');
  assert.equal(s.executableKind(Buffer.from('%PDF-1.7')), null);
});

test('L6: stored secrets use DATA_KEY when set, read older values, and rotate', () => {
  const secrets = require('../../src/lib/secrets');
  const config = require('../../src/config');
  if (!config.sessionSecret) config.sessionSecret = 'unit-test-session-secret-unit-test-1234';
  const keep = { k: process.env.DATA_KEY, p: process.env.DATA_KEY_PREVIOUS };
  try {
    delete process.env.DATA_KEY; delete process.env.DATA_KEY_PREVIOUS;
    const v1 = secrets.encrypt('bind-password');
    assert.match(v1, /^v1:/); assert.equal(secrets.decrypt(v1), 'bind-password'); assert.equal(secrets.stale(v1), false);
    process.env.DATA_KEY = 'a'.repeat(40);
    assert.equal(secrets.stale(v1), true, 'a v1 value is re-encrypted once DATA_KEY is set');
    assert.equal(secrets.decrypt(v1), 'bind-password', 'and still read until then');
    const v2 = secrets.encrypt('bind-password');
    assert.match(v2, /^v2:/); assert.equal(secrets.decrypt(v2), 'bind-password'); assert.equal(secrets.stale(v2), false);
    // rotation: the old key moves to DATA_KEY_PREVIOUS
    process.env.DATA_KEY_PREVIOUS = 'a'.repeat(40); process.env.DATA_KEY = 'b'.repeat(40);
    assert.equal(secrets.decrypt(v2), 'bind-password'); assert.equal(secrets.stale(v2), true);
    delete process.env.DATA_KEY_PREVIOUS;
    assert.equal(secrets.decrypt(v2), null, 'without the old key the value cannot be read');
    assert.equal(secrets.isEncrypted(v2) && secrets.isEncrypted(v1), true);
  } finally {
    if (keep.k === undefined) delete process.env.DATA_KEY; else process.env.DATA_KEY = keep.k;
    if (keep.p === undefined) delete process.env.DATA_KEY_PREVIOUS; else process.env.DATA_KEY_PREVIOUS = keep.p;
  }
});
