# 反黑页 Supabase 配置

反黑页的公开列表优先读 Supabase 表 `antiblack_tasks`；未配置或请求失败时，自动回退读取同目录的 `antiblack.json`。管理员通道用 Supabase Auth 邮箱密码登录，登录后才能上传条目。

## 一次性配置步骤

1. 在 [supabase.com](https://supabase.com/) 新建项目，等待数据库就绪。
2. 打开 **SQL Editor**，把 `schema.sql` 全文粘贴执行（或直接执行 `migrations/20261209120000_antiblack_tasks.sql`）。它会建表并开启 RLS：所有人可读，只有已登录用户可增删改。脚本是幂等的，重复执行不会报错。
3. 打开 **Authentication → Users → Add user**，用邮箱和密码创建管理员账号。不要开启公开注册，页面也没有注册入口。
4. 打开 **Project Settings → API**，复制 **Project URL** 和 **anon public key**。
5. 把两个值填进站点根目录的 `supabase-config.js`：
   ```js
   window.SUPABASE_URL = 'https://xxxx.supabase.co';
   window.SUPABASE_ANON_KEY = 'eyJ...';
   ```
6. 重新发布站点。打开反黑页 → 管理员通道，用第 3 步创建的邮箱密码登录，即可看到上传表单。

## Supabase GitHub Integration（可选）

若后台已连接本仓库：Working directory 填 `.`（`supabase/` 在仓库根目录），Production branch 填 `main`。集成只自动执行 `supabase/migrations/` 下的文件；`schema.sql` 仅作手动执行与查阅用，两者内容保持一致。建表与策略均幂等，首次同步不会和手动执行过的 SQL 冲突。

## 注意

- `anon` key 是前端公开密钥，可以出现在网页里；**不要**把 `service_role` key 填进来，也不要提交到仓库。
- 未填 URL/key 时，页面会显示「未配置 Supabase」，列表只读 `antiblack.json`，不会伪造上传成功。
- 上传成功后列表会重新从 Supabase 拉取；失败会显示对应 HTTP 错误，不写本地假数据。
- 时间字段写入表的 `created_at`；表单留空时使用数据库默认时间 `now()`。
- `schema.sql` 是幂等的，可重复执行（每条策略都先 `drop policy if exists` 再创建）。若在 SQL Editor 遇到 `42710: policy "public read" for table "antiblack_tasks" already exists`，说明表和策略此前已建过、属于重复执行，可忽略，或改用本目录的幂等版重跑。
- 若页面显示「读取失败」且接口返回 `42501 permission denied for table antiblack_tasks`，说明表级权限未授予：执行 `schema.sql` 末尾的两条 `grant`（或重跑幂等版 `schema.sql`）即可；RLS 策略只控制行访问，不授予表权限。
