-- 满月陪耀文 · 按期目标写入权限收口到管理员 UID
-- 在 Supabase SQL Editor 中执行；幂等，可重复执行。
--
-- 背景：20261211130000_goal_targets.sql 的写策略只判断 auth.role() = 'authenticated'，
-- 而项目允许自助注册；任何注册用户都能改目标值。这里与 20261210160000_admin_uid_rls.sql
-- 一致，把 insert / update / delete 收敛到唯一管理员 UID。
-- 若以后更换管理员账号，替换下面的 UID 后重新执行即可。

-- 管理员 UID
-- 3a0f9ab5-6502-4163-b169-ff638093aa1e

drop policy if exists "goal targets admin insert" on public.goal_targets;
create policy "goal targets admin insert"
  on public.goal_targets
  for insert
  to authenticated
  with check (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

drop policy if exists "goal targets admin update" on public.goal_targets;
create policy "goal targets admin update"
  on public.goal_targets
  for update
  to authenticated
  using (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e')
  with check (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');

drop policy if exists "goal targets admin delete" on public.goal_targets;
create policy "goal targets admin delete"
  on public.goal_targets
  for delete
  to authenticated
  using (auth.uid() = '3a0f9ab5-6502-4163-b169-ff638093aa1e');
