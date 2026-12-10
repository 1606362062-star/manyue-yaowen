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

