/**
 * 单一配置入口（部署前只需填写 SUPABASE_ANON_KEY）
 *
 * 注意：
 * - 切勿在此处填写 service_role secret key！
 * - SUPABASE_ANON_KEY 为前端公开密钥，安全性由 Supabase PostgreSQL RLS 策略严格保障。
 * - 当 SUPABASE_ANON_KEY 为空字符串时，系统将自动进入透明的 Setup / Preview 提示状态。
 */

export const CONFIG = Object.freeze({
  APP_NAME: '论文分享评分系统',
  APP_VERSION: '2.1.0',

  // 已预填您的 Supabase 项目地址（公开 URL，非密钥）
  SUPABASE_URL: 'https://gkyzeasbtasilsqvfkyv.supabase.co',
  // 请在 Supabase 控制台 → Project Settings → API → anon public key 复制后粘贴到下方引号内
  SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImdreXplYXNidGFzaWxzcXZma3l2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTgxMTgwNDUsImV4cCI6MjExMzY5NDA0NX0.ppIhrh1oqSOOihSy6CU5k462hTMQ_-pnidrGusqgvLU',

  // 业务默认参数
  DEFAULT_MIN_REVEAL_COUNT: 3,
  MIN_FEEDBACK_CHARS: 8,
  MIN_SUGGESTION_CHARS: 6,
  POLL_INTERVAL_MS: 10000,
  STORAGE_PREFIX: 'paper_review_pro_v2_',
  SANDBOX_STORAGE_KEY: 'paper_review_pro_v2_sandbox_state',
  SESSION_STORAGE_KEY: 'paper_review_pro_v2_auth_session',
  DRAFT_STORAGE_PREFIX: 'paper_review_pro_v2_draft_',

  // 隐私声明（与前端提示和 README 保持一致）
  PRIVACY_NOTICE:
    '本系统采用「对主讲人及其他成员匿名，对组长实名核对」模式；导出的主讲人反馈单会自动打乱顺序并移除姓名、时间与提交序号。'
});

/**
 * 判断是否已配置真实的 Supabase 后端
 * @returns {boolean}
 */
export function isSupabaseConfigured() {
  const url = String(CONFIG.SUPABASE_URL || '').trim();
  const key = String(CONFIG.SUPABASE_ANON_KEY || '').trim();
  if (!url || !key) return false;
  if (!/^https?:\/\/.+/i.test(url)) return false;
  if (url.includes('YOUR_PROJECT') || key.includes('YOUR_ANON_KEY')) return false;
  return true;
}

/**
 * 获取标准化（无尾部斜杠）的 Supabase URL
 * @returns {string}
 */
export function getNormalizedSupabaseUrl() {
  return String(CONFIG.SUPABASE_URL || '').trim().replace(/\/+$/, '');
}
