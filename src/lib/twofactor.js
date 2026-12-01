'use strict';
// The secret behind a person's authenticator app is stored encrypted (lib/secrets.js), like every other secret the application keeps.
// Secrets saved by an earlier version are plain base32 text; they are read as they are and encrypted the next time they are touched
// (services/maintenance.js does it for all of them when the worker starts).
const secrets = require('./secrets');

const isEncrypted = (stored) => secrets.isEncrypted(stored);

/** The text to store for a secret. A value that is already encrypted is kept as it is (never encrypted twice). */
const protect = (secret) => (isEncrypted(secret) ? secret : secrets.encrypt(secret));

/**
 * The usable secret, or null when there is none or it cannot be decrypted (SESSION_SECRET was changed: an administrator resets it).
 * 1.28.5: 1.28.1-1.28.4 could encrypt an already encrypted secret again each time the worker started; the layers are taken off here,
 * so those people can sign in again, and the nightly maintenance stores the secret back with one layer.
 */
function reveal(stored) {
  let v = stored;
  for (let i = 0; v && isEncrypted(v) && i < 50; i++) v = secrets.decrypt(v);
  return v || null;
}

module.exports = { isEncrypted, protect, reveal };
