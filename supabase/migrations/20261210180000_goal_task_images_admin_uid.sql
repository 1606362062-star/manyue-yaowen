-- 满月陪耀文 · 教程图存储桶写入权限收口到指定管理员 UID
-- 背景：20261210170000_goal_task_images.sql 中 goal-task-images 桶的写策略
-- 只判断 to authenticated，而项目允许自助注册，
-- 任何注册用户都能上传、覆盖、删除教程图。
-- 本迁移把该桶的写策略收敛到唯一管理员 UID，与 20261210160000_admin_uid_rls.sql 保持一致。
-- 幂等：先 drop 再 create，可重复执行。
-- 若以后更换管理员账号，只需替换下面的 UID 并重新执行。

-- 管理员 UID（Supabase Authentication → Users 中的 uid）
-- 3a0f9ab5-6502-4163-b169-ff638093aa1e

drop policy if exists "goal task images admin insert" on storage.objects;
create policy "goal task images admin insert"
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'goal-task-images' and auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

drop policy if exists "goal task images admin update" on storage.objects;
create policy "goal task images admin update"
  on storage.objects
  for update
  to authenticated
  using (bucket_id = 'goal-task-images' and auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e')
  with check (bucket_id = 'goal-task-images' and auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

drop policy if exists "goal task images admin delete" on storage.objects;
create policy "goal task images admin delete"
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'goal-task-images' and auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

-- 公开读取策略保持不变：访客仍可查看教程图。
