-- 满月陪耀文 · 今日打卡人数 / 人次概览
-- 在 Supabase SQL Editor 中执行；本文件幂等，可重复执行。
--
-- 前置：先执行 20261214120000_admin_users.sql（本文件用到 public.is_admin()）。
--
-- 口径与 goal_task_checkin_day_counts 完全一致：
--   只算 goal_tasks.active is not false；
--   check_day = coalesce(p_day, (now() at time zone 'Asia/Shanghai')::date)。
-- 区别只是同一条 SQL 同时返回两个数字：
--   checkin_rows     = count(*)                     —— 打卡人次（任务 × 浏览器去重后的行数）
--   distinct_clients = count(distinct client_hash)  —— 打卡人数（同一浏览器只算 1 人）
-- 一次查询取回，避免两次请求之间数据变化导致两个数字口径不一致。

create or replace function public.goal_task_checkin_day_overview(p_day date default null)
returns table (checkin_rows integer, distinct_clients integer)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- 与 goal_task_checkin_day_counts 相同的管理员校验
  if not public.is_admin() then
    return;
  end if;
  return query
    select count(*)::integer,
           count(distinct c.client_hash)::integer
    from public.goal_task_daily_checkins c
    join public.goal_tasks t on t.id = c.task_id
    where t.active is not false
      and c.check_day = coalesce(p_day, (now() at time zone 'Asia/Shanghai')::date);
end;
$$;

-- 公开接口关闭：anon 不可调用，authenticated 也只有管理员能拿到数字
revoke all on function public.goal_task_checkin_day_overview(date) from public;
revoke all on function public.goal_task_checkin_day_overview(date) from anon;
grant execute on function public.goal_task_checkin_day_overview(date) to authenticated;
