-- 满月陪耀文 · 首页内容配置（模块显隐 + 公告）
-- 在 Supabase SQL Editor 中执行；本文件幂等，可重复执行。
--
-- 前置：先执行 20261214120000_admin_users.sql（本文件用到 public.is_admin()）。
--
-- 说明：
--   - 配置不含敏感信息，匿名可读，前台据此渲染；
--   - 只有管理员能写入；
--   - 前端用 updated_at 做乐观锁，冲突时提示刷新。

create table if not exists public.site_config (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.site_config enable row level security;

-- 先收回默认权限，再按需授予
revoke all on table public.site_config from anon, authenticated;
grant select on table public.site_config to anon, authenticated;
grant insert, update on table public.site_config to authenticated;

drop policy if exists "site config public read" on public.site_config;
create policy "site config public read"
  on public.site_config
  for select
  to anon, authenticated
  using (true);

drop policy if exists "site config admin insert" on public.site_config;
create policy "site config admin insert"
  on public.site_config
  for insert
  to authenticated
  with check (public.is_admin());

drop policy if exists "site config admin update" on public.site_config;
create policy "site config admin update"
  on public.site_config
  for update
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- 默认配置：顺序与当前底部导航一致（行程 / 数据 / 任务 / 反黑 / 我的）
insert into public.site_config (key, value) values
  ('modules', '{"items":[
    {"id":"calendar","enabled":true,"order":10},
    {"id":"outbound","enabled":true,"order":20},
    {"id":"tasks","enabled":true,"order":30},
    {"id":"variety","enabled":true,"order":40},
    {"id":"records","enabled":true,"order":50}
  ]}'::jsonb),
  ('announcement', '{"enabled":false,"text":"","link":"","level":"info"}'::jsonb)
on conflict (key) do nothing;

-- ---------- 执行后自检 ----------
-- 1) 两行默认配置：
--    select key, value, updated_at from public.site_config order by key;
-- 2) 匿名可读（浏览器控制台或 curl）：
--    GET /rest/v1/site_config?select=key,value&key=in.(modules,announcement)
--    → 期望 200，返回两行；
-- 3) 匿名不可写：
--    PATCH /rest/v1/site_config?key=eq.modules
--    → 期望 401/403（permission denied）；
-- 4) 管理员写入：
--    登录管理页保存一次，或带用户 JWT 调 PATCH，updated_at 应变化。
