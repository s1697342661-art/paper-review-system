# 论文分享评分系统 · Paper Review System Pro

面向高校课题组的**生产级、零构建、无外部 CDN 依赖**论文分享评分系统（Vanilla ES Modules + Supabase Auth & PostgreSQL RLS + Vercel 静态托管）。

> 本项目已完成两轮资深代码审查的系统性整改：从纯本地原型升级为具备**真实后端鉴权、完整密码找回链路、数据库级治理锁、封闭邀请制注册、脱敏打乱反馈 RPC、投屏实时轮询与单元测试**的可上线系统。

## 目录结构

```
paper-review-system-pro/
├── index.html          # 语义化 HTML 壳（零外部 CDN）
├── package.json        # 原生 ES Module 配置与 node --test / node --check 脚本
├── vercel.json         # Vercel 静态 SPA 重写 + 兼容内联样式与 Supabase 的 CSP 响应头
├── README.md           # 架构说明、安全模型与两轮审查整改对照
├── DEPLOY_GUIDE.md     # 5 分钟保姆级上线指南（含 Auth 重定向 URL 与私密邀请码初始化）
├── css/
│   └── styles.css      # 现代学术风格响应式样式（微信 ~390px + 桌面 1280px+）
├── js/
│   ├── config.js       # 单一配置入口（已预填您的 SUPABASE_URL，填入 ANON_KEY 即可启用）
│   ├── supabase.js     # 原生 fetch Supabase Auth + PostgREST 客户端（含 JWT 刷新与 recovery 更新密码）
│   ├── stats.js        # 纯函数统计、校验、脱敏与备份结构校验引擎
│   ├── charts.js       # 纯 SVG 雷达图、分布柱状图、标准差区间条与加权关注影响图
│   ├── qr.js           # 原生离线 ISO/IEC 18004 二维码编码器（微信可直接扫码）
│   ├── csv.js          # RFC-4180 CSV + UTF-8 BOM + 公式注入中和
│   └── app.js          # 应用状态机、RBAC 路由、无障碍弹窗、密码找回弹窗、10s 自动轮询、草稿保留
├── supabase/
│   └── schema.sql      # 完整 PostgreSQL 表结构、治理锁触发器、RLS 策略、邀请码、审计日志、脱敏 RPC
└── tests/
    └── stats.test.mjs  # Node.js 原生单元测试（node --test）
```

## 安全与隐私模型

系统采用 **「对主讲人及其他成员匿名，对组长实名核对」** 模式：

1. **封闭邀请制注册（无公开默认邀请码）**：`schema.sql` 不再预置任何公开默认邀请码。组长通过 SQL Editor 或管理后台生成私密邀请码后分发给成员。注册触发器 `handle_new_user()` 原子校验并递增 `used_count`。
2. **完整密码找回闭环**：无硬编码默认账号，也无管理员重置为固定弱密码的入口。忘记密码通过 `POST /auth/v1/recover` 发送一次性邮件链接，用户跳回站点后前端解析 `#access_token=...&type=recovery`，弹出「设置新密码」弹窗并调用 `PUT /auth/v1/user` 更新密码。
3. **PostgreSQL RLS 与治理锁触发器**：
   - `profiles`：普通成员仅可查看/修改自身姓名与学号；触发器硬拦截自我提权为 `leader`。
   - `sessions`：**强制绑定 `speaker_user_id NOT NULL`**，杜绝“不绑定账号导致主讲人可自评”的漏洞；一旦收到至少 1 条评分，`prevent_governance_change_after_ratings()` 同时锁定 **`weights`、`speaker_user_id`、`expected_voter_ids`**。
   - `ratings`：仅 `auth.uid() = user_id OR is_leader()` 可读取；写入/更新强制校验 `status = 'collecting'`、`speaker_user_id IS DISTINCT FROM auth.uid()` 以及 **应评名单权限 `(cardinality(s.expected_voter_ids) = 0 OR auth.uid() = ANY(s.expected_voter_ids))`**，并强制 `suggestions` >= 6 个有效字符。
   - `get_blinded_feedback(p_session_id)`：SECURITY DEFINER RPC，仅返回打乱顺序且移除姓名、`user_id`、精确时间与 `#N` 顺序号的脱敏内容。
   - `audit_logs`：仅组长可读，记录场次截止、邀请码操作与数据导出等关键动作。
4. **JSON 导出诚实边界**：管理面板的 JSON 导出用于**本地归档与本地沙盒恢复**；云端生产数据库的完整备份与灾难恢复请使用 **Supabase Dashboard Backups / SQL Editor**（导出 JSON 不含 `profiles`、`auth.users`、`audit_logs`）。
5. **诚实测试范围**：`tests/stats.test.mjs` 覆盖纯函数统计、校验守卫、脱敏、CSV 防注入与离线二维码矩阵；真实 Auth、RLS 与邮箱找回仍需在部署后通过实际账号走查验证。

## 本地运行与测试

```bash
# 1. 语法检查
npm run check

# 2. 运行单元测试
npm test

# 3. 本地静态预览
python3 -m http.server 8080
```

上线部署与 Supabase Auth 回调配置请阅读 [DEPLOY_GUIDE.md](./DEPLOY_GUIDE.md)。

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
