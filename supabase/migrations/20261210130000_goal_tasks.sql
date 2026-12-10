-- 满月陪耀文 · 任务管理（外务任务 / 常规任务）
-- 在 Supabase SQL Editor 中执行；本文件幂等，可重复执行。
-- 公开访客只读；登录管理员可新增、修改、删除、上下架。

create extension if not exists pgcrypto;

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
  with check (auth.role() = 'authenticated');

drop policy if exists "goal tasks admin update" on public.goal_tasks;
create policy "goal tasks admin update"
  on public.goal_tasks
  for update
  to authenticated
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');

drop policy if exists "goal tasks admin delete" on public.goal_tasks;
create policy "goal tasks admin delete"
  on public.goal_tasks
  for delete
  to authenticated
  using (auth.role() = 'authenticated');

grant select on table public.goal_tasks to anon, authenticated;
grant insert, update, delete on table public.goal_tasks to authenticated;

create index if not exists goal_tasks_public_idx
  on public.goal_tasks (goal_id, active, sort_order);
