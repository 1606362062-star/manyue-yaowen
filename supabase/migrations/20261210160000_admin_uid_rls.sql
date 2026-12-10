-- 满月陪耀文 · 写入权限收口到指定管理员 UID
-- 背景：此前写策略只判断 auth.role() = 'authenticated'，而项目允许自助注册，
-- 任何能注册并确认邮箱的人都能改任务 / 反黑条目 / 上传图片。
-- 本迁移把三张表与存储桶的写策略收敛到唯一管理员 UID。
-- 幂等：先 drop 再 create，可重复执行。
-- 若以后更换管理员账号，只需替换下面的 UID 并重新执行。

-- 管理员 UID（Supabase Authentication → Users 中的 uid）
-- 3a0f9ab5-6502-4163-b169-ff638093aa1e

-- ---------- goal_tasks ----------
drop policy if exists "goal tasks admin insert" on public.goal_tasks;
create policy "goal tasks admin insert"
  on public.goal_tasks
  for insert
  to authenticated
  with check (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

drop policy if exists "goal tasks admin update" on public.goal_tasks;
create policy "goal tasks admin update"
  on public.goal_tasks
  for update
  to authenticated
  using (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e')
  with check (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

drop policy if exists "goal tasks admin delete" on public.goal_tasks;
create policy "goal tasks admin delete"
  on public.goal_tasks
  for delete
  to authenticated
  using (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

-- ---------- antiblack_tasks ----------
drop policy if exists "antiblack admin insert" on public.antiblack_tasks;
create policy "antiblack admin insert"
  on public.antiblack_tasks
  for insert
  to authenticated
  with check (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

drop policy if exists "antiblack admin update" on public.antiblack_tasks;
create policy "antiblack admin update"
  on public.antiblack_tasks
  for update
  to authenticated
  using (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e')
  with check (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

drop policy if exists "antiblack admin delete" on public.antiblack_tasks;
create policy "antiblack admin delete"
  on public.antiblack_tasks
  for delete
  to authenticated
  using (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

-- ---------- storage.objects（仅 antiblack-images 桶） ----------
drop policy if exists "antiblack images admin insert" on storage.objects;
create policy "antiblack images admin insert"
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'antiblack-images' and auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

drop policy if exists "antiblack images admin update" on storage.objects;
create policy "antiblack images admin update"
  on storage.objects
  for update
  to authenticated
  using (bucket_id = 'antiblack-images' and auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e')
  with check (bucket_id = 'antiblack-images' and auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

drop policy if exists "antiblack images admin delete" on storage.objects;
create policy "antiblack images admin delete"
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'antiblack-images' and auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

-- 公开读取策略保持不变：访客仍可查看任务与反黑列表、读取配图。
