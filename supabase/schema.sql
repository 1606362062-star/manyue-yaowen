-- 满月陪耀文 · 反黑条目表
-- 在 Supabase 项目的 SQL Editor 中执行即可；本文件幂等，可重复执行（策略先 drop if exists 再创建）。
-- 写权限已收口到唯一管理员 UID，见 migrations/20261210160000_admin_uid_rls.sql；
-- Supabase GitHub Integration 自动部署时只用 migrations/ 下的文件。

create extension if not exists pgcrypto;

create table if not exists public.antiblack_tasks (
  id uuid default gen_random_uuid() primary key,
  title text not null,
  platform text,
  url text,
  note text,
  created_at timestamptz default now()
);

alter table public.antiblack_tasks enable row level security;

-- 所有人（含未登录访客）都可以读取公开列表
drop policy if exists "antiblack public read" on public.antiblack_tasks;
create policy "antiblack public read"
  on public.antiblack_tasks
  for select
  using (true);

-- 只有已登录管理员可以新增
drop policy if exists "antiblack admin insert" on public.antiblack_tasks;
create policy "antiblack admin insert"
  on public.antiblack_tasks
  for insert
  to authenticated
  with check (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

-- 只有已登录管理员可以修改
drop policy if exists "antiblack admin update" on public.antiblack_tasks;
create policy "antiblack admin update"
  on public.antiblack_tasks
  for update
  to authenticated
  using (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e')
  with check (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

-- 只有已登录管理员可以删除
drop policy if exists "antiblack admin delete" on public.antiblack_tasks;
create policy "antiblack admin delete"
  on public.antiblack_tasks
  for delete
  to authenticated
  using (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

-- 表级权限：RLS 只控制行访问，表权限需要显式授予；本段可重复执行
grant select on table public.antiblack_tasks to anon, authenticated;
grant insert, update, delete on table public.antiblack_tasks to authenticated;

-- ===== 配图（与 migrations/20261209160000_antiblack_images.sql 一致）=====

alter table public.antiblack_tasks add column if not exists image_url text;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'antiblack-images',
  'antiblack-images',
  true,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif']
)
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "antiblack images public read" on storage.objects;
create policy "antiblack images public read"
  on storage.objects
  for select
  using (bucket_id = 'antiblack-images');

drop policy if exists "antiblack images admin insert" on storage.objects;
create policy "antiblack images admin insert"
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'antiblack-images' and auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

drop policy if exists "antiblack images admin update" on storage.objects;
create policy "antiblack images admin update"
  on storage.objects
  for update
  to authenticated
  using (bucket_id = 'antiblack-images' and auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e')
  with check (bucket_id = 'antiblack-images' and auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

drop policy if exists "antiblack images admin delete" on storage.objects;
create policy "antiblack images admin delete"
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'antiblack-images' and auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

-- ===== 任务管理（与 migrations/20261210130000_goal_tasks.sql 一致）=====

create table if not exists public.goal_tasks (
  id uuid default gen_random_uuid() primary key,
  goal_id text not null default 'ssbx',
  title text not null,
  url text,
  action_label text,
  steps text,
  starts_at timestamptz,
  ends_at timestamptz,
  sort_order integer not null default 100,
  active boolean not null default true,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

alter table public.goal_tasks enable row level security;

drop policy if exists "goal tasks public read" on public.goal_tasks;
create policy "goal tasks public read"
  on public.goal_tasks
  for select
  using (true);

drop policy if exists "goal tasks admin insert" on public.goal_tasks;
create policy "goal tasks admin insert"
  on public.goal_tasks
  for insert
  to authenticated
  with check (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

drop policy if exists "goal tasks admin update" on public.goal_tasks;
create policy "goal tasks admin update"
  on public.goal_tasks
  for update
  to authenticated
  using (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e')
  with check (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

drop policy if exists "goal tasks admin delete" on public.goal_tasks;
create policy "goal tasks admin delete"
  on public.goal_tasks
  for delete
  to authenticated
  using (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

grant select on table public.goal_tasks to anon, authenticated;
grant insert, update, delete on table public.goal_tasks to authenticated;

create index if not exists goal_tasks_public_idx
  on public.goal_tasks (goal_id, active, sort_order);
-- ===== 站点访问统计（与 migrations/20261211210000_site_visits.sql 一致）=====
-- 满月陪耀文 · 站点访问统计（PV / 近似 UV）
-- 在 Supabase SQL Editor 中执行；本文件幂等，可重复执行。
--
-- 设计说明：
--   - 页面每次加载上报一次，记一行 → PV；
--   - 同一浏览器用随机标识的 md5 去重 → 近似 UV；
--   - 不收集 IP、UA、账号、来源页，只保留日期、匿名哈希和路径；
--   - 日期按北京时间（Asia/Shanghai）切分；
--   - 表本身不对访客开放，只能通过下面的函数写入 / 读取汇总。

create table if not exists public.site_visits (
  id bigserial primary key,
  day date not null default ((now() at time zone 'Asia/Shanghai')::date),
  visitor_hash text not null,
  path text not null default '/',
  created_at timestamptz not null default now()
);

alter table public.site_visits enable row level security;
revoke all on table public.site_visits from anon, authenticated;

create index if not exists site_visits_day_idx
  on public.site_visits (day);

create index if not exists site_visits_day_visitor_idx
  on public.site_visits (day, visitor_hash);

-- 记录一次页面访问（同一浏览器重复加载会记多次，用于 PV）
create or replace function public.site_visit(p_client text, p_path text default '/')
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_path text;
begin
  if p_client is null or length(p_client) < 16 or length(p_client) > 64 then
    return;
  end if;
  v_path := left(coalesce(nullif(trim(p_path), ''), '/'), 120);
  insert into public.site_visits (visitor_hash, path)
  values (md5(p_client), v_path);
end;
$$;

revoke all on function public.site_visit(text, text) from public;
grant execute on function public.site_visit(text, text) to anon, authenticated;

-- 读取最近 N 天的 PV / UV（只返回汇总，不返回任何访客标识）
create or replace function public.site_visit_stats(p_days integer default 14)
returns table (stat_day date, pv bigint, uv bigint)
language sql
security definer
set search_path = public, pg_temp
as $$
  with span as (
    select (now() at time zone 'Asia/Shanghai')::date
      - (greatest(1, least(coalesce(p_days, 14), 365)) - 1) as since
  )
  select v.day as stat_day,
         count(*)::bigint as pv,
         count(distinct v.visitor_hash)::bigint as uv
  from public.site_visits v, span
  where v.day >= span.since
  group by v.day
  order by v.day desc;
$$;

revoke all on function public.site_visit_stats(integer) from public;
grant execute on function public.site_visit_stats(integer) to anon, authenticated;

