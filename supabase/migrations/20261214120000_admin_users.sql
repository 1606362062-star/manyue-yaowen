-- 满月陪耀文 · 管理员角色表 + is_admin()（P0）
-- 在 Supabase SQL Editor 中执行；本文件幂等，可重复执行。
--
-- 背景：
--   - 账号仍然是 Supabase Auth 的邮箱+密码，本文件不新建任何账号体系；
--   - 此前“谁是管理员”散落在各条 RLS 策略里硬编码 auth.uid() = '3a0f...'；
--   - 这里收敛成一张角色表 + is_admin()，供管理页判断权限，也方便以后换人。
--
-- 执行顺序：先执行本文件，再执行 20261214121000_site_visit_stats_admin.sql。

create table if not exists public.admin_users (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null default 'admin' check (role in ('admin', 'editor')),
  note text,
  created_at timestamptz not null default now()
);

alter table public.admin_users enable row level security;
revoke all on table public.admin_users from anon;
revoke all on table public.admin_users from authenticated;
grant select on table public.admin_users to authenticated;

-- 登录用户只能读到自己的角色行；anon 完全不可见
drop policy if exists "admin self read" on public.admin_users;
create policy "admin self read"
  on public.admin_users
  for select
  to authenticated
  using (user_id = auth.uid());

-- 用 security definer 绕过 admin_users 自身的 RLS，避免策略递归
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
    from public.admin_users
    where user_id = auth.uid()
      and role = 'admin'
  );
$$;

revoke all on function public.is_admin() from public;
grant execute on function public.is_admin() to anon, authenticated;

-- 把现有管理员写入角色表（账号必须已存在于 auth.users，否则这句不会插入任何行）
insert into public.admin_users (user_id, role, note)
select u.id, 'admin', 'migrated from hardcoded UID'
from auth.users u
where u.id = '3a0f9ab5-6502-4163-b169-ff638093aa1e'::uuid
on conflict (user_id) do nothing;

-- ---------- goal_tasks ----------
drop policy if exists "goal tasks admin insert" on public.goal_tasks;
create policy "goal tasks admin insert"
  on public.goal_tasks
  for insert
  to authenticated
  with check (public.is_admin());

drop policy if exists "goal tasks admin update" on public.goal_tasks;
create policy "goal tasks admin update"
  on public.goal_tasks
  for update
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists "goal tasks admin delete" on public.goal_tasks;
create policy "goal tasks admin delete"
  on public.goal_tasks
  for delete
  to authenticated
  using (public.is_admin());

-- ---------- goal_targets ----------
drop policy if exists "goal targets admin insert" on public.goal_targets;
create policy "goal targets admin insert"
  on public.goal_targets
  for insert
  to authenticated
  with check (public.is_admin());

drop policy if exists "goal targets admin update" on public.goal_targets;
create policy "goal targets admin update"
  on public.goal_targets
  for update
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists "goal targets admin delete" on public.goal_targets;
create policy "goal targets admin delete"
  on public.goal_targets
  for delete
  to authenticated
  using (public.is_admin());

-- ---------- goal_task_checkin_day_counts（管理页打卡面板）----------
-- 原函数硬编码旧 UID，换管理员后打卡面板会静默返回空。这里改用 is_admin()。
create or replace function public.goal_task_checkin_day_counts(p_day date default null)
returns table (task_id uuid, total integer)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.is_admin() then
    return;
  end if;
  return query
    select c.task_id, count(*)::integer
    from public.goal_task_daily_checkins c
    join public.goal_tasks t on t.id = c.task_id
    where t.active is not false
      and c.check_day = coalesce(p_day, (now() at time zone 'Asia/Shanghai')::date)
    group by c.task_id;
end;
$$;

revoke all on function public.goal_task_checkin_day_counts(date) from public;
revoke all on function public.goal_task_checkin_day_counts(date) from anon;
grant execute on function public.goal_task_checkin_day_counts(date) to authenticated;

-- ---------- antiblack_tasks ----------
drop policy if exists "antiblack admin insert" on public.antiblack_tasks;
create policy "antiblack admin insert"
  on public.antiblack_tasks
  for insert
  to authenticated
  with check (public.is_admin());

drop policy if exists "antiblack admin update" on public.antiblack_tasks;
create policy "antiblack admin update"
  on public.antiblack_tasks
  for update
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

drop policy if exists "antiblack admin delete" on public.antiblack_tasks;
create policy "antiblack admin delete"
  on public.antiblack_tasks
  for delete
  to authenticated
  using (public.is_admin());

-- ---------- storage.objects：antiblack-images ----------
drop policy if exists "antiblack images admin insert" on storage.objects;
create policy "antiblack images admin insert"
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'antiblack-images' and public.is_admin());

drop policy if exists "antiblack images admin update" on storage.objects;
create policy "antiblack images admin update"
  on storage.objects
  for update
  to authenticated
  using (bucket_id = 'antiblack-images' and public.is_admin())
  with check (bucket_id = 'antiblack-images' and public.is_admin());

drop policy if exists "antiblack images admin delete" on storage.objects;
create policy "antiblack images admin delete"
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'antiblack-images' and public.is_admin());

-- ---------- storage.objects：goal-task-images ----------
drop policy if exists "goal task images admin insert" on storage.objects;
create policy "goal task images admin insert"
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'goal-task-images' and public.is_admin());

drop policy if exists "goal task images admin update" on storage.objects;
create policy "goal task images admin update"
  on storage.objects
  for update
  to authenticated
  using (bucket_id = 'goal-task-images' and public.is_admin())
  with check (bucket_id = 'goal-task-images' and public.is_admin());

drop policy if exists "goal task images admin delete" on storage.objects;
create policy "goal task images admin delete"
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'goal-task-images' and public.is_admin());

-- 公开读取策略保持不变：访客仍可查看任务、反黑列表与配图。

-- ---------- 执行后自检（在 SQL Editor 里逐条跑） ----------
-- 1) 角色表内容（应看到现有管理员一行）：
--    select user_id, role, note, created_at from public.admin_users;
-- 2) 策略是否已改为 is_admin()：
--    select tablename, policyname, cmd, qual, with_check
--    from pg_policies
--    where schemaname in ('public','storage')
--      and policyname in (
--        'goal tasks admin insert','goal tasks admin update','goal tasks admin delete',
--        'goal targets admin insert','goal targets admin update','goal targets admin delete',
--        'antiblack admin insert','antiblack admin update','antiblack admin delete',
--        'antiblack images admin insert','antiblack images admin update','antiblack images admin delete',
--        'goal task images admin insert','goal task images admin update','goal task images admin delete'
--      )
--    order by tablename, policyname;
-- 3) 函数是否存在：
--    select proname, prosecdef, proacl from pg_proc
--    where proname in ('is_admin', 'goal_task_checkin_day_counts');
-- 注意：SQL Editor 默认没有 auth.uid()，所以直接 select public.is_admin(); 会返回 false，这是正常的。
--       真实判断要在登录后的管理页或带 JWT 的请求里做。
