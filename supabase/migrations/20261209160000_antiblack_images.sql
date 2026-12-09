-- 反黑条目配图：新增 image_url 字段 + 公开存储桶 antiblack-images
-- 在 Supabase SQL Editor 执行，或由 GitHub Integration 自动执行 migrations/
-- 幂等：重复执行不会报错。

alter table public.antiblack_tasks add column if not exists image_url text;

-- 公开读的存储桶，单文件上限 5MB，只允许常见图片格式
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'antiblack-images',
  'antiblack-images',
  true,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif']
)
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- 所有人可读配图
drop policy if exists "antiblack images public read" on storage.objects;
create policy "antiblack images public read"
  on storage.objects
  for select
  using (bucket_id = 'antiblack-images');

-- 只有已登录管理员可以上传、覆盖、删除配图
drop policy if exists "antiblack images admin insert" on storage.objects;
create policy "antiblack images admin insert"
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'antiblack-images');

drop policy if exists "antiblack images admin update" on storage.objects;
create policy "antiblack images admin update"
  on storage.objects
  for update
  to authenticated
  using (bucket_id = 'antiblack-images')
  with check (bucket_id = 'antiblack-images');

drop policy if exists "antiblack images admin delete" on storage.objects;
create policy "antiblack images admin delete"
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'antiblack-images');
