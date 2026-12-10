-- 满月陪耀文 · 任务重置日期范围
-- 在 Supabase SQL Editor 中执行；幂等，可重复执行。
--
-- reset_start / reset_end 为本地日期（date），包含首尾两天。
-- 前端行为：
--   1. 两项都为空：保持原来的每天重置；
--   2. 填写范围：仅在范围内每天重置，范围之外打勾会保留；
--   3. 只允许两项同时填写，且结束日期不早于开始日期（前端校验）。
-- 打卡状态仍只存在访客本地 localStorage，不需要新增其他表或策略。

alter table public.goal_tasks
  add column if not exists reset_start date,
  add column if not exists reset_end date;

comment on column public.goal_tasks.reset_start is '每日重置开始日期（含），为空表示不启用重置范围';
comment on column public.goal_tasks.reset_end is '每日重置结束日期（含），为空表示不启用重置范围';
