-- 满月陪耀文 · 内容配置（榜单分区 / 任务卡排序与隐藏）+ 发布历史
-- 在 Supabase SQL Editor 中执行；本文件幂等，可重复执行。
-- 2026-12-14 修复：publish_module_items / rollback_module_items 的返回列 key
-- 与函数内未限定的 WHERE key 冲突（column reference "key" is ambiguous）。
-- 已给 site_config 加表别名，并加上 #variable_conflict use_column；
-- 如果之前执行过本文件，请重新执行一次以更新这两个函数。
--
-- 前置：先执行 20261214120000_admin_users.sql（本文件用到 public.is_admin()）
--       和 20261214130000_site_config.sql（本文件写入 public.site_config）。
--
-- 设计：
--   - 复用 site_config，新增 key = module_items：
--       {
--         "data-sections": {"order": [...], "hidden": [...]},
--         "goal-tasks":    {"order": [...], "hidden": [...]}
--       }
--   - 新增 site_config_history 保存发布前的旧值，只允许管理员读写；
--     每次发布 / 回滚写入一条，只保留最近 20 条。
--   - 发布与回滚都走 security definer 函数，在同一个事务里完成：
--       锁行 → 校验 updated_at → 写 history → 写现值 → 同步 goal_tasks.sort_order
--     任一步失败全部回滚，不会留下半套配置。
--   - 前台只读 site_config，不读 history。

-- ---------- 历史表 ----------
create table if not exists public.site_config_history (
  id bigserial primary key,
  key text not null,
  value jsonb not null,
  created_at timestamptz not null default now(),
  created_by uuid
);

create index if not exists site_config_history_key_id_idx
  on public.site_config_history (key, id desc);

alter table public.site_config_history enable row level security;

revoke all on table public.site_config_history from anon, authenticated;
grant select, insert on table public.site_config_history to authenticated;
grant usage, select on sequence public.site_config_history_id_seq to authenticated;

drop policy if exists "site config history admin read" on public.site_config_history;
create policy "site config history admin read"
  on public.site_config_history
  for select
  to authenticated
  using (public.is_admin());

drop policy if exists "site config history admin insert" on public.site_config_history;
create policy "site config history admin insert"
  on public.site_config_history
  for insert
  to authenticated
  with check (public.is_admin());

-- ---------- 默认值：空 order / hidden 表示按页面原有顺序、全部显示 ----------
insert into public.site_config (key, value) values
  ('module_items', '{"data-sections":{"order":[],"hidden":[]},"goal-tasks":{"order":[],"hidden":[]}}'::jsonb)
on conflict (key) do nothing;

-- ---------- 发布：一次事务写入 ----------
create or replace function public.publish_module_items(
  p_value jsonb,
  p_expected_updated_at timestamptz,
  p_task_orders jsonb default '[]'::jsonb
)
returns table (key text, value jsonb, updated_at timestamptz)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  v_old jsonb;
  v_cur timestamptz;
  v_now timestamptz := now();
begin
  if not public.is_admin() then
    raise exception '仅管理员可以发布内容配置' using errcode = '42501';
  end if;

  if p_value is null or jsonb_typeof(p_value) <> 'object' then
    raise exception '配置格式不正确' using errcode = '22023';
  end if;

  select sc.value, sc.updated_at
    into v_old, v_cur
    from public.site_config sc
   where sc.key = 'module_items'
   for update;

  if not found then
    raise exception 'module_items 配置不存在，请先执行 20261214160000_module_items.sql' using errcode = 'P0002';
  end if;

  if p_expected_updated_at is null or v_cur is distinct from p_expected_updated_at then
    raise exception '内容配置已被其他标签页修改，请刷新后重试' using errcode = '40001';
  end if;

  -- 首次发布时旧配置的 order 为空；把发布前的 sort_order 补进快照，
  -- 这样回滚到这个版本也能恢复原来的任务顺序。
  if coalesce(jsonb_array_length(v_old->'goal-tasks'->'order'), 0) = 0 then
    v_old := jsonb_set(
      v_old,
      '{goal-tasks,order}',
      coalesce(
        (select jsonb_agg(g.id::text order by g.sort_order, g.created_at)
           from public.goal_tasks g),
        '[]'::jsonb
      )
    );
  end if;

  insert into public.site_config_history (key, value, created_by)
  values ('module_items', v_old, auth.uid());

  update public.site_config sc
     set value = p_value,
         updated_at = v_now
   where sc.key = 'module_items';

  -- 任务卡：order 里的 id 直接写回 goal_tasks.sort_order
  if p_task_orders is not null and jsonb_typeof(p_task_orders) = 'array' then
    update public.goal_tasks g
       set sort_order = o.ord
      from (
        select e->>'id' as id, (e->>'sort_order')::int as ord
          from jsonb_array_elements(p_task_orders) e
         where e ? 'id' and e ? 'sort_order'
      ) o
     where g.id::text = o.id;
  end if;

  delete from public.site_config_history h
   where h.key = 'module_items'
     and h.id not in (
       select h2.id from public.site_config_history h2
        where h2.key = 'module_items'
        order by h2.id desc
        limit 20
     );

  return query select 'module_items'::text, p_value, v_now;
