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
