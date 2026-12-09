-- 满月陪耀文 · 反黑条目表
-- Supabase GitHub Integration 只自动执行 supabase/migrations/ 下的 SQL；
-- 本文件与 supabase/schema.sql 内容一致，且可重复执行（幂等）。
-- 手动执行过一次后，集成再次执行也不会报错：建表用 if not exists，策略先 drop 再 create。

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
  with check (auth.role() = 'authenticated');

-- 只有已登录管理员可以修改
drop policy if exists "antiblack admin update" on public.antiblack_tasks;
create policy "antiblack admin update"
  on public.antiblack_tasks
  for update
  to authenticated
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');

-- 只有已登录管理员可以删除
drop policy if exists "antiblack admin delete" on public.antiblack_tasks;
create policy "antiblack admin delete"
  on public.antiblack_tasks
  for delete
  to authenticated
  using (auth.role() = 'authenticated');

-- 表级权限：RLS 只控制行访问，表权限需要显式授予；本段可重复执行
grant select on table public.antiblack_tasks to anon, authenticated;
grant insert, update, delete on table public.antiblack_tasks to authenticated;