end;
$$;

revoke all on function public.publish_module_items(jsonb, timestamptz, jsonb) from public;
revoke all on function public.publish_module_items(jsonb, timestamptz, jsonb) from anon;
grant execute on function public.publish_module_items(jsonb, timestamptz, jsonb) to authenticated;

-- ---------- 回滚：写回某个历史版本，本身也记一条 history ----------
create or replace function public.rollback_module_items(p_history_id bigint)
returns table (key text, value jsonb, updated_at timestamptz)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  v_snap jsonb;
  v_old jsonb;
  v_now timestamptz := now();
  v_order jsonb;
begin
  if not public.is_admin() then
    raise exception '仅管理员可以回滚内容配置' using errcode = '42501';
  end if;

  select h.value
    into v_snap
    from public.site_config_history h
   where h.id = p_history_id
     and h.key = 'module_items';

  if not found then
    raise exception '历史版本不存在' using errcode = 'P0002';
  end if;

  select sc.value
    into v_old
    from public.site_config sc
   where sc.key = 'module_items'
   for update;

  if not found then
    raise exception 'module_items 配置不存在，请先执行 20261214160000_module_items.sql' using errcode = 'P0002';
  end if;

  insert into public.site_config_history (key, value, created_by)
  values ('module_items', v_old, auth.uid());

  update public.site_config sc
     set value = v_snap,
         updated_at = v_now
   where sc.key = 'module_items';

  -- 按旧版本的 goal-tasks.order 恢复 sort_order（10, 20, 30 …）
  v_order := v_snap->'goal-tasks'->'order';
  if v_order is not null and jsonb_typeof(v_order) = 'array' then
    update public.goal_tasks g
       set sort_order = o.ord
      from (
        select e.value as id, (e.ordinality * 10)::int as ord
          from jsonb_array_elements_text(v_order) with ordinality e
      ) o
     where g.id::text = o.id;
  end if;

  delete from public.site_config_history h
   where h.key = 'module_items'
     and h.id not in (
       select h2.id from public.site_config_history h2
        where h2.key = 'module_items'
        order by h2.id desc
        limit 20
     );

  return query select 'module_items'::text, v_snap, v_now;
end;
$$;

revoke all on function public.rollback_module_items(bigint) from public;
revoke all on function public.rollback_module_items(bigint) from anon;
grant execute on function public.rollback_module_items(bigint) to authenticated;

-- ---------- 历史列表：只给管理员，附带操作者邮箱 ----------
create or replace function public.module_items_history(p_limit integer default 10)
returns table (
  id bigint,
  created_at timestamptz,
  created_by uuid,
  editor_email text,
  value jsonb
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.is_admin() then
    return;
  end if;

  return query
    select h.id,
           h.created_at,
           h.created_by,
           u.email::text,
           h.value
      from public.site_config_history h
      left join auth.users u on u.id = h.created_by
     where h.key = 'module_items'
     order by h.id desc
     limit greatest(1, least(coalesce(p_limit, 10), 20));
end;
$$;

revoke all on function public.module_items_history(integer) from public;
revoke all on function public.module_items_history(integer) from anon;
grant execute on function public.module_items_history(integer) to authenticated;

-- ---------- 执行后自检 ----------
-- 1) 默认行与历史表：
--    select key, value, updated_at from public.site_config where key = 'module_items';
--    select count(*) from public.site_config_history;
-- 2) 匿名可读配置、不可读历史：
--    GET /rest/v1/site_config?select=key,value&key=eq.module_items       → 200
--    GET /rest/v1/site_config_history?select=id                        → 401/403/空
-- 3) 管理员发布（管理页点「发布」，或带 JWT 调 RPC）：
--    POST /rest/v1/rpc/publish_module_items
--    {"p_value":{...},"p_expected_updated_at":"...","p_task_orders":[...]}
-- 4) 管理员回滚：
--    POST /rest/v1/rpc/rollback_module_items {"p_history_id":1}
