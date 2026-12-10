-- 任务样式与打卡开关：加粗 / 标红 / 可打卡
-- 在 Supabase SQL Editor 执行一次即可（可重复执行）；未执行时前台仍可保存，只是样式和开关不生效。

alter table public.goal_tasks add column if not exists is_bold boolean not null default false;
alter table public.goal_tasks add column if not exists is_red boolean not null default false;
alter table public.goal_tasks add column if not exists is_checkin boolean not null default true;

comment on column public.goal_tasks.is_bold is '任务标题加粗';
comment on column public.goal_tasks.is_red is '任务标题标红';
comment on column public.goal_tasks.is_checkin is '是否可打卡：显示勾选并计入今日任务';
