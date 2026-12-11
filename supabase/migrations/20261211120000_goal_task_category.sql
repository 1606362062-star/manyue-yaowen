-- 满月陪耀文 · 任务类别与期数定位
-- 在 Supabase SQL Editor 中执行；幂等，可重复执行。
--
-- task_type：任务类别，只用于管理列表的分类 tab 和「按哪一期算」，
--            不影响 goal_id（放在哪里）。
--            ssbx_ep = 声生不息 · 评论和弹幕量
--            ys2_ep  = 宇宙闪烁请注意2 · 弹幕和评论量
-- episode_key：对应的期数标识（芒果 / 爱奇艺的 tvId），采集脚本按它取数。

alter table public.goal_tasks
  add column if not exists task_type text;

alter table public.goal_tasks
  add column if not exists episode_key text;

comment on column public.goal_tasks.task_type is '任务类别：ssbx_ep / ys2_ep，空为普通任务';
comment on column public.goal_tasks.episode_key is '期数标识（平台 tvId），配合 task_type 定位到具体一期';

create index if not exists goal_tasks_type_idx
  on public.goal_tasks (task_type, episode_key);
