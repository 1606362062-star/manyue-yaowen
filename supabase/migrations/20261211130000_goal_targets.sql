-- 满月陪耀文 · 按期目标（评论 / 弹幕）
-- 在 Supabase SQL Editor 中执行；幂等，可重复执行。
--
-- 一条 = 某个节目（goal_id）某一期（episode_key）某个指标（metric）的目标值。
-- metric 取 comments / danmaku，与 goals.json 里的 bars key 对应。
-- 前台任务卡片上的进度条命中这一期时，用这里的 target 代替阶梯目标。

create table if not exists public.goal_targets (
  id uuid default gen_random_uuid() primary key,
  goal_id text not null,
  episode_key text not null,
  metric text not null,
  target bigint not null check (target > 0),
  updated_at timestamptz not null default now(),
  unique (goal_id, episode_key, metric)
);

alter table public.goal_targets enable row level security;

drop policy if exists "goal targets public read" on public.goal_targets;
create policy "goal targets public read"
  on public.goal_targets
  for select
  using (true);

drop policy if exists "goal targets admin insert" on public.goal_targets;
create policy "goal targets admin insert"
  on public.goal_targets
  for insert
  to authenticated
  with check (auth.role() = 'authenticated');

drop policy if exists "goal targets admin update" on public.goal_targets;
create policy "goal targets admin update"
  on public.goal_targets
  for update
  to authenticated
  using (auth.role() = 'authenticated')
  with check (auth.role() = 'authenticated');

drop policy if exists "goal targets admin delete" on public.goal_targets;
create policy "goal targets admin delete"
  on public.goal_targets
  for delete
  to authenticated
  using (auth.role() = 'authenticated');

grant select on table public.goal_targets to anon, authenticated;
grant insert, update, delete on table public.goal_targets to authenticated;
