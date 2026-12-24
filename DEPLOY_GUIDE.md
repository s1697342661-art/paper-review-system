# 5 分钟保姆级上线部署指南（Supabase + GitHub + Vercel）

> **提示**：`js/config.js` 已预填您的 Supabase 项目地址 `https://gkyzeasbtasilsqvfkyv.supabase.co`（公开 URL，非密钥）。您只需粘贴自己的 **`anon public key`** 并按以下步骤配置数据库与回调地址即可正式上线。

---

## 第 1 步：执行数据库脚本与 RLS 策略（约 1 分钟）

1. 登录 [Supabase Dashboard](https://supabase.com/dashboard/project/gkyzeasbtasilsqvfkyv)。
2. 左侧进入 **SQL Editor** → **New query**。
3. 打开本项目的 `supabase/schema.sql`，**全选复制并完整粘贴**到编辑器，点击 **Run**。

---

## 第 2 步：在 SQL Editor 生成首个私密邀请码（安全默认，无公开默认码）

本系统**不再预置任何公开默认邀请码**。请在 SQL Editor 运行以下 SQL（把引号里的内容换成只有你自己知道的随机邀请码）：

```sql
insert into public.invite_codes (code, role, max_uses, note, active)
values ('把这里改成你的随机私密邀请码', 'member', 1, '首位组长注册用一次性邀请码', true);
```

---

## 第 3 步：填写 `js/config.js` 中的 `SUPABASE_ANON_KEY`

1. 在 Supabase 左侧点击 **Project Settings** → **API**。
2. 复制 **`anon` `public`** 密钥（形如 `eyJ...`）。
3. 粘贴到 `js/config.js` 的 `SUPABASE_ANON_KEY` 引号中：

```js
SUPABASE_URL: 'https://gkyzeasbtasilsqvfkyv.supabase.co',
SUPABASE_ANON_KEY: '粘贴你的 anon public key',
```

> **⚠️ 安全红线**：绝对不要填写 `service_role` secret key！前端仅允许使用 `anon public key`。

---

## 第 4 步：推送 GitHub、部署 Vercel 并配置 Auth 回调 URL（必做）

1. 将本项目推送到 GitHub，并在 [Vercel](https://vercel.com) 导入部署（**Framework Preset** 选 `Other`，无需 Build Command）。
2. 部署完成后，记录你的正式网址（例如 `https://paper-review-system-pro.vercel.app`）。
3. **配置密码找回回调地址（否则忘记密码邮件无法跳回设置新密码弹窗！）**：
   - 进入 Supabase Dashboard → **Authentication** → **URL Configuration**
   - **Site URL**：填入你的 Vercel 正式域名，例如 `https://paper-review-system-pro.vercel.app`
   - **Redirect URLs**：添加以下两条：
     - `https://paper-review-system-pro.vercel.app`
     - `https://paper-review-system-pro.vercel.app/**`
   - 点击 **Save** 保存。

---

## 第 5 步：注册并提权首位组长账号

1. 打开你的 Vercel 正式域名，切换到 **「邀请码注册」**，使用第 2 步生成的私密邀请码完成注册。
2. 回到 Supabase **SQL Editor** 执行提权语句：

```sql
update public.profiles
set role = 'leader'
where id = (
  select id from auth.users where email = '你的组长邮箱@example.com'
);
```

3. 刷新页面即可看到 **「组长」** 身份与 **「场次与治理」** 面板。随后即可在管理后台生成仅供课题组成员使用的邀请码并创建分享场次。

---

## 常见问题排查（FAQ）

- **Q：忘记密码点开邮件链接后没弹出「设置新密码」弹窗？**
  A：请检查 Supabase **Authentication → URL Configuration** 是否已将你的 Vercel 域名填入 `Site URL` 与 `Redirect URLs`。
- **Q：创建场次时提示必须绑定主讲人账号？**
  A：为彻底堵住“未绑定账号导致主讲人可自评”的漏洞，数据库与前端均强制要求 `speaker_user_id NOT NULL`。请先让主讲人完成邀请码注册后再绑定。
- **Q：已有人提交评分后，能否修改权重、主讲人或应评名单？**
  A：不能。PostgreSQL 触发器 `prevent_governance_change_after_ratings` 会在首份评分写入后自动锁定上述三项字段。
- **Q：如何备份和恢复云端生产数据？**
  A：管理面板的 JSON 导出仅用于本地归档与沙盒体验恢复（不含 `profiles` / `audit_logs` / `auth.users`）。云端完整备份与恢复请使用 Supabase Dashboard → Database Backups 或 SQL Editor。

## 交付给实验室/评审的操作清单

1. **交接所有权（日常无需再进 SQL Editor）**
   - 将 GitHub 仓库（含 GitHub Pages 部署权限）与 Supabase 项目成员权限移交给接收方负责人（在 Supabase → *Organization Settings / Team* 添加管理员邮箱）。
   - **重要**：更新 GitHub 仓库文件时，**切勿覆盖**线上已填好 `SUPABASE_URL` 与 `SUPABASE_ANON_KEY` 的 `js/config.js`。
2. **在后台界面创建组长/组员邀请码**
   - 使用组长账号从 **`组长登录`** 进入 → **「场次与治理」** → **「邀请码管理」** → **「+ 生成邀请码」**。
   - **组员邀请码**（默认 `50` 次）：可发课题组群供新成员注册。
   - **组长邀请码**（默认 `1` 次）：**仅限私发给管理员，切勿发大群**；支持一键复制和随时停用。
3. **在后台界面调整成员角色**
   - 在 **「场次与治理」** → **「成员与权限」** 列表中，直接点击其他成员右侧的 **「设为组长」 / 「设为组员」**。系统禁止组长自行降级以防误锁后台，且所有变更会自动写入 `audit_logs`。
4. **给评审/测试老师提供测试账号（安全规范）**
   - **不要**在代码、README 或公开文档中硬编码任何账号密码。
   - 推荐方式：在后台分别生成 1 个一次性组长邀请码（`max_uses = 1`）和 1 个组员邀请码（`max_uses = 1~3`），私发给评审自行注册体验；或在评审前创建临时账号并私信交付，评审结束后在 **「成员与权限」** 中降级/停用邀请码。
