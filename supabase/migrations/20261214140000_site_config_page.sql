-- 满月陪耀文 · 站点配置扩展（首页文案 + 公告可关闭）
-- 在 Supabase SQL Editor 中执行；本文件幂等，可重复执行。
--
-- 前置：先执行 20261214130000_site_config.sql（本文件写入 public.site_config）。
--
-- 说明：
--   - 新增 page 配置：首页小标题、两行主标题、页脚文案；
--   - 给 announcement 补 closeable 字段（默认允许访客关闭）；
--   - 前端对缺失字段有默认值，因此本文件不执行也不会报错，只是配置页会按默认值显示。

insert into public.site_config (key, value) values
  ('page', '{
    "eyebrow": "满月 · 记录站",
    "titleTop": "满月陪耀文",
    "titleBottom": "做你想做的",
    "footerNote": "满月陪耀文 · 个人记录站，与官方无关。"
  }'::jsonb)
on conflict (key) do nothing;

update public.site_config
set value = value || '{"closeable":true}'::jsonb,
    updated_at = now()
where key = 'announcement'
  and jsonb_typeof(value) = 'object'
  and not (value ? 'closeable');

-- ---------- 执行后自检 ----------
-- 1) 三行配置都在：
--    select key, value, updated_at from public.site_config order by key;
-- 2) 匿名可读（浏览器控制台或 curl）：
--    GET /rest/v1/site_config?select=key,value&key=in.(modules,announcement,page)
--    → 期望 200，返回三行；
-- 3) 管理员在管理页「站点配置」保存后，updated_at 应变化，前台刷新生效。
