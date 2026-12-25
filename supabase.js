/**
 * 真实 Supabase Auth + PostgREST fetch 客户端
 * - 零重型 SDK 依赖，直接调用 Supabase 官方 REST 接口
 * - 真实 JWT 登录、注册、自动刷新、退出、邮箱密码重置与新密码更新
 * - 生产模式下零假数据 Mock；所有网络/权限/业务错误原样抛出为可读错误对象
 */

import { CONFIG, getNormalizedSupabaseUrl, isSupabaseConfigured } from './config.js';

export class SupabaseError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, code?: string, details?: string, hint?: string }} [meta]
   */
  constructor(message, meta = {}) {
    super(message);
    this.name = 'SupabaseError';
    this.status = meta.status ?? 0;
    this.code = meta.code ?? '';
    this.details = meta.details ?? '';
    this.hint = meta.hint ?? '';
  }
}

async function safeParseJson(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

function extractErrorMessage(body, status) {
  const raw =
    body?.msg ||
    body?.error_description ||
    body?.message ||
    body?.error ||
    `请求失败（HTTP ${status}）`;

  const lower = String(raw).toLowerCase();
  if (lower.includes('invalid login credentials')) return '邮箱或密码不正确';
  if (lower.includes('email not confirmed')) return '邮箱尚未验证，请先前往收件箱点击确认链接';
  if (lower.includes('user already registered')) return '该邮箱已注册，请直接登录';
  if (status === 429 || lower.includes('rate limit') || lower.includes('over_email_send_rate_limit')) {
    return '邮件发送或请求过于频繁（HTTP 429，已达 Supabase 频率上限），请稍后重试';
  }
  if (lower.includes('database error saving new user')) {
    return '邀请码校验未通过或账号创建失败：请核对邀请码是否正确/未停用/未用完，且姓名不少于 2 字';
  }
  if (lower.includes('password should be at least') || lower.includes('weak password')) {
    return '密码长度或强度不足（至少 8 位字符）';
  }
  if (lower.includes('unable to validate email') || lower.includes('invalid email')) {
    return '邮箱格式不正确，请重新输入';
  }
  if (lower.includes('invite_code') || lower.includes('邀请码')) return String(raw);
  if (lower.includes('prevent_governance_change') || lower.includes('prevent_weight_change') || lower.includes('weights are locked')) {
    return '该场次已有评分记录，权重、主讲人与应评名单均已锁定不可修改';
  }
  if (lower.includes('row-level security')) {
    return `权限不足或当前状态不允许此操作（RLS 已拦截：${String(raw)}）`;
  }
  if (status === 403) {
    return `权限不足（HTTP 403）：${String(raw)}`;
  }
  if (status === 401) {
    return '登录态已过期，请重新登录';
  }
  return String(raw);
}

function readStoredSession() {
  try {
    const raw = localStorage.getItem(CONFIG.SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.access_token) return null;
    return parsed;
  } catch (err) {
    throw new SupabaseError(`无法读取本地登录态：${err.message}`, { code: 'STORAGE_READ_ERROR' });
  }
}

function writeStoredSession(session) {
  try {
    if (!session) {
      localStorage.removeItem(CONFIG.SESSION_STORAGE_KEY);
      return;
    }
    const expiresAt =
      session.expires_at ??
      (session.expires_in ? Math.floor(Date.now() / 1000) + Number(session.expires_in) : null);
    localStorage.setItem(
      CONFIG.SESSION_STORAGE_KEY,
      JSON.stringify({ ...session, expires_at: expiresAt })
    );
  } catch (err) {
    throw new SupabaseError(`无法保存本地登录态（浏览器存储可能已满或被禁用）：${err.message}`, {
      code: 'STORAGE_WRITE_ERROR'
    });
  }
}

let cachedSession = null;
let refreshPromise = null;

function ensureConfigured() {
  if (!isSupabaseConfigured()) {
    throw new SupabaseError(
      '尚未填写 SUPABASE_ANON_KEY，请编辑 js/config.js 或点击「查看部署指南」。',
      { code: 'NOT_CONFIGURED' }
    );
  }
}

function getBaseHeaders(accessToken = null, extra = {}) {
  const headers = {
    apikey: CONFIG.SUPABASE_ANON_KEY.trim(),
    'Content-Type': 'application/json',
    ...extra
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  return headers;
}

async function getValidAccessToken() {
  ensureConfigured();
  if (!cachedSession) {
    cachedSession = readStoredSession();
  }
  if (!cachedSession) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  const exp = Number(cachedSession.expires_at || 0);
  if (exp && exp - nowSec > 60) {
    return cachedSession.access_token;
  }

  if (!cachedSession.refresh_token) {
    return cachedSession.access_token;
  }

  if (!refreshPromise) {
    refreshPromise = refreshSession(cachedSession.refresh_token).finally(() => {
      refreshPromise = null;
    });
  }
  const refreshed = await refreshPromise;
  return refreshed?.access_token || null;
}

async function request(path, options = {}) {
  ensureConfigured();
  const {
    method = 'GET',
    body = undefined,
    auth = true,
    headers = {},
    retryOn401 = true
  } = options;

  const baseUrl = getNormalizedSupabaseUrl();
  const token = auth ? await getValidAccessToken() : null;

  let response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: getBaseHeaders(token, headers),
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
  } catch (err) {
    throw new SupabaseError(`网络请求失败，请检查网络连接或 Supabase 项目地址：${err.message}`, {
      code: 'NETWORK_ERROR'
    });
  }

  if (response.status === 401 && auth && retryOn401 && cachedSession?.refresh_token) {
    try {
      const refreshed = await refreshSession(cachedSession.refresh_token);
      if (refreshed?.access_token) {
        return request(path, { ...options, retryOn401: false });
      }
    } catch {
      clearSession();
    }
  }

  const parsed = await safeParseJson(response);
  if (!response.ok) {
    throw new SupabaseError(extractErrorMessage(parsed, response.status), {
      status: response.status,
      code: parsed?.code || '',
      details: parsed?.details || '',
      hint: parsed?.hint || ''
    });
  }
  return parsed;
}

export function clearSession() {
  cachedSession = null;
  writeStoredSession(null);
}

export function getStoredSession() {
  if (!cachedSession) {
    cachedSession = readStoredSession();
  }
  return cachedSession;
}

export async function refreshSession(refreshToken) {
  ensureConfigured();
  const baseUrl = getNormalizedSupabaseUrl();
  const response = await fetch(`${baseUrl}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: getBaseHeaders(null),
    body: JSON.stringify({ refresh_token: refreshToken })
  });
  const parsed = await safeParseJson(response);
  if (!response.ok) {
    clearSession();
    throw new SupabaseError(extractErrorMessage(parsed, response.status), {
      status: response.status,
      code: 'REFRESH_FAILED'
    });
  }
  cachedSession = parsed;
  writeStoredSession(parsed);
  return parsed;
}

// ============================================================================
// Auth API (/auth/v1/*)
// ============================================================================

export const auth = {
  async signUp({ email, password, fullName, studentNo = '', inviteCode, redirectTo = '' }) {
    const cleanCode = String(inviteCode || '').trim().toUpperCase();
    const cleanName = String(fullName || '').trim();
    if (!cleanCode) {
      throw new SupabaseError('请填写组长发放的邀请码', { code: 'INVITE_REQUIRED' });
    }
    if (cleanName.length < 2) {
      throw new SupabaseError('请填写真实姓名（至少 2 个字符）', { code: 'NAME_REQUIRED' });
    }

    const qs = redirectTo ? `?redirect_to=${encodeURIComponent(redirectTo)}` : '';
    const res = await request(`/auth/v1/signup${qs}`, {
      method: 'POST',
      auth: false,
      body: {
        email: String(email || '').trim().toLowerCase(),
        password,
        data: {
          full_name: cleanName,
          student_no: String(studentNo || '').trim(),
          invite_code: cleanCode
        }
      }
    });

    const sessionObj = res?.access_token
      ? res
      : res?.session?.access_token
        ? { ...res.session, user: res.session.user || res.user }
        : null;
    if (sessionObj) {
      cachedSession = sessionObj;
      writeStoredSession(sessionObj);
    }
    return res;
  },

  async signIn({ email, password }) {
    const res = await request('/auth/v1/token?grant_type=password', {
      method: 'POST',
      auth: false,
      body: {
        email: String(email || '').trim().toLowerCase(),
        password
      }
    });
    if (res?.access_token) {
      cachedSession = res;
      writeStoredSession(res);
    }
    return res;
  },

  async signOut() {
    try {
      await request('/auth/v1/logout', { method: 'POST', auth: true });
    } finally {
      clearSession();
    }
  },

  async getUser() {
    const token = await getValidAccessToken();
    if (!token) return null;
    return request('/auth/v1/user', { method: 'GET', auth: true });
  },

  /**
   * 发送自助密码重置邮件（需在 Supabase Auth URL Configuration 配置 Site URL / Redirect URLs）
   */
  async resetPassword(email, redirectTo = '') {
    const qs = redirectTo ? `?redirect_to=${encodeURIComponent(redirectTo)}` : '';
    return request(`/auth/v1/recover${qs}`, {
      method: 'POST',
      auth: false,
      body: { email: String(email || '').trim().toLowerCase() }
    });
  },

  /**
   * 使用邮件链接携带的 recovery access_token 更新为新密码（PUT /auth/v1/user）
   */
  async updatePassword(newPassword, recoveryAccessToken) {
    ensureConfigured();
    if (!recoveryAccessToken) {
      throw new SupabaseError('重置令牌缺失或已过期，请重新发送密码重置邮件', {
        code: 'RECOVERY_TOKEN_MISSING'
      });
    }
    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      throw new SupabaseError('新密码长度至少需要 8 位字符', {
        code: 'WEAK_PASSWORD'
      });
    }
    const baseUrl = getNormalizedSupabaseUrl();
    let response;
    try {
      response = await fetch(`${baseUrl}/auth/v1/user`, {
        method: 'PUT',
        headers: getBaseHeaders(recoveryAccessToken),
        body: JSON.stringify({ password: newPassword })
      });
    } catch (err) {
      throw new SupabaseError(`网络请求失败：${err.message}`, { code: 'NETWORK_ERROR' });
    }
    const parsed = await safeParseJson(response);
    if (!response.ok) {
      throw new SupabaseError(extractErrorMessage(parsed, response.status), {
        status: response.status,
        code: parsed?.code || 'UPDATE_PASSWORD_FAILED'
      });
    }
    return parsed;
  }
};

// ============================================================================
// PostgREST Data API (/rest/v1/*)
// ============================================================================

export const db = {
  // --- Profiles ---
  async getMyProfile(userId) {
    const rows = await request(
      `/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=id,full_name,student_no,role,status,created_at`
    );
    return Array.isArray(rows) ? rows[0] || null : null;
  },

  async listProfiles() {
    return request(
      '/rest/v1/profiles?select=id,full_name,student_no,role,status,created_at&order=created_at.asc'
    );
  },

  async updateMyProfile(userId, { fullName, studentNo }) {
    const rows = await request(`/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: {
        full_name: String(fullName || '').trim(),
        student_no: String(studentNo || '').trim()
      }
    });
    return Array.isArray(rows) ? rows[0] || null : null;
  },

  async updateUserRole(userId, role) {
    const rows = await request(`/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: { role }
    });
    return Array.isArray(rows) ? rows[0] || null : null;
  },

  async updateUserStatus(userId, status) {
    const rows = await request(`/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: { status }
    });
    return Array.isArray(rows) ? rows[0] || null : null;
  },

  // --- Sessions ---
  async listSessions() {
    return request(
      '/rest/v1/sessions?select=*&order=scheduled_at.desc.nullslast,created_at.desc'
    );
  },

  async createSession(payload) {
    const rows = await request('/rest/v1/sessions', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: payload
    });
    return Array.isArray(rows) ? rows[0] || null : null;
  },

  async updateSession(sessionId, patch) {
    const rows = await request(`/rest/v1/sessions?id=eq.${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: patch
    });
    return Array.isArray(rows) ? rows[0] || null : null;
  },

  async deleteSession(sessionId) {
    await request(`/rest/v1/sessions?id=eq.${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' }
    });
  },

  // --- Ratings ---
  async listRatingsForSession(sessionId) {
    return request(
      `/rest/v1/ratings?session_id=eq.${encodeURIComponent(sessionId)}&select=*&order=updated_at.desc`
    );
  },

  async listAllRatings() {
    return request('/rest/v1/ratings?select=*&order=updated_at.desc');
  },

  async upsertRating(payload) {
    const rows = await request('/rest/v1/ratings?on_conflict=session_id,user_id', {
      method: 'POST',
      headers: {
        Prefer: 'resolution=merge-duplicates,return=representation'
      },
      body: payload
    });
    return Array.isArray(rows) ? rows[0] || null : null;
  },

  // --- Blinded Feedback RPC ---
  async getBlindedFeedback(sessionId) {
    return request('/rest/v1/rpc/get_blinded_feedback', {
      method: 'POST',
      body: { p_session_id: sessionId }
    });
  },

  // --- Invite Codes (Leader only) ---
  async listInviteCodes() {
    return request('/rest/v1/invite_codes?select=*&order=created_at.desc');
  },

  async createInviteCode(payload) {
    const rows = await request('/rest/v1/invite_codes', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: payload
    });
    return Array.isArray(rows) ? rows[0] || null : null;
  },

  async updateInviteCode(code, patch) {
    const rows = await request(`/rest/v1/invite_codes?code=eq.${encodeURIComponent(code)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: patch
    });
    return Array.isArray(rows) ? rows[0] || null : null;
  },

  // --- Papers & Storage (Private bucket: papers) ---
  async listPapers() {
    return request('/rest/v1/papers?select=*&order=created_at.desc');
  },

  async uploadPaperFile(file, userId) {
    ensureConfigured();
    validatePaperFile(file);
    if (!userId) {
      throw new SupabaseError('缺少上传者身份信息，请重新登录', { code: 'USER_REQUIRED' });
    }
    const token = await getValidAccessToken();
    const baseUrl = getNormalizedSupabaseUrl();
    const filePath = `${userId}/${makeUuid()}.pdf`;

    let response;
    try {
      response = await fetch(`${baseUrl}/storage/v1/object/papers/${encodeStoragePath(filePath)}`, {
        method: 'POST',
        headers: {
          apikey: CONFIG.SUPABASE_ANON_KEY.trim(),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          'Content-Type': 'application/pdf',
          'x-upsert': 'false'
        },
        body: file
      });
    } catch (err) {
      throw new SupabaseError(`上传 PDF 失败，请检查网络连接：${err.message}`, {
        code: 'STORAGE_UPLOAD_ERROR'
      });
    }

    const parsed = await safeParseJson(response);
    if (!response.ok) {
      throw new SupabaseError(extractErrorMessage(parsed, response.status), {
        status: response.status,
        code: parsed?.code || 'STORAGE_UPLOAD_FAILED'
      });
    }
    return filePath;
  },

  async createPaperRecord(payload) {
    const rows = await request('/rest/v1/papers', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: payload
    });
    return Array.isArray(rows) ? rows[0] || null : null;
  },

  async updatePaperSession(paperId, sessionId) {
    const rows = await request(`/rest/v1/papers?id=eq.${encodeURIComponent(paperId)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: { session_id: sessionId || null }
    });
    return Array.isArray(rows) ? rows[0] || null : null;
  },

  async deletePaper(paperId, filePath) {
    ensureConfigured();
    const token = await getValidAccessToken();
    const baseUrl = getNormalizedSupabaseUrl();
    if (filePath) {
      const storageRes = await fetch(
        `${baseUrl}/storage/v1/object/papers/${encodeStoragePath(filePath)}`,
        {
          method: 'DELETE',
          headers: {
            apikey: CONFIG.SUPABASE_ANON_KEY.trim(),
            ...(token ? { Authorization: `Bearer ${token}` } : {})
          }
        }
      );
      if (!storageRes.ok && storageRes.status !== 404) {
        const parsed = await safeParseJson(storageRes);
        throw new SupabaseError(extractErrorMessage(parsed, storageRes.status), {
          status: storageRes.status,
          code: 'STORAGE_DELETE_FAILED'
        });
      }
    }
    await request(`/rest/v1/papers?id=eq.${encodeURIComponent(paperId)}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' }
    });
  },

  async createSignedPaperUrl(filePath, expiresIn = 300) {
    const data = await request(`/storage/v1/object/sign/papers/${encodeStoragePath(filePath)}`, {
      method: 'POST',
      body: { expiresIn }
    });
    const signedPath = data?.signedURL || data?.signedUrl || '';
    if (!signedPath) {
      throw new SupabaseError('未能获取 PDF 临时访问链接，请确认 Storage 策略已配置', {
        code: 'SIGNED_URL_MISSING'
      });
    }
    if (/^https?:\/\//i.test(signedPath)) return signedPath;
    return `${getNormalizedSupabaseUrl()}/storage/v1${signedPath}`;
  },

  // --- Audit Logs (Leader SELECT) ---
  async listAuditLogs(limit = 50) {
    return request(
      `/rest/v1/audit_logs?select=*&order=created_at.desc&limit=${encodeURIComponent(limit)}`
    );
  },

  async insertAuditLog(entry) {
    await request('/rest/v1/audit_logs', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: entry
    });
  }
};

// ============================================================================
// Paper Library & Supabase Storage Helpers (Private bucket: papers, max 20 MB)
// ============================================================================

export const MAX_PAPER_FILE_BYTES = 20 * 1024 * 1024; // 20 MB

/**
 * 客户端上传前校验 PDF 文件格式与大小
 * @param {File} file
 */
export function validatePaperFile(file) {
  if (!file) {
    throw new SupabaseError('请先选择一个 PDF 文件', { code: 'PAPER_FILE_REQUIRED' });
  }
  const name = String(file.name || '').toLowerCase();
  const mime = String(file.type || '').toLowerCase();
  if (!name.endsWith('.pdf') && mime !== 'application/pdf') {
    throw new SupabaseError('仅支持上传 PDF 文件（.pdf）', { code: 'INVALID_FILE_TYPE' });
  }
  if (mime && mime !== 'application/pdf') {
    throw new SupabaseError('文件 MIME 类型不是 application/pdf，请确认选择的是标准 PDF 文件', {
      code: 'INVALID_MIME_TYPE'
    });
  }
  if (!file.size || file.size <= 0) {
    throw new SupabaseError('所选文件为空，无法上传', { code: 'EMPTY_FILE' });
  }
  if (file.size > MAX_PAPER_FILE_BYTES) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    throw new SupabaseError(`文件大小 ${mb} MB 超过 20 MB 上限，请压缩后再上传`, {
      code: 'FILE_TOO_LARGE'
    });
  }
}

function makeUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function encodeStoragePath(filePath) {
  return String(filePath || '')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}
