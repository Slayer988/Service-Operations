'use strict';
// 1.28.7 (review S11, OWASP: notify the person when their password or two-step set-up changes). An e-mail to the person whose account
// changed, so a change they did not make is noticed. It never contains a password or a code.
const config = require('../config');

const WHAT = {
  password_changed: 'Your password was changed.',
  password_reset: 'An administrator reset your password. You will get the new one-time password from them; choose your own at the next sign-in.',
  mfa_enabled: 'Two-step verification was turned on for your account.',
  mfa_disabled: 'Two-step verification was turned off for your account.',
  mfa_reset: 'An administrator turned off two-step verification for your account. Set it up again at your next sign-in if you are asked to.',
};

/** Queues the notice (sent by the worker with the other e-mail). user: { id, email, name }. */
async function send(db, user, kind) {
  if (!user || !user.email || !WHAT[kind]) return null;
  const when = new Intl.DateTimeFormat('en-GB', { timeZone: config.timezone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date());
  return require('../services/notifications').enqueue(db, {
    kind: 'account_notice', to: user,
    subject: `${config.appName}: a change to your account`,
    body: `Hello ${user.name || ''},\n\n${WHAT[kind]}\nWhen: ${when} (${config.timezone})\n\n`
      + `If you did not expect this, tell your administrator or the service desk straight away.\n\n${config.baseUrl}/account\n`,
  });
}

module.exports = { send, KINDS: Object.keys(WHAT) };
