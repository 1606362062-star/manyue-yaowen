-- 任务教程图片：goal_tasks.images + 公开存储桶 goal-task-images
-- 在 Supabase SQL Editor 执行一次即可（可重复执行）。
-- 未执行时前台仍能保存任务，只是「查看教程」图片不生效。

alter table public.goal_tasks add column if not exists images jsonb not null default '[]'::jsonb;

comment on column public.goal_tasks.images is '教程图片地址数组；为空时不显示「查看教程」';

-- 公开读的存储桶，单文件上限 5MB，只允许常见图片格式
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'goal-task-images',
  'goal-task-images',
  true,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif']
)
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- 所有人可读教程图
drop policy if exists "goal task images public read" on storage.objects;
create policy "goal task images public read"
  on storage.objects
  for select
  using (bucket_id = 'goal-task-images');

-- 只有已登录管理员可以上传、覆盖、删除教程图
drop policy if exists "goal task images admin insert" on storage.objects;
create policy "goal task images admin insert"
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'goal-task-images');

drop policy if exists "goal task images admin update" on storage.objects;
create policy "goal task images admin update"
  on storage.objects
  for update
  to authenticated
  using (bucket_id = 'goal-task-images')
  with check (bucket_id = 'goal-task-images');

drop policy if exists "goal task images admin delete" on storage.objects;
create policy "goal task images admin delete"
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'goal-task-images');
