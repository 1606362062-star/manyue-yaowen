-- 满月陪耀文 · 访问统计收口 + 上报每日上限（P0）
-- 在 Supabase SQL Editor 中执行；本文件幂等，可重复执行。
--
-- 前置：先执行 20261214120000_admin_users.sql（本文件用到 public.is_admin()）。
--
-- 本文件做两件事：
--   1) site_visit_stats 不再对 anon 开放，只有管理员能读汇总；
--   2) site_visit 给同一浏览器加每日上报上限，防止公开 anon key 被拿来刷 PV。
--
-- 口径不变：每次页面加载记一行 = PV；同一浏览器按 md5 去重 = 近似 UV；
--           不采集 IP / UA / 账号；日期按北京时间切分。

-- ---------- 上报：同一浏览器每天最多 100 行 ----------
create or replace function public.site_visit(p_client text, p_path text default '/')
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_hash text;
  v_path text;
  v_day date := (now() at time zone 'Asia/Shanghai')::date;
  v_cap constant integer := 100;
  v_count integer;
begin
  if p_client is null or length(p_client) < 16 or length(p_client) > 64 then
    return;
  end if;

  v_hash := md5(p_client);
  v_path := left(coalesce(nullif(trim(p_path), ''), '/'), 120);

  -- 同一浏览器串行化，避免并发请求同时通过 count 检查
  perform pg_advisory_xact_lock(hashtext(v_hash)::bigint);

  select count(*) into v_count
  from public.site_visits
  where day = v_day
    and visitor_hash = v_hash;

  -- 超过上限直接静默返回：不报错，避免前端控制台出现红字
  if v_count >= v_cap then
    return;
  end if;

  insert into public.site_visits (visitor_hash, path)
  values (v_hash, v_path);
end;
$$;

revoke all on function public.site_visit(text, text) from public;
grant execute on function public.site_visit(text, text) to anon, authenticated;

-- ---------- 读取：仅管理员 ----------
create or replace function public.site_visit_stats(p_days integer default 14)
returns table (stat_day date, pv bigint, uv bigint)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- 非管理员（含 anon）一律返回空结果，不泄露任何访问数据
  if not public.is_admin() then
    return;
  end if;

  return query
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
end;
$$;

revoke all on function public.site_visit_stats(integer) from public;
revoke all on function public.site_visit_stats(integer) from anon;
grant execute on function public.site_visit_stats(integer) to authenticated;

-- ---------- 执行后自检（在 SQL Editor 里逐条跑） ----------
-- 1) 权限：anon 不应再有 site_visit_stats 的执行权
--    select proname, proacl from pg_proc
--    where proname in ('site_visit', 'site_visit_stats', 'is_admin');
-- 2) 匿名读取应报错或返回空（在浏览器控制台带 anon key 调 RPC 验证）：
--    POST /rest/v1/rpc/site_visit_stats  {"p_days":14}  → 期望 401/403
-- 3) 管理员登录后调用应返回数据（带用户 JWT）：
--    POST /rest/v1/rpc/site_visit_stats  {"p_days":14}  → 期望 [{stat_day,pv,uv}, ...]
-- 4) 上限生效验证（不要在生产库刷）：
--    select visitor_hash, count(*) as cnt
--    from public.site_visits
--    where day = (now() at time zone 'Asia/Shanghai')::date
--    group by visitor_hash
--    order by cnt desc
--    limit 5;
--    单个 visitor_hash 的当日行数不应超过 100。
