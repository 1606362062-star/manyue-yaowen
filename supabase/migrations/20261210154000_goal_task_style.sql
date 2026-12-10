-- 任务标题样式：加粗 / 标红
-- 在 Supabase SQL Editor 执行一次即可；未执行时前台仍可保存，只是样式不生效。

alter table public.goal_tasks add column if not exists is_bold boolean not null default false;
alter table public.goal_tasks add column if not exists is_red boolean not null default false;

comment on column public.goal_tasks.is_bold is '任务标题加粗';
comment on column public.goal_tasks.is_red is '任务标题标红';
