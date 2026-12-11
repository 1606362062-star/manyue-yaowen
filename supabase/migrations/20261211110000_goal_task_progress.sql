-- 任务进度：建任务时勾选的指标与目标值，例如
-- [{"metric":"mango.dynamic.comments","target":1000}]
-- 前台只读取，数值由 scripts/task-metrics.mjs 定时采集后写入 task-progress.json。

alter table public.goal_tasks
  add column if not exists progress_metrics jsonb not null default '[]'::jsonb;

comment on column public.goal_tasks.progress_metrics is '任务进度指标配置：[{"metric":"mango.dynamic.comments","target":1000}]';
