-- 满月陪耀文 · 每日打卡人数只给管理员读
-- 在 Supabase SQL Editor 中执行；本文件幂等，可重复执行。
--
-- 背景：20261212130000_goal_task_daily_checkins.sql 把读取函数授给了 anon，
-- 而 anon key 是公开的，等于任何人都能直接调接口拿到人数。
-- 这里把读取收口到唯一管理员 UID；写入函数保持不变，访客仍可正常上报打卡。
-- 若以后更换管理员账号，替换下面的 UID 后重新执行即可。

-- 管理员 UID（Supabase Authentication → Users 中的 uid）
-- 3a0f9ab5-6502-4163-b169-ff638093aa1e

create or replace function public.goal_task_checkin_day_counts(p_day date default null)
returns table (task_id uuid, total integer)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- 未登录访客、普通注册用户一律返回空；只有管理员能读到人数
  if auth.uid() is distinct from '3a0f9ab5-6502-4163-b169-ff638093aa1e'::uuid then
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

-- 公开接口彻底关闭：anon 不能再调，authenticated 也只能拿到空结果（除非是管理员）
revoke all on function public.goal_task_checkin_day_counts(date) from public;
revoke all on function public.goal_task_checkin_day_counts(date) from anon;
grant execute on function public.goal_task_checkin_day_counts(date) to authenticated;
