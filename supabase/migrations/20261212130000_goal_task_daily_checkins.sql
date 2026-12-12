-- 满月陪耀文 · 每日任务打卡人数
-- 在 Supabase SQL Editor 中执行；本文件幂等，可重复执行。
--
-- 与 goal_task_flowers 的区别：
--   goal_task_flowers 只记录「同一浏览器首次完成」，用于花朵氛围标识；
--   本表按 (任务, 日期, 浏览器) 去重，可以回答「今天有多少人打卡」。
-- 仍然不收集 IP、邮箱等个人信息，只存浏览器随机标识的 md5。
-- 日期统一按 Asia/Shanghai 计算，和站点展示的「今天」一致。

create table if not exists public.goal_task_daily_checkins (
  task_id uuid not null references public.goal_tasks(id) on delete cascade,
  check_day date not null default ((now() at time zone 'Asia/Shanghai')::date),
  client_hash text not null,
  created_at timestamptz not null default now(),
  primary key (task_id, check_day, client_hash)
);

alter table public.goal_task_daily_checkins enable row level security;
-- 表本身不对访客开放，只能通过下面的函数写入 / 读取
revoke all on table public.goal_task_daily_checkins from anon, authenticated;

create index if not exists goal_task_daily_checkins_day_idx
  on public.goal_task_daily_checkins (check_day);

-- 记录一次当日打卡（同一浏览器同一任务同一天只算一次）
create or replace function public.goal_task_checkin_day(p_task uuid, p_client text)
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
  insert into public.goal_task_daily_checkins (task_id, client_hash)
  values (p_task, md5(p_client))
  on conflict (task_id, check_day, client_hash) do nothing;
end;
$$;

revoke all on function public.goal_task_checkin_day(uuid, text) from public;
grant execute on function public.goal_task_checkin_day(uuid, text) to anon, authenticated;

-- 读取某一天每个任务的打卡人数；不传日期就是今天
create or replace function public.goal_task_checkin_day_counts(p_day date default null)
returns table (task_id uuid, total integer)
language sql
security definer
set search_path = public, pg_temp
as $$
  select c.task_id, count(*)::integer as total
  from public.goal_task_daily_checkins c
  join public.goal_tasks t on t.id = c.task_id
  where t.active is not false
    and c.check_day = coalesce(p_day, (now() at time zone 'Asia/Shanghai')::date)
  group by c.task_id;
$$;

revoke all on function public.goal_task_checkin_day_counts(date) from public;
grant execute on function public.goal_task_checkin_day_counts(date) to anon, authenticated;

-- 从旧的花火表补一份历史基线：
-- 每个浏览器对每个任务只有一条首次完成记录，按它的首次打卡日期归日。
-- 这不会补出「同一个人之后每天的重复打卡」，上线后由前台逐日上报补齐。
insert into public.goal_task_daily_checkins (task_id, check_day, client_hash, created_at)
select f.task_id,
       (f.created_at at time zone 'Asia/Shanghai')::date,
       f.client_hash,
       f.created_at
from public.goal_task_flowers f
on conflict (task_id, check_day, client_hash) do nothing;
