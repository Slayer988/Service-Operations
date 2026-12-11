'use strict';
// All configuration comes from environment variables (systemd EnvironmentFile). No secrets in source code.
const path = require('path');

function bool(v, d) { if (v === undefined || v === '') return d; return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()); }
function int(v, d) { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; }

const appName = (process.env.APP_NAME || 'Helmsman').slice(0, 60);
const baseUrl = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');

const config = {
  appName,
  copyright: '© 2026 Telemetry Systems AB', // 1.29.0: the product is Helmsman by Telemetry Systems AB
  version: require('../package.json').version,
  env: process.env.NODE_ENV || 'production',
  port: int(process.env.PORT, 3000),
  host: process.env.HOST || '127.0.0.1',
  baseUrl,
  secureCookies: baseUrl.startsWith('https://'),
  trustProxy: int(process.env.TRUST_PROXY, 1),
  sessionSecret: process.env.SESSION_SECRET || '',
  sessionIdleMinutes: require('./lib/session').idleMinutes(process.env.SESSION_IDLE_MINUTES), // idle sign-out (an older hours-based setting is no longer read)
  storageDir: process.env.STORAGE_DIR || path.join(process.cwd(), 'storage'),
  fontDir: process.env.FONT_DIR || '/var/lib/itsm/fonts', // 1.29.1: put licensed Segoe UI files here (segoeui.ttf, segoeuib.ttf) to use them in PDFs
  videoDir: process.env.VIDEO_DIR || path.join(process.cwd(), 'videos'), // the user guide videos (1.28.9), installed separately
  timezone: process.env.APP_TIMEZONE || 'Africa/Nairobi',
  smtp: {
    host: process.env.SMTP_HOST || '',
    port: int(process.env.SMTP_PORT, 587),
    secure: bool(process.env.SMTP_SECURE, false),
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASSWORD || '',
    from: process.env.MAIL_FROM || `${appName} <noreply@localhost>`,
  },
  avCommand: process.env.AV_COMMAND || '', // e.g. "clamscan --no-summary"
  lockoutAttempts: int(process.env.LOCKOUT_ATTEMPTS, 5),
  lockoutMinutes: int(process.env.LOCKOUT_MINUTES, 15),
  // the longest a session lives even while in use (audit L8), 1 to 72 hours
  sessionMaxHours: Math.min(72, Math.max(1, int(process.env.SESSION_MAX_HOURS, 12))),
  hstsSubdomains: bool(process.env.HSTS_INCLUDE_SUBDOMAINS, false),
};

config.validate = function validate() {
  if (config.sessionSecret.length < 32) {
    throw new Error('SESSION_SECRET must be set to a random value of at least 32 characters (see /etc/itsm/itsm.env).');
  }
};

module.exports = config;
