# 反黑页 / 任务管理 Supabase 配置

反黑页的公开列表优先读 Supabase 表 `antiblack_tasks`；未配置或请求失败时，自动回退读取同目录的 `antiblack.json`（由 GitHub Action 每 30 分钟从 Supabase 同步一次，见 `.github/workflows/antiblack-snapshot.yml`）。管理员通道用 Supabase Auth 邮箱密码登录，登录后才能发布、编辑、删除条目和上传配图。

任务区的「任务管理」也复用同一个管理员账号，数据写在 `goal_tasks` 表：公开访客只读，登录后可新增、修改、删除和上下架；填了开始 / 结束时间的任务会在时间窗外自动隐藏。外务任务不再在 `goals.json` 里写死，全部由 `goal_tasks` 表维护，新增任务按排序值排列；常规任务的固定项按权重 0 参与排序，新任务按填写的排序值插入，数字越小越靠前。

## 一次性配置步骤

1. 在 [supabase.com](https://supabase.com/) 新建项目，等待数据库就绪。
2. 打开 **SQL Editor**，把 `schema.sql` 全文粘贴执行（或依次执行 `migrations/` 下的文件）。它会建反黑表、任务表、开启 RLS（所有人可读，只有已登录用户可增删改），并创建 `image_url` 字段和公开存储桶 `antiblack-images`。脚本是幂等的，重复执行不会报错。任务管理对应 `migrations/20261210130000_goal_tasks.sql`。
3. 打开 **Authentication → Users → Add user**，用邮箱和密码创建管理员账号。不要开启公开注册，页面也没有注册入口。
4. 打开 **Project Settings → API**，复制 **Project URL** 和 **anon public key**。
5. 把两个值填进站点根目录的 `supabase-config.js`：
   ```js
   window.SUPABASE_URL = 'https://xxxx.supabase.co';
   window.SUPABASE_ANON_KEY = 'eyJ...';
   ```
6. 重新发布站点。打开反黑页 → 管理员通道，用第 3 步创建的邮箱密码登录，即可发布条目、上传配图，并在列表里编辑或删除自己的条目。

## Supabase GitHub Integration（可选）

若后台已连接本仓库：Working directory 填 `.`（`supabase/` 在仓库根目录），Production branch 填 `main`。集成只自动执行 `supabase/migrations/` 下的文件；`schema.sql` 仅作手动执行与查阅用，两者内容保持一致。建表与策略均幂等，首次同步不会和手动执行过的 SQL 冲突。

## 注意

- `anon` key 是前端公开密钥，可以出现在网页里；**不要**把 `service_role` key 填进来，也不要提交到仓库。
- 未填 URL/key 时，页面会显示「未配置 Supabase」，列表只读 `antiblack.json`，不会伪造上传成功。
- 上传成功后列表会重新从 Supabase 拉取；失败会显示对应 HTTP 错误，不写本地假数据。
- 时间字段写入表的 `created_at`；表单留空时使用数据库默认时间 `now()`。
- 配图存在公开桶 `antiblack-images` 里，单张上限 5MB，支持 JPG / PNG / WebP / GIF；条目表只存 `image_url`。若上传提示「图片存储未初始化」，说明配图 SQL 还没执行，跑一遍 `migrations/20261209160000_antiblack_images.sql` 即可。
- 访客列表每 60 秒自动刷新，切回页面时也会刷新；`antiblack.json` 由 `antiblack-snapshot` Action 每 30 分钟同步一次，作为 Supabase 访问失败时的兜底，最多滞后约 30 分钟。
- 列表里的「编辑 / 删除」只对已登录管理员显示；删除前会二次确认，删除不可恢复。
- `schema.sql` 是幂等的，可重复执行（每条策略都先 `drop policy if exists` 再创建）。若在 SQL Editor 遇到 `42710: policy "public read" for table "antiblack_tasks" already exists`，说明表和策略此前已建过、属于重复执行，可忽略，或改用本目录的幂等版重跑。
- 若页面显示「读取失败」且接口返回 `42501 permission denied for table antiblack_tasks`，说明表级权限未授予：执行 `schema.sql` 末尾的两条 `grant`（或重跑幂等版 `schema.sql`）即可；RLS 策略只控制行访问，不授予表权限。
