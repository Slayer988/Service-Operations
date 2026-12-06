-- 1.28.7: fixes from the code and security review (OWASP Secure Coding Practices).

-- S7 / S12: failed sign-ins are also counted by the name that was typed, so a directory user name or an address that has no account
-- here is limited like a real account (and answers "locked" the same way).
alter table login_failures add column if not exists ident text;
create index if not exists login_failures_ident_idx on login_failures (ident, ip, at);

-- S10: a one-time password (new account, administrator's reset) stops working after this many hours.
insert into settings (key, value) values ('one_time_password_hours', '72') on conflict (key) do nothing;

-- C5: when the daily maintenance last ran, so a restart of the worker does not run it again.
insert into settings (key, value) values ('maintenance_last_run', 'null') on conflict (key) do nothing;
