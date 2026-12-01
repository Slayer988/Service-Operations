-- 027: role-based access, reviewed (1.28.0).
-- * A staff member can hold more than one role: the main role plus additional roles; they get the permissions of all of them.
-- * What each role may do starts from the built-in defaults (src/lib/perms.js); administrators can add or remove permissions per role.
--   Only the differences from the defaults are stored, so "reset to defaults" deletes rows.
-- * Access reviews: a record that someone reviewed who has access (when, how many accounts, what was flagged), as audit evidence.

alter table users add column if not exists extra_roles text[] not null default '{}';

create table if not exists role_permissions (
  role text not null,
  perm text not null,
  granted boolean not null,                 -- true: added to the role; false: taken away from the role
  changed_by bigint references users(id) on delete set null,
  changed_at timestamptz not null default now(),
  primary key (role, perm)
);

create table if not exists access_reviews (
  id bigserial primary key,
  reviewed_by bigint references users(id) on delete set null,
  reviewer_name text not null default '',
  reviewed_at timestamptz not null default now(),
  accounts int not null default 0,
  flagged int not null default 0,
  note text not null default '',
  snapshot jsonb not null default '[]'      -- the accounts as they were reviewed: name, e-mail, roles, last sign-in, flags
);
create index if not exists access_reviews_at_idx on access_reviews (reviewed_at desc);

insert into settings (key, value) values ('access_dormant_days', '90') on conflict (key) do nothing;
