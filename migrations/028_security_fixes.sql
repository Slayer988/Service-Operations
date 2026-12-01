-- 028: fixes from the 1.28.0 security audit (1.28.1).

-- H1: a file added with an internal note is internal too: staff see it, customers never do.
alter table attachments add column if not exists internal boolean not null default false;
-- Files already stored with an internal note: same ticket, same staff author, within 2 minutes of an internal comment. Marked internal now.
update attachments a set internal = true
 where a.ticket_id is not null and not a.internal
   and exists (select 1 from users u where u.id = a.uploaded_by and u.kind = 'staff')
   and exists (select 1 from ticket_comments c where c.ticket_id = a.ticket_id and c.author_id = a.uploaded_by and c.internal
                 and abs(extract(epoch from (c.created_at - a.created_at))) <= 120)
   and not exists (select 1 from ticket_comments c where c.ticket_id = a.ticket_id and c.author_id = a.uploaded_by and not c.internal
                 and abs(extract(epoch from (c.created_at - a.created_at))) <= 120);

-- M3: failed sign-ins per source address (password spraying and locking many accounts from one place).
-- A failed attempt counts against the account FROM THAT ADDRESS: someone guessing elsewhere cannot lock the real person out.
create table if not exists login_failures (
  ip text not null,
  user_id bigint references users(id) on delete cascade,
  at timestamptz not null default now()
);
create index if not exists login_failures_ip_idx on login_failures (ip, at);
create index if not exists login_failures_user_idx on login_failures (user_id, ip, at);

-- M2: more file types refused by default (macros, installers, scripts, disk images, HTML). Added to the existing list, nothing removed.
update settings set value = (
  select to_jsonb(array(select distinct x from jsonb_array_elements_text(settings.value || '["msix","msixbundle","appx","appxbundle","cpl","pif","scf","sct","wsh","ps1xml","psm1","psd1","msc","msp","mst","gadget","application","appref-ms","docm","dotm","xlsm","xltm","xlam","pptm","potm","ppam","ppsm","sldm","one","onepkg","htm","html","xhtml","mht","mhtml","svg","hta","vhd","vhdx","img","dmg","apk","sh","bash","py","pl","rb","php","jar","war","url","website","library-ms","settingcontent-ms","xll","chm","inf","ins","isp","msh","msh1","msh2","mshxml","msh1xml","msh2xml","ws","shb","shs","lnk","iqy","slk","xbap","xnk","bin","run","elf","so","dylib"]'::jsonb) x order by x)))
 where key = 'attachment_blocked_ext';

-- M1: believe an e-mail sender only when the mail server confirmed them (strict), or customers also when the server reports nothing (relaxed).
insert into settings (key, value) values ('inbound_sender_check', '"strict"') on conflict (key) do nothing;

-- M4: the retention purge is the only way to remove audit rows. It runs with its owner's rights (the application's account may no longer
-- delete from the audit log), keeps at least one year whatever it is asked, and cannot be used to wipe recent history.
create or replace function audit_purge(keep interval) returns bigint language plpgsql security definer set search_path = public, pg_temp as $$
declare n bigint;
begin
  if keep < interval '1 year' then raise exception 'audit_purge keeps at least one year'; end if;
  perform set_config('itsm.audit_purge', 'on', true);
  delete from audit_log where at < now() - keep;
  get diagnostics n = row_count;
  perform set_config('itsm.audit_purge', '', true);
  return n;
end $$;
revoke all on function audit_purge(interval) from public;
