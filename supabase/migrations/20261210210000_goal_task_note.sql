-- 满月陪耀文 · 任务说明字段
-- 在 Supabase SQL Editor 中执行；幂等，可重复执行。
--
-- note 存任务说明（为什么值得做），前台在任务标题后显示一个 ? 圆圈，
-- 点开即可看到这段文字。
-- 为空时不显示 ? 圆圈。

alter table public.goal_tasks
  add column if not exists note text;

comment on column public.goal_tasks.note is '任务说明：前台显示 ? 圆圈，点开可见';
