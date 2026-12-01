'use strict';
// Applies migrations/*.sql in order, once each. Safe to run repeatedly.
const fs = require('fs');
const path = require('path');
const { pool } = require('../src/db');

// On the server (1.28.1, audit M4) migrations run as the schema owner (MIGRATE_ROLE, a role with no login) and the application's own
// account (MIGRATE_APP_ROLE) is then given data rights only: it can read and write rows but not change tables or triggers, and it can
// only add to the audit log, never change or delete it. Without these variables (development, tests) nothing changes.
const ident = (r) => { if (!/^[a-z_][a-z0-9_]{0,62}$/.test(String(r))) throw new Error(`Not a valid role name: ${r}`); return `"${r}"`; };
function grants(app) {
  const a = ident(app);
  return `grant usage on schema public to ${a};
    grant select, insert, update, delete on all tables in schema public to ${a};
    grant usage, select, update on all sequences in schema public to ${a};
    grant execute on all functions in schema public to ${a};
    revoke update, delete, truncate on audit_log from ${a};
    revoke insert, update, delete, truncate on schema_migrations from ${a};
    revoke create on schema public from ${a};`;
}

async function migrate() {
  const dir = path.join(__dirname, '..', 'migrations');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const client = await pool.connect();
  try {
    if (process.env.MIGRATE_ROLE) await client.query(`set role ${ident(process.env.MIGRATE_ROLE)}`);
    await client.query('select pg_advisory_lock(727001)');
    await client.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
    const done = new Set((await client.query('select name from schema_migrations')).rows.map((r) => r.name));
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      console.log(`[migrate] applying ${f}`);
      await client.query('begin');
      try {
        await client.query(sql);
        await client.query('insert into schema_migrations (name) values ($1)', [f]);
        await client.query('commit');
      } catch (err) {
        await client.query('rollback');
        throw new Error(`Migration ${f} failed: ${err.message}`);
      }
    }
    if (process.env.MIGRATE_APP_ROLE) { await client.query(grants(process.env.MIGRATE_APP_ROLE)); console.log(`[migrate] data rights granted to ${process.env.MIGRATE_APP_ROLE}`); }
    console.log('[migrate] up to date');
  } finally {
    try { await client.query('select pg_advisory_unlock(727001)'); } catch (_) { /* ignore */ }
    client.release();
  }
}

module.exports = migrate;
module.exports.grants = grants;
if (require.main === module) {
  migrate().then(() => pool.end()).catch((e) => { console.error(e.message); process.exit(1); });
}
