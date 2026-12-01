'use strict';
// Encrypts small secrets (directory and mailbox passwords, two-step secrets) before they are stored, so a copy of the database alone
// does not reveal them. AES-256-GCM.
//
// Keys (1.28.1, audit L6):
//   DATA_KEY           the encryption key (any long random text in /etc/itsm/itsm.env). Values written with it start "v2:".
//   DATA_KEY_PREVIOUS  the key before a rotation: still read, never written. The daily maintenance re-encrypts everything with DATA_KEY.
//   Without DATA_KEY, values are written with a key derived from SESSION_SECRET ("v1:"), as before 1.28.1; "v1:" values stay readable
//   as long as SESSION_SECRET is unchanged, and are re-encrypted with DATA_KEY once it is set.
const crypto = require('crypto');
const config = require('../config');

const cache = new Map();
const derive = (text, salt) => {
  const k = `${salt}\u0000${text}`;
  if (!cache.has(k)) cache.set(k, crypto.scryptSync(text, salt, 32));
  return cache.get(k);
};
const v1Key = () => { if (!config.sessionSecret) throw new Error('SESSION_SECRET is not set.'); return derive(config.sessionSecret, 'itsm-stored-secret'); };
const dataKey = () => (process.env.DATA_KEY && process.env.DATA_KEY.length >= 32 ? derive(process.env.DATA_KEY, 'itsm-data-key') : null);
const previousKey = () => (process.env.DATA_KEY_PREVIOUS && process.env.DATA_KEY_PREVIOUS.length >= 32 ? derive(process.env.DATA_KEY_PREVIOUS, 'itsm-data-key') : null);

function seal(key, prefix, plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return prefix + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
function open(key, b64) {
  try {
    const raw = Buffer.from(b64, 'base64');
    if (raw.length < 29) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  } catch (_) { return null; }
}

function encrypt(plain) {
  const k = dataKey();
  return k ? seal(k, 'v2:', plain) : seal(v1Key(), 'v1:', plain);
}

/** The original text, or null if the value is missing, damaged, or was encrypted with a key that is no longer set. */
function decrypt(stored) {
  if (typeof stored !== 'string') return null;
  if (stored.startsWith('v2:')) {
    for (const k of [dataKey(), previousKey()]) { if (!k) continue; const v = open(k, stored.slice(3)); if (v !== null) return v; }
    return null;
  }
  if (stored.startsWith('v1:')) return open(v1Key(), stored.slice(3));
  return null;
}

const isEncrypted = (stored) => typeof stored === 'string' && /^v[12]:/.test(stored);

/** True when this value should be re-encrypted with the current key (an older format, or the previous DATA_KEY). */
function stale(stored) {
  if (!isEncrypted(stored)) return false;
  const k = dataKey();
  if (!k) return false;
  if (stored.startsWith('v1:')) return true;
  return open(k, stored.slice(3)) === null;
}

module.exports = { encrypt, decrypt, isEncrypted, stale };
