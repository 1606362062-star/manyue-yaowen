-- 满月陪耀文 · 任务火花（完成人数 → 花朵标识）
-- 在 Supabase SQL Editor 中执行；本文件幂等，可重复执行。
--
-- 设计说明：
-- 站点没有访客账号，完成人数按「浏览器随机标识的 md5」去重：
-- 同一浏览器对同一任务只记一次，不收集 IP、邮箱等个人信息。
-- 页面不展示具体人数，只按人数映射成 1 / 2 / 3 朵花：不足 50 人小火花，50–99 人中火花，100 人以上大火花。
-- 没有账号体系就无法完全防刷，花朵只作氛围标识，不作为精确统计。

create table if not exists public.goal_task_flowers (
  task_id uuid not null references public.goal_tasks(id) on delete cascade,
  client_hash text not null,
  created_at timestamptz not null default now(),
  primary key (task_id, client_hash)
);

alter table public.goal_task_flowers enable row level security;
-- 表本身不对访客开放，只能通过下面的函数写入 / 读取
revoke all on table public.goal_task_flowers from anon, authenticated;

create index if not exists goal_task_flowers_task_idx
  on public.goal_task_flowers (task_id);

-- 记录一次完成（同一浏览器重复调用只算一次）
create or replace function public.goal_task_flower(p_task uuid, p_client text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_client is null or length(p_client) < 16 or length(p_client) > 64 then
    return;
  end if;
  if not exists (
    select 1 from public.goal_tasks t
    where t.id = p_task and t.active is not false
  ) then
    return;
  end if;
  insert into public.goal_task_flowers (task_id, client_hash)
  values (p_task, md5(p_client))
  on conflict (task_id, client_hash) do nothing;
end;
$$;

revoke all on function public.goal_task_flower(uuid, text) from public;
grant execute on function public.goal_task_flower(uuid, text) to anon, authenticated;

-- 读取每个任务的完成人数（只返回汇总数字，不返回任何访客标识）
create or replace function public.goal_task_flower_counts()
returns table (task_id uuid, total integer)
language sql
security definer
set search_path = public, pg_temp
as $$
  select f.task_id, count(*)::integer as total
  from public.goal_task_flowers f
  join public.goal_tasks t on t.id = f.task_id
  where t.active is not false
  group by f.task_id;
$$;

revoke all on function public.goal_task_flower_counts() from public;
grant execute on function public.goal_task_flower_counts() to anon, authenticated;
