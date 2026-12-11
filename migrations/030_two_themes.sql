-- 1.29.1: two colour themes remain, Service Green (the default) and Match Device. Anyone who chose Default, Sunset Orange or Ocean Blue gets Service Green.
update users set theme = null where theme in ('default', 'sunset', 'ocean');
alter table users drop constraint if exists users_theme_check;
alter table users add constraint users_theme_check check (theme is null or theme in ('green', 'auto'));
