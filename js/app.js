/**
 * Paper Review System Pro — 主应用控制器 (Vanilla ES Modules)
 *
 * 严格遵循代码审查整改项：
 * 1. 真实 Supabase Auth + PostgREST 后端（未配置时显示透明 Setup/Preview 提示）
 * 2. 无隐藏 leader/123456 后门密码；封闭邀请制注册 + 自助邮箱重置密码
 * 3. 评分初始全部为未选择 (null)，禁止默认 8 分；强制 >= 8 字建设性文字反馈
 * 4. 运行时严格校验截止状态、防自评、分数范围；失败时保留草稿并显示错误 Toast
 * 5. 完整 JSON 备份导出/校验恢复、RFC-4180 安全 CSV 导出、脱敏打乱主讲人反馈单
 * 6. 完整无障碍弹窗（role="dialog" / aria-modal / Esc / Focus Trap / Focus Return）
 */

import { CONFIG, isSupabaseConfigured } from './config.js';
import { auth, db, clearSession, getStoredSession, validatePaperFile } from './supabase.js';
import {
  DIMENSIONS,
  QUICK_TAGS,
  getDefaultWeights,
  createEmptyScores,
  validateWeights,
  validateRatingSubmission,
  computeSessionStats,
  computeHistoricalAverage,
  computeWeightedScore,
  countMeaningfulChars,
  buildBlindedFeedbackSheet,
  validateBackupSchema
} from './stats.js';
import {
  renderRadarChartSvg,
  renderDistributionChartSvg,
  renderStdDevBarsHtml,
  renderAttentionBarsHtml
} from './charts.js?v=5.0';
import { renderQrSvg } from './qr.js';
import { buildXlsxBytes, downloadXlsxFile, sanitizeFilenamePart, formatIsoDate } from './xlsx.js?v=25';

// ============================================================================
// 状态管理
// ============================================================================

const state = {
  mode: 'unconfigured', // 'supabase' | 'sandbox' | 'unconfigured'
  authTab: 'member-login', // 'member-login' | 'leader-login' | 'signup' | 'recover'
  view: 'rate', // 'rate' | 'analytics' | 'admin'
  user: null, // { id, email }
  profile: null, // { id, full_name, student_no, role }
  profiles: [], // leader only in supabase mode
  sessions: [],
  ratings: [], // leader sees all; member sees own in supabase mode
  inviteCodes: [],
  auditLogs: [],
  papers: [],
  activeSessionId: null,
  homeFilter: 'all',
  homeSelectedSessionId: null,
  homeSearch: '',
  draft: {
    sessionId: null,
    scores: createEmptyScores(),
    tags: [],
    strengths: '',
    suggestions: ''
  },
  submitting: false,
  loading: true,
  lastModalTrigger: null,
  pollTimer: null,
  qrModalSessionId: null,
  recoveryToken: null,
  editingSessionId: null,
  justSubmittedSessionId: null,
  pendingDeepLinkSessionId: new URLSearchParams(window.location.search).get('session') || null,
  adminDataLoaded: false,
  adminDataLoading: false
};

// ============================================================================
// 安全工具：HTML 转义、Toast、Storage 封装（绝不静默吞错）
// ============================================================================

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDateTime(iso) {
  if (!iso) return '未设置时间';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function isRemovedUser() {
  return state.profile?.status === 'removed';
}

function isLeader() {
  return state.profile?.role === 'leader' && !isRemovedUser();
}

function getActiveSession() {
  if (!state.sessions.length) return null;
  const found = state.sessions.find((s) => String(s.id) === String(state.activeSessionId));
  return found || state.sessions[0];
}

function isSessionSpeaker(session) {
  if (!session || !state.user) return false;
  return Boolean(session.speaker_user_id && String(session.speaker_user_id) === String(state.user.id));
}

function genId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `id-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

/**
 * 弹出可见 Toast（error / warn / success / info）
 */
function showToast(message, type = 'info', durationMs = null) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
  toast.innerHTML = `
    <span>${esc(message)}</span>
    <button type="button" class="toast-close" aria-label="关闭通知">×</button>
  `;
  const close = () => {
    if (toast.parentNode) toast.parentNode.removeChild(toast);
  };
  toast.querySelector('.toast-close').addEventListener('click', close);
  container.appendChild(toast);
  const resolvedDuration =
    durationMs !== null ? durationMs : type === 'error' ? 0 : 3500;
  if (resolvedDuration > 0) {
    setTimeout(close, resolvedDuration);
  }
}

function safeStorageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch (err) {
    showToast(`读取本地存储失败：${err.message}`, 'error');
    return null;
  }
}

function safeStorageSet(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (err) {
    showToast(`写入本地存储失败（存储空间可能已满）：${err.message}`, 'error');
    return false;
  }
}

function safeStorageRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch (err) {
    showToast(`清理本地存储失败：${err.message}`, 'error');
  }
}

// ============================================================================
// 草稿保存与恢复（提交失败时绝不丢失用户输入）
// ============================================================================

function getDraftKey(sessionId) {
  const uid = state.user?.id || 'anon';
  return `${CONFIG.DRAFT_STORAGE_PREFIX}${state.mode}_${uid}_${sessionId}`;
}

function saveDraft() {
  if (!state.draft.sessionId) return;
  safeStorageSet(getDraftKey(state.draft.sessionId), JSON.stringify(state.draft));
}

function loadDraftForSession(session) {
  if (!session) return;
  const existingRating = state.ratings.find(
    (r) =>
      String(r.session_id) === String(session.id) &&
      String(r.user_id) === String(state.user?.id || '')
  );

  // 优先恢复未提交草稿；若无草稿再回填已有评分；否则严格保持全 null（杜绝默认 8 分）
  const rawDraft = safeStorageGet(getDraftKey(session.id));
  if (rawDraft) {
    try {
      const parsed = JSON.parse(rawDraft);
      if (parsed && typeof parsed === 'object' && parsed.scores) {
        state.draft = {
          sessionId: session.id,
          scores: { ...createEmptyScores(), ...parsed.scores },
          tags: Array.isArray(parsed.tags) ? parsed.tags : [],
          strengths: String(parsed.strengths || ''),
          suggestions: String(parsed.suggestions || '')
        };
        return;
      }
    } catch (err) {
      showToast(`草稿解析失败，已重置表单：${err.message}`, 'warn');
    }
  }

  if (existingRating) {
    state.draft = {
      sessionId: session.id,
      scores: { ...createEmptyScores(), ...existingRating.scores },
      tags: Array.isArray(existingRating.tags) ? [...existingRating.tags] : [],
      strengths: String(existingRating.strengths || ''),
      suggestions: String(existingRating.suggestions || '')
    };
  } else {
    state.draft = {
      sessionId: session.id,
      scores: createEmptyScores(),
      tags: [],
      strengths: '',
      suggestions: ''
    };
  }
}

function clearDraft(sessionId) {
  if (!sessionId) return;
  safeStorageRemove(getDraftKey(sessionId));
}

// ============================================================================
// 仅本地体验（无云端）沙盒数据初始化 —— 与生产模式严格隔离
// ============================================================================

function createInitialSandboxData() {
  const leaderId = 'sandbox-leader';
  const member1 = 'sandbox-member-1';
  const member2 = 'sandbox-member-2';
  const member3 = 'sandbox-member-3';
  const member4 = 'sandbox-member-4';
  const s1Id = 'sandbox-session-1';
  const s2Id = 'sandbox-session-2';

  return {
    profiles: [
      { id: leaderId, full_name: '组长（体验视角）', student_no: 'LAB001', role: 'leader', status: 'active', created_at: '2026-12-01T08:00:00Z' },
      { id: member1, full_name: '林思远', student_no: '202601', role: 'member', status: 'active', created_at: '2026-12-02T08:00:00Z' },
      { id: member2, full_name: '陈知微', student_no: '202602', role: 'member', status: 'active', created_at: '2026-12-02T08:05:00Z' },
      { id: member3, full_name: '周明哲', student_no: '202603', role: 'member', status: 'active', created_at: '2026-12-02T08:10:00Z' },
      { id: member4, full_name: '赵雨桐', student_no: '202604', role: 'member', status: 'active', created_at: '2026-12-02T08:15:00Z' }
    ],
    sessions: [
      {
        id: s2Id,
        title: 'Attention Is All You Need 精读与变体对比',
        speaker_name: '陈知微',
        speaker_user_id: member2,
        scheduled_at: '2026-12-24T19:00:00Z',
        venue: '理科楼 B402 / 腾讯会议',
        paper_url: 'https://arxiv.org/abs/1706.03762',
        status: 'collecting',
        min_reveal_count: 3,
        target_count: 4,
        weights: getDefaultWeights(),
        weights_locked: true,
        expected_voter_ids: [leaderId, member1, member3, member4],
        created_at: '2026-12-20T10:00:00Z'
      },
      {
        id: s1Id,
        title: 'Deep Residual Learning (ResNet) 复现汇报',
        speaker_name: '林思远',
        speaker_user_id: member1,
        scheduled_at: '2026-12-17T19:00:00Z',
        venue: '理科楼 B402',
        paper_url: 'https://arxiv.org/abs/1512.03385',
        status: 'closed',
        min_reveal_count: 3,
        target_count: 4,
        weights: getDefaultWeights(),
        weights_locked: true,
        expected_voter_ids: [leaderId, member2, member3, member4],
        created_at: '2026-12-10T10:00:00Z'
      }
    ],
    ratings: [
      {
        id: 'sr-1',
        session_id: s2Id,
        user_id: member1,
        scores: { topic_value: 9, method_depth: 8, logic_clarity: 8, slides_visual: 7, qa_performance: 7, critical_thinking: 6 },
        tags: ['动机清晰', '公式讲得透', '缺少局限分析'],
        strengths: 'Scaled Dot-Product 矩阵维度变化画得很清楚，听一遍就跟上了。',
        suggestions: '可以补充讨论为什么在极长序列下复杂度成为瓶颈，以及和 FlashAttention 的关系？',
        created_at: '2026-12-24T11:00:00Z',
        updated_at: '2026-12-24T11:00:00Z'
      },
      {
        id: 'sr-2',
        session_id: s2Id,
        user_id: member3,
        scores: { topic_value: 8, method_depth: 7, logic_clarity: 9, slides_visual: 8, qa_performance: 8, critical_thinking: 7 },
        tags: ['节奏把控好', '示意图很棒'],
        strengths: '整体叙事很流畅，把 RNN 难以并行的痛点讲得很透彻。',
        suggestions: '位置编码部分推导略快，建议增加一页直观波形对比图。',
        created_at: '2026-12-24T11:05:00Z',
        updated_at: '2026-12-24T11:05:00Z'
      },
      {
        id: 'sr-3',
        session_id: s1Id,
        user_id: member2,
        scores: { topic_value: 8, method_depth: 8, logic_clarity: 7, slides_visual: 7, qa_performance: 8, critical_thinking: 8 },
        tags: ['实验对比扎实', '批判性视角强'],
        strengths: '退化问题与过拟合的区别辨析得非常到位，复现曲线很扎实。',
        suggestions: '表格字号稍微有点小，后排同学看不太清误差棒数值。',
        created_at: '2026-12-17T12:00:00Z',
        updated_at: '2026-12-17T12:00:00Z'
      },
      {
        id: 'sr-4',
        session_id: s1Id,
        user_id: member4,
        scores: { topic_value: 9, method_depth: 7, logic_clarity: 8, slides_visual: 8, qa_performance: 7, critical_thinking: 7 },
        tags: ['动机清晰', '节奏偏快'],
        strengths: '残差连接的梯度流分析清晰易懂。',
        suggestions: 'BatchNorm 位置变体（Pre-LN vs Post-LN）能否在下周顺带对比一下？',
        created_at: '2026-12-17T12:08:00Z',
        updated_at: '2026-12-17T12:08:00Z'
      }
    ],
    inviteCodes: [
      { code: 'DEMO-2026', role: 'member', max_uses: 30, used_count: 4, expires_at: null, active: true, note: '示例邀请码', created_at: '2026-12-01T08:00:00Z' }
    ],
    auditLogs: [
      { id: 1, actor_id: leaderId, action: 'SANDBOX_INIT', target_type: 'system', target_id: 'local', detail: { note: '进入本地预览模式' }, created_at: '2026-12-24T08:00:00Z' }
    ],
    papers: []
  };
}

function loadSandboxState() {
  const raw = safeStorageGet(CONFIG.SANDBOX_STORAGE_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.sessions) && Array.isArray(parsed.ratings)) {
        return parsed;
      }
    } catch (err) {
      showToast(`本地预览数据异常，已重新初始化：${err.message}`, 'warn');
    }
  }
  const initial = createInitialSandboxData();
  safeStorageSet(CONFIG.SANDBOX_STORAGE_KEY, JSON.stringify(initial));
  return initial;
}

function persistSandboxState() {
  const payload = {
    profiles: state.profiles,
    sessions: state.sessions,
    ratings: state.ratings,
    inviteCodes: state.inviteCodes,
    auditLogs: state.auditLogs,
    papers: state.papers
  };
  return safeStorageSet(CONFIG.SANDBOX_STORAGE_KEY, JSON.stringify(payload));
}

function enterSandboxMode(role = 'leader') {
  state.mode = 'sandbox';
  const data = loadSandboxState();
  state.profiles = data.profiles;
  state.sessions = data.sessions;
  state.ratings = data.ratings;
  state.inviteCodes = data.inviteCodes || [];
  state.auditLogs = data.auditLogs || [];
  state.papers = data.papers || [];

  const chosen =
    role === 'leader'
      ? state.profiles.find((p) => p.role === 'leader')
      : state.profiles.find((p) => p.id === 'sandbox-member-4') || state.profiles.find((p) => p.role === 'member');

  state.profile = chosen;
  state.user = { id: chosen.id, email: role === 'leader' ? 'leader-sandbox@local' : 'member-sandbox@local' };
  state.activeSessionId = state.sessions[0]?.id || null;
  state.view = 'rate';
  loadDraftForSession(getActiveSession());
  render();
  showToast('已进入本地预览模式，所有修改仅保存在当前浏览器', 'warn', 5000);
}

function exitSandboxMode() {
  state.mode = isSupabaseConfigured() ? 'supabase' : 'unconfigured';
  state.user = null;
  state.profile = null;
  state.profiles = [];
  state.sessions = [];
  state.ratings = [];
  state.inviteCodes = [];
  state.auditLogs = [];
  state.activeSessionId = null;
  render();
}

// ============================================================================
// 审计日志辅助
// ============================================================================

function getDeepLinkSessionId() {
  const raw =
    state.pendingDeepLinkSessionId ||
    new URLSearchParams(window.location.search).get('session') ||
    null;
  if (!raw) return null;
  const matched = state.sessions.find((s) => String(s.id) === String(raw));
  return matched ? matched.id : null;
}

function resolvePostLoginView(role) {
  const deepLinkId = getDeepLinkSessionId();
  if (deepLinkId) {
    state.activeSessionId = deepLinkId;
    state.pendingDeepLinkSessionId = null;
    loadDraftForSession(getActiveSession());
    return 'rate';
  }
  return 'home';
}

const _recentAuditKeys = new Map();
async function recordAudit(action, targetType, targetId, detail = {}) {
  const dedupKey = `${action}|${targetType}|${String(targetId || '')}`;
  const nowMs = Date.now();
  const lastMs = _recentAuditKeys.get(dedupKey) || 0;
  if (nowMs - lastMs < 1500) {
    return;
  }
  _recentAuditKeys.set(dedupKey, nowMs);
  if (state.mode === 'sandbox') {
    state.auditLogs.unshift({
      id: Date.now(),
      actor_id: state.user?.id || null,
      action,
      target_type: targetType,
      target_id: String(targetId || ''),
      detail,
      created_at: new Date().toISOString()
    });
    persistSandboxState();
    return;
  }
  if (state.mode === 'supabase' && isLeader()) {
    try {
      await db.insertAuditLog({
        actor_id: state.user.id,
        action,
        target_type: targetType,
        target_id: String(targetId || ''),
        detail
      });
    } catch (err) {
      showToast(`审计日志写入失败：${err.message}`, 'warn');
    }
  }
}

// ============================================================================
// 真实 Supabase 数据加载
// ============================================================================

async function ensureLeaderAdminData(options = {}) {
  const { force = false } = options;
  if (state.mode !== 'supabase' || !isLeader()) return true;
  if (state.adminDataLoading) return false;
  if (state.adminDataLoaded && !force) return true;

  state.adminDataLoading = true;
  try {
    const [profilesRes, invitesRes, auditsRes] = await Promise.allSettled([
      db.listProfiles(),
      db.listInviteCodes(),
      db.listAuditLogs(40)
    ]);
    if (profilesRes.status === 'fulfilled' && Array.isArray(profilesRes.value)) {
      state.profiles = profilesRes.value;
    }
    if (invitesRes.status === 'fulfilled' && Array.isArray(invitesRes.value)) {
      state.inviteCodes = invitesRes.value;
    }
    if (auditsRes.status === 'fulfilled' && Array.isArray(auditsRes.value)) {
      state.auditLogs = auditsRes.value;
    }
    state.adminDataLoaded = true;
    return true;
  } catch (err) {
    showToast(err.message || '加载治理数据失败', 'error', 6000);
    return false;
  } finally {
    state.adminDataLoading = false;
    if (state.view === 'admin' && isLeader()) {
      const main = document.getElementById('main-content');
      if (main) renderAdminView(main);
    }
  }
}

async function refreshSupabaseData(options = {}) {
  const { silent = false, includeAdmin = state.view === 'admin' } = options;
  if (!state.user) return false;
  try {
    // 核心首屏数据单轮并发拉取（替代原先 6 轮串行 await）
    const coreTasks = [
      db.getMyProfile(state.user.id),
      db.listSessions(),
      db.listAllRatings(),
      db.listPapers()
    ];
    const [profileRes, sessionsRes, ratingsRes, papersRes] = await Promise.allSettled(coreTasks);

    if (profileRes.status === 'rejected') {
      throw profileRes.reason;
    }
    const profile = profileRes.value;
    if (!profile) {
      throw new Error('未找到用户档案，请确认已通过有效邀请码完成注册并执行 supabase/schema.sql');
    }
    state.profile = profile;

    if (profile.status === 'removed') {
      state.profiles = [profile];
      state.sessions = [];
      state.ratings = [];
      state.inviteCodes = [];
      state.auditLogs = [];
      state.papers = [];
      state.adminDataLoaded = false;
      state.activeSessionId = null;
      return true;
    }

    if (sessionsRes.status === 'rejected') throw sessionsRes.reason;
    if (ratingsRes.status === 'rejected') throw ratingsRes.reason;

    state.sessions = Array.isArray(sessionsRes.value) ? sessionsRes.value : [];
    state.ratings = Array.isArray(ratingsRes.value) ? ratingsRes.value : [];
    state.papers =
      papersRes.status === 'fulfilled' && Array.isArray(papersRes.value) ? papersRes.value : [];

    if (profile.role === 'leader') {
      if (includeAdmin) {
        const [profiles, inviteCodes, auditLogs] = await Promise.all([
          db.listProfiles(),
          db.listInviteCodes(),
          db.listAuditLogs(40)
        ]);
        state.profiles = Array.isArray(profiles) ? profiles : [];
        state.inviteCodes = Array.isArray(inviteCodes) ? inviteCodes : [];
        state.auditLogs = Array.isArray(auditLogs) ? auditLogs : [];
        state.adminDataLoaded = true;
      } else {
        // 首屏仅并发拉取成员名单以保障统计分母与主讲人显示准确；邀请码与审计日志在进入「成员与系统」时懒加载
        try {
          const profiles = await db.listProfiles();
          state.profiles = Array.isArray(profiles) ? profiles : [profile];
        } catch {
          state.profiles = state.profiles.length > 0 ? state.profiles : [profile];
        }
      }
    } else {
      state.profiles = [profile];
      state.inviteCodes = [];
      state.auditLogs = [];
      state.adminDataLoaded = false;
    }

    if (!state.activeSessionId || !state.sessions.some((s) => s.id === state.activeSessionId)) {
      const urlSession = new URLSearchParams(window.location.search).get('session');
      const matched = urlSession && state.sessions.find((s) => s.id === urlSession);
      state.activeSessionId = matched ? matched.id : state.sessions[0]?.id || null;
    }

    loadDraftForSession(getActiveSession());
    return true;
  } catch (err) {
    if (!silent) showToast(err.message || '加载云端数据失败', 'error', 6500);
    return false;
  }
}

// ============================================================================
// 密码找回 Token 解析与实时轮询（组长统计页 / 投屏二维码弹窗每 10s 自动刷新）
// ============================================================================

function parseRecoveryFromUrl() {
  const hashStr = window.location.hash.startsWith('#')
    ? window.location.hash.slice(1)
    : window.location.hash;
  const hashParams = new URLSearchParams(hashStr);
  const queryParams = new URLSearchParams(window.location.search);

  const errorDesc = hashParams.get('error_description') || queryParams.get('error_description') || '';
  const errorCode = hashParams.get('error_code') || queryParams.get('error_code') || '';
  const type = hashParams.get('type') || queryParams.get('type') || '';
  const accessToken = hashParams.get('access_token') || queryParams.get('access_token') || '';
  if (type === 'recovery') {
    return { isRecovery: true, accessToken, errorDesc: '', errorCode: '' };
  }
  if (errorDesc || errorCode) {
    return { isRecovery: false, accessToken: '', errorDesc: decodeURIComponent(errorDesc.replace(/\+/g, ' ')), errorCode };
  }
  return { isRecovery: false, accessToken: '', errorDesc: '', errorCode: '' };
}

function clearRecoveryUrl() {
  const cleanUrl = `${window.location.origin}${window.location.pathname}`;
  window.history.replaceState({}, document.title, cleanUrl);
}

function toLocalDateTimeInput(iso) {
  let d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) {
    d = new Date();
    const mins = d.getMinutes();
    const nextHalf = mins < 30 ? 30 : 60;
    d.setMinutes(nextHalf, 0, 0);
  }
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function stopLivePolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function shouldPollNow() {
  if (state.mode !== 'supabase' || !state.user || document.hidden) return false;
  if (state.qrModalSessionId) return true;
  return state.view === 'analytics' && isLeader();
}

function syncLivePolling() {
  if (!shouldPollNow()) {
    stopLivePolling();
    return;
  }
  if (state.pollTimer) return;
  state.pollTimer = setInterval(async () => {
    if (!shouldPollNow()) {
      stopLivePolling();
      return;
    }
    const prevKey = `${state.ratings.length}:${state.sessions.map((s) => `${s.id}:${s.status}`).join(',')}`;
    await refreshSupabaseData({ silent: true });
    const nextKey = `${state.ratings.length}:${state.sessions.map((s) => `${s.id}:${s.status}`).join(',')}`;

    if (state.qrModalSessionId) {
      const s = state.sessions.find((x) => String(x.id) === String(state.qrModalSessionId));
      const countEl = document.getElementById('qr-live-count');
      const statusEl = document.getElementById('qr-live-status');
      if (s && countEl) {
        const sr = state.ratings.filter((r) => String(r.session_id) === String(s.id));
        const st = computeSessionStats(s, sr, { profileRoleById: getProfileRoleMap(), profiles: state.profiles });
        countEl.textContent = `${st.n} / ${st.expectedCount}`;
      }
      if (s && statusEl) {
        statusEl.textContent = s.status === 'collecting' ? '收集评分中' : '已截止';
      }
    } else if (state.view === 'analytics' && isLeader() && prevKey !== nextKey) {
      const main = document.getElementById('main-content');
      const session = getActiveSession();
      if (main && session) renderAnalyticsView(main, session);
    }
  }, CONFIG.POLL_INTERVAL_MS || 10000);
}

document.addEventListener('visibilitychange', () => {
  syncLivePolling();
});

function openResetPasswordModal(recoveryAccessToken) {
  openModal({
    title: '设置新密码',
    bodyHtml: `
      <form id="new-password-form">
        <div class="alert alert-info" style="font-size:13px;">
          已检测到密码重置链接。请为您的账号设置新密码（至少 8 位），保存后请使用新密码重新登录。
        </div>
        <div class="field">
          <label for="np-password">新密码 *</label>
          <input id="np-password" class="input" type="password" required minlength="8" autocomplete="new-password" placeholder="至少 8 位字符" />
        </div>
        <div class="field">
          <label for="np-confirm">确认新密码 *</label>
          <input id="np-confirm" class="input" type="password" required minlength="8" autocomplete="new-password" placeholder="再次输入新密码" />
        </div>
        <div class="toolbar-row" style="justify-content:flex-end;">
          <button type="button" class="btn" id="np-cancel-btn">取消</button>
          <button type="submit" class="btn btn-primary">确认更新密码</button>
        </div>
      </form>
    `,
    onMount(dialog) {
      dialog.querySelector('#np-cancel-btn')?.addEventListener('click', () => {
        clearRecoveryUrl();
        state.recoveryToken = null;
        closeModal();
      });
      dialog.querySelector('#new-password-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const pwd = dialog.querySelector('#np-password').value;
        const confirmPwd = dialog.querySelector('#np-confirm').value;
        if (pwd.length < 8) {
          showToast('新密码长度至少需要 8 位字符', 'error');
          return;
        }
        if (pwd !== confirmPwd) {
          showToast('两次输入的密码不一致', 'error');
          return;
        }
        const btn = e.target.querySelector('button[type="submit"]');
        btn.disabled = true;
        try {
          await auth.updatePassword(pwd, recoveryAccessToken);
          clearRecoveryUrl();
          clearSession();
          state.recoveryToken = null;
          state.user = null;
          state.profile = null;
          state.authTab = 'member-login';
          closeModal();
          render();
          showToast('密码已更新！请使用新密码登录系统', 'success', 6500);
        } catch (err) {
          showToast(err.message || '密码更新失败，请重新申请重置邮件', 'error', 6500);
        } finally {
          btn.disabled = false;
        }
      });
    }
  });
}

// ============================================================================
// 无障碍弹窗引擎（role="dialog", aria-modal, Esc, Focus Trap, Focus Return）
// ============================================================================

let activeKeydownHandler = null;

const EYE_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>';
const EYE_OFF_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>';

function attachPasswordToggles(container) {
  if (!container) return;
  container.querySelectorAll('input[type="password"]').forEach((input) => {
    if (input.parentElement?.classList.contains('password-wrap')) return;
    const wrap = document.createElement('div');
    wrap.className = 'password-wrap';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'password-toggle';
    btn.setAttribute('aria-label', '显示密码');
    btn.innerHTML = EYE_SVG;
    btn.addEventListener('click', () => {
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      btn.setAttribute('aria-label', showing ? '显示密码' : '隐藏密码');
      btn.innerHTML = showing ? EYE_SVG : EYE_OFF_SVG;
    });
    wrap.appendChild(btn);
  });
}

function openModal({ title, bodyHtml, wide = false, onMount = null }) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  state.lastModalTrigger = document.activeElement;

  root.classList.remove('hidden');
  root.setAttribute('aria-hidden', 'false');
  root.innerHTML = `
    <div class="modal-dialog ${wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-labelledby="modal-title-el">
      <div class="modal-header">
        <h3 class="modal-title" id="modal-title-el">${esc(title)}</h3>
        <button type="button" class="modal-close" data-modal-close aria-label="关闭弹窗">×</button>
      </div>
      <div class="modal-body">${bodyHtml}</div>
    </div>
  `;

  const dialog = root.querySelector('.modal-dialog');
  const closeBtn = root.querySelector('[data-modal-close]');
  root.querySelectorAll('[data-modal-close]').forEach((btn) => {
    btn.addEventListener('click', closeModal);
  });
  attachPasswordToggles(dialog);
  root.onclick = (e) => {
    if (e.target === root) closeModal();
  };

  if (activeKeydownHandler) {
    document.removeEventListener('keydown', activeKeydownHandler);
  }
  activeKeydownHandler = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeModal();
      return;
    }
    if (e.key === 'Tab') {
      const focusable = dialog.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };
  document.addEventListener('keydown', activeKeydownHandler);

  closeBtn?.focus();
  if (typeof onMount === 'function') onMount(dialog);
}

function closeModal() {
  const root = document.getElementById('modal-root');
  if (!root) return;
  root.classList.add('hidden');
  root.setAttribute('aria-hidden', 'true');
  root.innerHTML = '';
  if (activeKeydownHandler) {
    document.removeEventListener('keydown', activeKeydownHandler);
    activeKeydownHandler = null;
  }
  state.qrModalSessionId = null;
  if (state.recoveryToken) {
    clearRecoveryUrl();
    state.recoveryToken = null;
  }
  syncLivePolling();
  if (state.lastModalTrigger && typeof state.lastModalTrigger.focus === 'function') {
    state.lastModalTrigger.focus();
    state.lastModalTrigger = null;
  }
}

// ============================================================================
// 弹窗内容：部署指南、二维码投屏、匿名反馈单、新建/编辑场次、重置确认
// ============================================================================

function openDeployGuideModal() {
  openModal({
    title: '5 分钟上线部署指南（Supabase + GitHub + Vercel）',
    wide: true,
    bodyHtml: `
      <div class="alert alert-info">
        完整图文说明已附在项目根目录 <code>DEPLOY_GUIDE.md</code> 与 <code>README.md</code> 中。
      </div>
      <ol style="padding-left:20px;line-height:1.8;font-size:14px;">
        <li><strong>创建 Supabase 项目</strong>：登录 Supabase Dashboard 新建免费项目，记住数据库密码。</li>
        <li><strong>执行建表与 RLS 脚本</strong>：进入 <em>SQL Editor</em>，完整粘贴并运行 <code>supabase/schema.sql</code>。</li>
        <li><strong>生成私密邀请码</strong>：为安全起见，系统不预置任何公开默认邀请码。请在 SQL Editor 运行：
          <pre class="code-block">insert into public.invite_codes (code, role, max_uses, note, active)
values ('替换为你的随机私密邀请码', 'member', 1, '首位组长注册用', true);</pre>
        </li>
        <li><strong>填入配置密钥</strong>：<code>js/config.js</code> 已预填您的 <code>SUPABASE_URL</code>，只需从 <em>Project Settings → API</em> 复制 <code>anon public key</code> 填入。<strong>切勿填写 service_role key！</strong></li>
        <li><strong>配置 Auth 回调 URL</strong>：在 <em>Authentication → URL Configuration</em> 中填入 Vercel 正式域名作为 <code>Site URL</code> 与 <code>Redirect URLs</code>，确保忘记密码邮件能正确跳回本页。</li>
        <li><strong>注册并提权首位组长</strong>：使用你创建的私密邀请码注册账号，再在 SQL Editor 执行：
          <pre class="code-block">update public.profiles
set role = 'leader'
where id = (select id from auth.users where email = '你的组长邮箱@example.com');</pre>
        </li>
        <li><strong>推送 GitHub 并接入 Vercel</strong>：导入仓库，Framework Preset 选 <em>Other</em>，直接 Deploy 即可上线（项目自带 <code>vercel.json</code> 安全响应头与 SPA 重写）。</li>
      </ol>
      <div class="toolbar-row" style="justify-content:flex-end;margin-top:12px;">
        <button type="button" class="btn btn-primary" data-modal-close>知道了</button>
      </div>
    `
  });
}

function openQrModal(session) {
  if (!session) return;
  const shareUrl = `${window.location.origin}${window.location.pathname}?session=${encodeURIComponent(session.id)}`;
  let qrSvg = '';
  try {
    qrSvg = renderQrSvg(shareUrl, { sizePx: 230 });
  } catch (err) {
    qrSvg = `<div class="alert alert-danger">二维码生成失败：${esc(err.message)}</div>`;
  }

  const sessionRatings = state.ratings.filter((r) => String(r.session_id) === String(session.id));
  const stats = computeSessionStats(session, sessionRatings, {
    profileRoleById: getProfileRoleMap(),
    profiles: state.profiles
  });

  openModal({
    title: '投屏 / 扫码评分二维码',
    wide: true,
    bodyHtml: `
      <div class="presenter-grid">
        <div class="qr-box">
          ${qrSvg}
          <span class="badge badge-info">离线 ISO/IEC 18004 · 微信可扫</span>
        </div>
        <div>
          <h4 style="margin:0 0 6px;font-size:18px;">${esc(session.title)}</h4>
          <p class="muted" style="margin:0 0 12px;">
            主讲人：<strong>${esc(session.speaker_name)}</strong> · ${esc(formatDateTime(session.scheduled_at))}
          </p>
          <div class="grid-kpi" style="grid-template-columns:repeat(2,1fr);margin-bottom:12px;">
            <div class="kpi-box">
              <div class="kpi-label">收分状态</div>
              <div class="kpi-value" id="qr-live-status" style="font-size:18px;">${session.status === 'collecting' ? '收集评分中' : '已截止'}</div>
            </div>
            <div class="kpi-box">
              <div class="kpi-label">已交 / 应评${state.mode === 'supabase' ? '（10s 自动刷新）' : ''}</div>
              <div class="kpi-value" id="qr-live-count" style="font-size:18px;">${stats.n} / ${stats.expectedCount}</div>
            </div>
          </div>
          <div class="qr-url">${esc(shareUrl)}</div>
          <div class="toolbar-row" style="margin-top:10px;">
            <button type="button" class="btn btn-primary btn-sm" id="copy-share-url">复制场次链接</button>
            <button type="button" class="btn btn-sm" id="print-qr-btn">打印 / 另存 PDF</button>
          </div>
        </div>
      </div>
    `,
    onMount(dialog) {
      state.qrModalSessionId = session.id;
      syncLivePolling();
      dialog.querySelector('#copy-share-url')?.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(shareUrl);
          showToast('场次链接已复制到剪贴板', 'success');
        } catch {
          showToast('浏览器限制剪贴板访问，请手动选中上方链接复制', 'warn');
        }
      });
      dialog.querySelector('#print-qr-btn')?.addEventListener('click', () => window.print());
    }
  });
}

async function openBlindedFeedbackModal(session) {
  if (!session) return;

  let rawEntries = [];
  if (state.mode === 'supabase') {
    try {
      rawEntries = await db.getBlindedFeedback(session.id);
    } catch (err) {
      const msg = String(err?.message || '获取匿名反馈失败').replace(/公开阈值/g, '匿名公开最少份数');
      showToast(msg, 'error');
      return;
    }
  } else {
    const localRatings = state.ratings.filter((r) => String(r.session_id) === String(session.id));
    if (
      !isLeader() &&
      session.status !== 'closed' &&
      localRatings.length < Number(session.min_reveal_count || CONFIG.DEFAULT_MIN_REVEAL_COUNT)
    ) {
      showToast(`尚未达到匿名公开最少份数（需至少 ${session.min_reveal_count} 份或等待截止）`, 'warn');
      return;
    }
    rawEntries = localRatings;
  }

  const sheet = buildBlindedFeedbackSheet(session, rawEntries || []);
  const renderList = (items, emptyText) => {
    if (!items.length) return `<p class="empty-inline">${esc(emptyText)}</p>`;
    return `<ol class="feedback-list numbered">${items
      .map((t, i) => `<li class="feedback-item"><span class="feedback-num">${i + 1}.</span><div class="feedback-item-text">${esc(t)}</div></li>`)
      .join('')}</ol>`;
  };

  openModal({
    title: `主讲人匿名反馈单 · ${session.speaker_name}`,
    wide: true,
    bodyHtml: `
      <div class="alert alert-info">
        <strong>${esc(sheet.label)}</strong> · 共 ${sheet.totalCount} 份匿名反馈。<br />
        <span class="muted" style="font-size:12.5px;">为保护匿名，各栏内容已独立打乱顺序</span>
      </div>
      <div class="feedback-section">
        <h4>做得好的地方（${sheet.wellDone.length}）</h4>
        ${renderList(sheet.wellDone, '暂无记录')}
      </div>
      <div class="feedback-section">
        <h4>最值得改进的一点（${sheet.topImprovements.length}）</h4>
        ${renderList(sheet.topImprovements, '暂无记录')}
      </div>
      <div class="feedback-section">
        <h4>大家遗留的问题 / 追问（${sheet.openQuestions.length}）</h4>
        ${renderList(sheet.openQuestions, '暂无显式提问')}
      </div>
      <div class="toolbar-row no-print" style="justify-content:flex-end;">
        <button type="button" class="btn btn-sm" id="export-blind-csv">导出匿名反馈单（Excel）</button>
        <button type="button" class="btn btn-primary btn-sm" id="print-blind-btn">打印反馈单</button>
      </div>
    `,
    onMount(dialog) {
      dialog.querySelector('#print-blind-btn')?.addEventListener('click', () => window.print());
      dialog.querySelector('#export-blind-csv')?.addEventListener('click', () => {
        const dateStr = formatIsoDate();
        const bytes = buildXlsxBytes({
          sheetName: '匿名反馈单',
          title: `${session.title} · 匿名反馈单（主讲人：${session.speaker_name}）`,
          subtitle: `导出时间：${dateStr} · 共 ${sheet.totalCount} 份匿名反馈 · 已隐藏姓名、时间与提交顺序`,
          headers: ['标签', '做得好的地方', '改进建议与追问'],
          rows: sheet.entries.map((e) => [e.tags.join(' / '), e.strengths || '—', e.suggestions || '—']),
          colWidths: [28, 42, 52],
          colAlign: ['left', 'left', 'left']
        });
        downloadXlsxFile(`匿名反馈单_${sanitizeFilenamePart(session.title)}_${dateStr}.xlsx`, bytes);
        showToast('已导出匿名反馈单 Excel（WPS / Excel 可直接打开）', 'success');
      });
    }
  });
}

function openSessionEditorModal(existingSession = null) {
  const isEdit = Boolean(existingSession);
  const weights = existingSession?.weights ? { ...existingSession.weights } : getDefaultWeights();
  const locked = Boolean(
    existingSession?.weights_locked ||
      (existingSession && state.ratings.some((r) => String(r.session_id) === String(existingSession.id)))
  );

  const memberOptions = state.profiles
    .filter((p) => p.status !== 'removed' || String(existingSession?.speaker_user_id) === String(p.id))
    .map(
      (p) =>
        `<option value="${esc(p.id)}" ${String(existingSession?.speaker_user_id) === String(p.id) ? 'selected' : ''}>${esc(p.full_name)}（${p.role === 'leader' ? '组长' : '成员'}${p.status === 'removed' ? '·已移出' : ''}）</option>`
    )
    .join('');

  const expectedIds = new Set((existingSession?.expected_voter_ids || []).map(String));
  const initialSpeakerId = String(existingSession?.speaker_user_id || '');
  const voterChecks = state.profiles
    .filter((p) => p.status !== 'removed' || (isEdit && expectedIds.has(String(p.id))))
    .map((p) => {
      const isSpk = initialSpeakerId !== '' && initialSpeakerId === String(p.id);
      const isChecked = !isSpk && ((!isEdit && p.status !== 'removed') || (isEdit && expectedIds.has(String(p.id))));
      return `
      <label data-voter-label="${esc(p.id)}" style="display:${isSpk ? 'none' : 'inline-flex'};align-items:center;gap:5px;margin-right:12px;margin-bottom:4px;font-size:13px;">
        <input type="checkbox" name="expected_voter" value="${esc(p.id)}" ${isChecked ? 'checked' : ''} ${locked || isSpk ? 'disabled' : ''} />
        <span>${esc(p.full_name)}</span>${p.status === 'removed' ? '<span class="muted">（已移出）</span>' : ''}
      </label>
    `;
    })
    .join('');

  const weightInputs = DIMENSIONS.map(
    (d) => `
    <div class="field" style="margin-bottom:8px;">
      <label for="w-${d.key}">${esc(d.shortLabel)}（%）</label>
      <input id="w-${d.key}" name="w_${d.key}" type="number" min="0" max="100" step="1" class="input" value="${esc(weights[d.key])}" ${locked ? 'disabled' : ''} />
    </div>
  `
  ).join('');

  openModal({
    title: isEdit ? '编辑分享场次' : '新建论文分享场次',
    wide: true,
    bodyHtml: `
      <form id="session-editor-form" novalidate>
        <div class="field">
          <label for="se-title">论文标题 *</label>
          <input id="se-title" class="input" required value="${esc(existingSession?.title || '')}" placeholder="例如：FlashAttention: Fast and Memory-Efficient Exact Attention" />
        </div>
        <div class="form-row cols-2">
          <div class="field">
            <label for="se-speaker-name">主讲人姓名 *</label>
            <input id="se-speaker-name" class="input" required value="${esc(existingSession?.speaker_name || '')}" placeholder="填写主讲人真实姓名" />
          </div>
          <div class="field">
            <label for="se-speaker-uid">绑定主讲人账号（必填，防自评）*</label>
            <select id="se-speaker-uid" class="select" required ${locked ? 'disabled' : ''}>
              <option value="" disabled ${!existingSession?.speaker_user_id ? 'selected' : ''}>请选择主讲人账号</option>
              ${memberOptions}
            </select>
          </div>
        </div>
        <div class="form-row cols-3">
          <div class="field">
            <label for="se-scheduled-at">分享时间 *</label>
            <input id="se-scheduled-at" class="input" type="datetime-local" required value="${esc(toLocalDateTimeInput(existingSession?.scheduled_at))}" />
          </div>
          <div class="field">
            <label for="se-venue">地点 / 会议链接（选填）</label>
            <input id="se-venue" class="input" value="${esc(existingSession?.venue || '')}" placeholder="例如：理科楼 B402 / 腾讯会议" />
          </div>
          <div class="field">
            <label for="se-url">论文链接（选填）</label>
            <input id="se-url" class="input" type="text" inputmode="url" value="${esc(existingSession?.paper_url || '')}" placeholder="https://arxiv.org/abs/..." />
          </div>
        </div>
        <div class="field">
          <label for="se-paper-pdf">关联论文 PDF（选填，同时存入论文资料库，仅 .pdf，≤ 20 MB）</label>
          <input id="se-paper-pdf" class="input" type="file" accept=".pdf,application/pdf" />
        </div>
        <div class="form-row cols-2">
          <div class="field">
            <label for="se-status">状态</label>
            <select id="se-status" class="select">
              <option value="collecting" ${existingSession?.status !== 'closed' ? 'selected' : ''}>收分中</option>
              <option value="closed" ${existingSession?.status === 'closed' ? 'selected' : ''}>已截止</option>
            </select>
          </div>
          <div class="field">
            <label for="se-min-reveal">匿名公开最少份数</label>
            <input id="se-min-reveal" class="input" type="number" min="1" max="200" value="${esc(existingSession?.min_reveal_count ?? 3)}" placeholder="留空默认 3" />
            <p class="muted" style="font-size:12px;margin:4px 0 0;">凑够这么多份才给主讲人看匿名反馈单，防止人太少被猜出是谁（留空默认 3 份）</p>
          </div>
        </div>

        <div class="field">
          <label>应评名单（选填，已自动排除主讲人；全都不勾 = 默认所有在组非主讲成员均可评分，产生首份评分后自动锁定）</label>
          <div style="padding:8px 10px;border:1px solid var(--border);border-radius:8px;">
            ${voterChecks || '<span class="muted">暂无成员列表</span>'}
          </div>
          <p id="se-voter-excluded-note" class="muted" style="font-size:12px;margin:4px 0 0;"></p>
        </div>

        <div class="divider"></div>
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
          <strong style="font-size:14px;">六维度权重（整数 0–100，总和必须 = 100%）</strong>
          ${locked ? '<span class="badge badge-warn">已有评分 · 权重已锁定</span>' : '<span class="badge badge-info">可调整</span>'}
        </div>
        <div class="form-row cols-3">${weightInputs}</div>

        <div id="se-inline-msg" class="alert alert-danger hidden" role="alert" style="margin-top:12px;margin-bottom:0;font-size:13px;line-height:1.5;"></div>

        <div class="modal-footer">
          <button type="button" class="btn" data-modal-close>取消</button>
          <button type="submit" class="btn btn-primary">${isEdit ? '保存修改' : '创建场次'}</button>
        </div>
      </form>
    `,
    onMount(dialog) {
      const form = dialog.querySelector('#session-editor-form');
      const speakerNameInput = dialog.querySelector('#se-speaker-name');
      const speakerSelect = dialog.querySelector('#se-speaker-uid');
      const excludedNote = dialog.querySelector('#se-voter-excluded-note');
      let prevSpeakerId = String(existingSession?.speaker_user_id || '');
      let lastAutoFilledName = '';

      const syncSpeakerVoterExclusion = () => {
        if (!speakerSelect) return;
        const currentSpeakerId = String(speakerSelect.value || '');
        const matchedProfile = state.profiles.find((p) => String(p.id) === currentSpeakerId);

        if (excludedNote) {
          excludedNote.textContent = matchedProfile
            ? `已自动从应评名单中剔除主讲人：${matchedProfile.full_name}`
            : '选择或输入主讲人后，系统会自动将其从应评名单中剔除';
        }
        if (locked) return;

        dialog.querySelectorAll('input[name="expected_voter"]').forEach((cb) => {
          const id = String(cb.value);
          const label = cb.closest('[data-voter-label]');
          if (currentSpeakerId && id === currentSpeakerId) {
            cb.checked = false;
            cb.disabled = true;
            if (label) label.style.display = 'none';
          } else {
            cb.disabled = false;
            if (label) label.style.display = 'inline-flex';
            if (prevSpeakerId && id === prevSpeakerId && currentSpeakerId !== prevSpeakerId) {
              cb.checked = !isEdit;
            }
          }
        });
        prevSpeakerId = currentSpeakerId;
      };

      // 选择主讲人账号时：自动回填主讲人姓名 + 剔除应评名单
      speakerSelect?.addEventListener('change', () => {
        const picked = state.profiles.find((p) => String(p.id) === String(speakerSelect.value));
        if (picked && speakerNameInput) {
          const curName = speakerNameInput.value.trim();
          if (!curName || curName === lastAutoFilledName) {
            speakerNameInput.value = picked.full_name;
            lastAutoFilledName = picked.full_name;
          }
        }
        syncSpeakerVoterExclusion();
      });

      // 输入主讲人姓名时：若匹配组内成员则自动绑定主讲人账号并从应评名单中剔除
      speakerNameInput?.addEventListener('input', () => {
        if (locked || !speakerSelect) return;
        const typed = speakerNameInput.value.trim();
        if (!typed) return;
        const matched = state.profiles.find(
          (p) => p.status !== 'removed' && String(p.full_name || '').trim() === typed
        );
        if (matched && String(speakerSelect.value) !== String(matched.id)) {
          speakerSelect.value = matched.id;
          syncSpeakerVoterExclusion();
        }
      });

      syncSpeakerVoterExclusion();

      const inlineMsgEl = dialog.querySelector('#se-inline-msg');
      const clearInlineError = () => {
        if (!inlineMsgEl) return;
        inlineMsgEl.classList.add('hidden');
        inlineMsgEl.textContent = '';
      };
      const showInlineError = (msg, scrollToBanner = false) => {
        if (!inlineMsgEl) return;
        inlineMsgEl.textContent = `${isEdit ? '保存场次失败' : '新建场次失败'}：${msg}`;
        inlineMsgEl.classList.remove('hidden');
        if (scrollToBanner) {
          inlineMsgEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      };

      const focusFieldWithError = (el, msg) => {
        showInlineError(msg, !el);
        showToast(`${isEdit ? '保存失败' : '新建场次失败'}：${msg}`, 'error', 6500);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          setTimeout(() => el.focus?.(), 120);
        }
      };

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        clearInlineError();
        const titleEl = dialog.querySelector('#se-title');
        const title = titleEl.value.trim();
        if (!title) {
          focusFieldWithError(titleEl, '请填写论文标题');
          return;
        }
        if (title.length < 2) {
          focusFieldWithError(titleEl, '论文标题至少需要 2 个字符');
          return;
        }
        let speaker_name = speakerNameInput.value.trim();
        if (!speaker_name && speakerSelect?.value) {
          const picked = state.profiles.find((p) => String(p.id) === String(speakerSelect.value));
          if (picked?.full_name) {
            speaker_name = picked.full_name;
            speakerNameInput.value = speaker_name;
          }
        }
        if (!speaker_name) {
          focusFieldWithError(speakerNameInput, '请填写主讲人姓名');
          return;
        }
        // 提交前再次尝试按姓名自动匹配主讲人账号
        if (!locked && speakerSelect && !speakerSelect.value) {
          const matched = state.profiles.find(
            (p) => p.status !== 'removed' && String(p.full_name || '').trim() === speaker_name
          );
          if (matched) {
            speakerSelect.value = matched.id;
            syncSpeakerVoterExclusion();
          }
        }
        const speaker_user_id = locked
          ? existingSession.speaker_user_id
          : (speakerSelect?.value || '');
        if (!speaker_user_id) {
          focusFieldWithError(speakerSelect, '请选择「绑定主讲人账号」，避免主讲人误评自己');
          return;
        }
        const scheduledEl = dialog.querySelector('#se-scheduled-at');
        const rawScheduled = scheduledEl.value;
        if (!rawScheduled) {
          focusFieldWithError(scheduledEl, '请选择分享时间');
          return;
        }
        const scheduledDate = new Date(rawScheduled);
        if (Number.isNaN(scheduledDate.getTime())) {
          focusFieldWithError(scheduledEl, '请填写有效的分享日期与时间');
          return;
        }
        const scheduled_at = scheduledDate.toISOString();
        const venue = dialog.querySelector('#se-venue').value.trim();
        const urlEl = dialog.querySelector('#se-url');
        let paper_url = urlEl.value.trim();
        if (paper_url && !/^https?:\/\//i.test(paper_url)) {
          paper_url = `https://${paper_url}`;
        }
        const status = dialog.querySelector('#se-status').value;
        const minRevealEl = dialog.querySelector('#se-min-reveal');
        const rawMinReveal = minRevealEl ? minRevealEl.value.trim() : '';
        let min_reveal_count = 3;
        if (rawMinReveal !== '') {
          const parsedMinReveal = Number(rawMinReveal);
          if (!Number.isInteger(parsedMinReveal) || parsedMinReveal < 1 || parsedMinReveal > 200) {
            focusFieldWithError(minRevealEl, '匿名公开最少份数需为 1–200 的整数（留空则默认 3 份）');
            return;
          }
          min_reveal_count = parsedMinReveal;
        }
        const target_count = Number(existingSession?.target_count) || Math.max(1, state.profiles.filter((p) => p.status !== 'removed').length - 1);
        const expected_voter_ids = locked
          ? (existingSession.expected_voter_ids || [])
          : [...dialog.querySelectorAll('input[name="expected_voter"]:checked')]
              .map((el) => el.value)
              .filter((id) => String(id) !== String(speaker_user_id));

        const nextWeights = {};
        for (const d of DIMENSIONS) {
          nextWeights[d.key] = locked
            ? Number(existingSession.weights[d.key])
            : Number(dialog.querySelector(`#w-${d.key}`).value);
        }
        const wCheck = validateWeights(nextWeights);
        if (!wCheck.valid) {
          showInlineError(wCheck.error, true);
          showToast(`${isEdit ? '保存失败' : '新建场次失败'}：${wCheck.error}`, 'error', 6500);
          return;
        }

        const payload = {
          title,
          speaker_name,
          scheduled_at,
          venue,
          paper_url,
          status,
          min_reveal_count,
          target_count,
          ...(locked ? {} : { speaker_user_id, expected_voter_ids, weights: nextWeights })
        };

        const pdfFile = dialog.querySelector('#se-paper-pdf')?.files?.[0] || null;
        if (pdfFile) {
          try {
            validatePaperFile(pdfFile);
          } catch (err) {
            showInlineError(err.message, true);
            showToast(`${isEdit ? '保存失败' : '新建场次失败'}：${err.message}`, 'error', 6500);
            return;
          }
        }

        const seSubmitBtn = form.querySelector('button[type="submit"]');
        const prevBtnText = seSubmitBtn ? seSubmitBtn.textContent : '';
        if (seSubmitBtn) {
          if (seSubmitBtn.disabled) return;
          seSubmitBtn.disabled = true;
          seSubmitBtn.textContent = isEdit ? '保存中…' : '创建中…';
        }
        try {
          let targetSessionId = isEdit ? existingSession.id : null;
          if (state.mode === 'sandbox') {
            if (isEdit) {
              Object.assign(existingSession, payload);
            } else {
              const created = {
                id: genId(),
                ...payload,
                weights: nextWeights,
                weights_locked: false,
                created_at: new Date().toISOString()
              };
              state.sessions.unshift(created);
              targetSessionId = created.id;
              state.activeSessionId = created.id;
              state.homeSelectedSessionId = created.id;
            }
            persistSandboxState();
            await recordAudit(isEdit ? 'UPDATE_SESSION' : 'CREATE_SESSION', 'session', isEdit ? existingSession.id : state.activeSessionId, { title, status });
          } else {
            if (isEdit) {
              await db.updateSession(existingSession.id, payload);
              await recordAudit(status === 'closed' && existingSession.status !== 'closed' ? 'CLOSE_SESSION' : 'UPDATE_SESSION', 'session', existingSession.id, { title, status });
            } else {
              const created = await db.createSession({
                ...payload,
                weights: nextWeights
              });
              if (!created || !created.id) {
                throw new Error('云端未返回新建场次数据，请检查当前账号权限或网络连接');
              }
              targetSessionId = created.id;
              state.activeSessionId = created.id;
              state.homeSelectedSessionId = created.id;
              await recordAudit('CREATE_SESSION', 'session', created.id, { title });
            }
            if (pdfFile && targetSessionId) {
              const filePath = await db.uploadPaperFile(pdfFile, state.user.id);
              await db.createPaperRecord({
                title: title || pdfFile.name.replace(/\.pdf$/i, ''),
                session_id: targetSessionId,
                uploader_id: state.user.id,
                file_path: filePath,
                file_name: pdfFile.name,
                file_size: pdfFile.size,
                mime_type: 'application/pdf',
                notes: '创建/编辑场次时联动上传'
              });
            }
            await refreshSupabaseData();
          }
          if (pdfFile && state.mode === 'sandbox') {
            state.papers.unshift({
              id: genId(),
              title: title || pdfFile.name.replace(/\.pdf$/i, ''),
              session_id: isEdit ? existingSession.id : state.activeSessionId,
              uploader_id: state.user.id,
              file_path: `sandbox/${genId()}.pdf`,
              file_name: pdfFile.name,
              file_size: pdfFile.size,
              mime_type: 'application/pdf',
              notes: '仅本地演示模式，无法真实保存 PDF 至云端',
              created_at: new Date().toISOString()
            });
            persistSandboxState();
            showToast('仅本地演示模式，无法真实保存 PDF 至云端', 'warn', 6000);
          }
          closeModal();
          render();
          const savedSession = state.sessions.find((x) => String(x.id) === String(targetSessionId)) || null;
          showToast(isEdit ? `场次「${title}」已保存更新` : `新场次「${title}」创建成功`, 'success', 5000);
          if (!isEdit) {
            openModal({
              title: '新场次创建成功',
              bodyHtml: `
                <div style="text-align:center;padding:8px 4px 4px;">
                  <div class="success-icon-circle" style="width:54px;height:54px;margin-bottom:12px;" aria-hidden="true">
                    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
                      <polyline points="20 6 9 17 4 12"></polyline>
                    </svg>
                  </div>
                  <h3 style="margin:0 0 6px;font-size:18px;">${esc(title)}</h3>
                  <p class="muted" style="margin:0 0 14px;font-size:13px;">主讲人：${esc(speaker_name)} · ${esc(formatDateTime(scheduled_at))}</p>
                  <div class="alert alert-success" style="text-align:left;font-size:13px;">
                    场次已同步至云端并置顶显示在工作台，可立即生成二维码供组员扫码打分。
                  </div>
                </div>
                <div class="modal-footer">
                  <button type="button" class="btn" data-modal-close>知道了</button>
                  ${savedSession ? '<button type="button" class="btn btn-primary" id="btn-created-open-qr">打开扫码投屏</button>' : ''}
                </div>
              `,
              onMount(okDialog) {
                okDialog.querySelector('#btn-created-open-qr')?.addEventListener('click', () => {
                  closeModal();
                  if (savedSession) openQrModal(savedSession);
                });
              }
            });
          }
        } catch (err) {
          const reason = err?.message || '请检查网络连接或账号权限后重试';
          showInlineError(reason, true);
          showToast(`${isEdit ? '保存场次失败' : '新建场次失败'}：${reason}`, 'error', 0);
        } finally {
          if (seSubmitBtn) {
            seSubmitBtn.disabled = false;
            seSubmitBtn.textContent = prevBtnText;
          }
        }
      });
    }
  });
}

function openSandboxResetModal() {
  openModal({
    title: '重置本地预览数据',
    bodyHtml: `
      <div class="alert alert-danger">
        此操作仅在本地预览模式可用，将清空当前浏览器里的演示场次、评分与草稿。正式数据不会受影响。
      </div>
      <div class="field">
        <label for="reset-confirm-input">请输入 <code>RESET</code> 确认重置：</label>
        <input id="reset-confirm-input" class="input" placeholder="RESET" autocomplete="off" />
      </div>
      <div class="toolbar-row" style="justify-content:flex-end;">
        <button type="button" class="btn" data-modal-close>取消</button>
        <button type="button" class="btn btn-danger" id="confirm-reset-btn" disabled>确认重置</button>
      </div>
    `,
    onMount(dialog) {
      const input = dialog.querySelector('#reset-confirm-input');
      const btn = dialog.querySelector('#confirm-reset-btn');
      input.addEventListener('input', () => {
        btn.disabled = input.value.trim() !== 'RESET';
      });
      btn.addEventListener('click', () => {
        if (input.value.trim() !== 'RESET') return;
        safeStorageRemove(CONFIG.SANDBOX_STORAGE_KEY);
        enterSandboxMode(isLeader() ? 'leader' : 'member');
        closeModal();
        showToast('演示数据已重置为初始状态', 'success');
      });
    }
  });
}

// ============================================================================
// 辅助映射
// ============================================================================

function getProfileRoleMap() {
  const map = {};
  for (const p of state.profiles) {
    map[String(p.id)] = p.role;
  }
  return map;
}

function getProfileName(userId) {
  const p = state.profiles.find((x) => String(x.id) === String(userId));
  return p ? p.full_name : '未知成员';
}

// ============================================================================
// 渲染函数
// ============================================================================

function renderSetupBanner() {
  const banner = document.getElementById('setup-banner');
  if (!banner) return;

  if (state.mode === 'supabase') {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }

  banner.classList.remove('hidden');
  if (state.mode === 'sandbox') {
    banner.innerHTML = `
      <div class="setup-banner-inner">
        <div class="setup-banner-text">
          <span class="setup-badge">仅本地体验（无云端）</span>
          <span>当前为本地预览模式，数据不会上传至云端。</span>
        </div>
        <div class="setup-banner-actions">
          <button type="button" class="btn btn-sm btn-dark-outline" id="sb-switch-role">
            切换为${isLeader() ? '普通成员视角' : '组长视角'}
          </button>
          <button type="button" class="btn btn-sm btn-dark-outline" id="sb-guide-btn">部署指南</button>
          <button type="button" class="btn btn-sm btn-dark-outline" id="sb-exit-btn">退出体验</button>
        </div>
      </div>
    `;
    banner.querySelector('#sb-switch-role')?.addEventListener('click', () => {
      enterSandboxMode(isLeader() ? 'member' : 'leader');
    });
    banner.querySelector('#sb-guide-btn')?.addEventListener('click', openDeployGuideModal);
    banner.querySelector('#sb-exit-btn')?.addEventListener('click', exitSandboxMode);
    return;
  }

  banner.innerHTML = `
    <div class="setup-banner-inner">
      <div class="setup-banner-text">
        <span class="setup-badge">未配置云端后端</span>
        <span>尚未在 <code>js/config.js</code> 填写 <code>SUPABASE_ANON_KEY</code>（项目 URL 已预填）。生产登录已禁用任何内置默认密码。</span>
      </div>
      <div class="setup-banner-actions">
        <button type="button" class="btn btn-sm btn-dark-outline" id="setup-guide-btn">查看 5 分钟部署指南</button>
        <button type="button" class="btn btn-sm btn-primary" id="setup-sandbox-btn">进入仅本地体验（无云端）</button>
      </div>
    </div>
  `;
  banner.querySelector('#setup-guide-btn')?.addEventListener('click', openDeployGuideModal);
  banner.querySelector('#setup-sandbox-btn')?.addEventListener('click', () => enterSandboxMode('leader'));
}

function renderHeader() {
  const modeEl = document.getElementById('mode-indicator');
  const navEl = document.getElementById('header-nav');
  const actionsEl = document.getElementById('header-actions');

  if (modeEl) {
    modeEl.textContent =
      state.mode === 'supabase'
        ? '组内匿名互评 · 数据云端同步'
        : state.mode === 'sandbox'
          ? '本地预览模式'
          : '待配置模式 · Setup Required';
  }

  if (!state.user || !state.profile) {
    navEl.innerHTML = '';
    actionsEl.innerHTML = `<button type="button" class="btn btn-sm" id="hdr-guide-btn">部署指南</button>`;
    actionsEl.querySelector('#hdr-guide-btn')?.addEventListener('click', openDeployGuideModal);
    return;
  }

  const tabs = isRemovedUser()
    ? []
    : [
        { id: 'home', label: '主页' },
        { id: 'papers', label: '论文资料库' },
        { id: 'analytics', label: isLeader() ? '统计与实名总览' : '提交状态与隐私说明' }
      ];
  if (isLeader()) {
    tabs.push({ id: 'admin', label: '成员与系统' });
  }

  navEl.innerHTML = tabs
    .map((t) => {
      const isActive = state.view === t.id || (t.id === 'home' && state.view === 'rate');
      return `<button type="button" class="nav-btn ${isActive ? 'active' : ''}" data-nav="${t.id}">${esc(t.label)}</button>`;
    })
    .join('');

  navEl.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.justSubmittedSessionId = null;
      state.editingSessionId = null;
      state.view = btn.dataset.nav;
      render();
      if (state.view === 'admin' && isLeader() && state.mode === 'supabase' && !state.adminDataLoaded) {
        ensureLeaderAdminData();
      }
    });
  });

  actionsEl.innerHTML = `
    <span class="user-chip">
      <span>${esc(state.profile.full_name)}</span>
      <span class="role-pill ${isRemovedUser() ? '' : isLeader() ? 'leader' : ''}">${isRemovedUser() ? '已移出' : isLeader() ? '组长' : '成员'}</span>
    </span>
    <button type="button" class="btn btn-sm btn-ghost" id="hdr-logout-btn">退出</button>
  `;
  actionsEl.querySelector('#hdr-logout-btn')?.addEventListener('click', async () => {
    stopLivePolling();
    if (state.mode === 'sandbox') {
      exitSandboxMode();
      return;
    }
    try {
      await auth.signOut();
    } catch {
      clearSession();
    }
    state.user = null;
    state.profile = null;
    state.sessions = [];
    state.ratings = [];
    render();
    showToast('已安全退出登录', 'success');
  });
}

const AUTH_ROBOT_ASSETS = {
  heroFront: 'https://d2ol7oe51mr4n9.cloudfront.net/user_38xzZboKViGWJOttwIXH07lWA1P/658f62c6-fdb2-41b9-aa0f-10837f9e72cb.png',
  heroBack: 'https://d8j0ntlcm91z4.cloudfront.net/user_38xzZboKViGWJOttwIXH07lWA1P/hf_20260914_123603_5ac5732a-900b-4919-9d9c-3c454194b0a5.png'
};

function bindAuthRobotInteractions(container) {
  const stack = container.querySelector('#auth-robot-stack');
  const back = container.querySelector('#auth-robot-back');
  if (!stack || !back) return;

  // 高性能纯 CSS 径向渐变透视遮罩（静止自动休眠，零 toDataURL 性能损耗）
  let targetX = -999;
  let targetY = -999;
  let curX = -999;
  let curY = -999;
  let active = false;
  let rafId = 0;

  const updateMask = () => {
    if (!stack.isConnected) {
      rafId = 0;
      return;
    }
    if (!active) {
      back.style.setProperty('--mx', '-999px');
      back.style.setProperty('--my', '-999px');
      back.classList.remove('scanning');
      rafId = 0;
      return;
    }
    curX += (targetX - curX) * 0.16;
    curY += (targetY - curY) * 0.16;
    back.style.setProperty('--mx', `${curX.toFixed(1)}px`);
    back.style.setProperty('--my', `${curY.toFixed(1)}px`);
    if (Math.abs(targetX - curX) > 0.35 || Math.abs(targetY - curY) > 0.35) {
      rafId = requestAnimationFrame(updateMask);
    } else {
      rafId = 0;
    }
  };

  stack.addEventListener('pointermove', (e) => {
    const r = stack.getBoundingClientRect();
    targetX = e.clientX - r.left;
    targetY = e.clientY - r.top;
    if (!active) {
      curX = targetX;
      curY = targetY;
      active = true;
      back.classList.add('scanning');
    }
    if (!rafId) rafId = requestAnimationFrame(updateMask);
  });

  stack.addEventListener('pointerleave', () => {
    active = false;
    if (!rafId) rafId = requestAnimationFrame(updateMask);
  });
}

function renderAuthView(main) {
  const configured = isSupabaseConfigured();
  const isLoginTab = state.authTab === 'member-login' || state.authTab === 'leader-login';
  const portal = state.authTab === 'leader-login' ? 'leader' : 'member';
  const roleSummary =
    portal === 'leader'
      ? '可建场次、查看实名统计与提交进度、导出匿名反馈单、管理邀请码与成员角色。'
      : '仅可对非本人主讲的场次评分与提建议，无法查看他人评分或姓名。';

  main.innerHTML = `
    <section class="auth-shell auth-cyber-shell">
      <div class="auth-cyber-top">
        <div class="auth-cyber-headline-wrap">
          <h1 class="auth-cyber-headline">
            <span class="auth-headline-row">论文分享 — 匿名评议</span>
            <span class="auth-headline-row auth-headline-row2">
              <svg class="auth-chain-svg" viewBox="0 0 151 48" aria-hidden="true">
                <path d="M9.97 17.35A26.19 20.63 13.08 0 1 59.2 30.27L46.52 28.84A15.96 13.18 13.08 0 0 20.2 21.31ZM50.03 39.63A26.19 20.63 13.08 0 1 0.8 26.71L13.48 28.14A15.96 13.18 13.08 0 0 39.8 35.67ZM55.47 17.35A26.19 20.63 13.08 0 1 104.7 30.27L92.02 28.84A15.96 13.18 13.08 0 0 65.7 21.31ZM95.53 39.63A26.19 20.63 13.08 0 1 46.3 26.71L58.98 28.14A15.96 13.18 13.08 0 0 85.3 35.67ZM100.97 17.35A26.19 20.63 13.08 0 1 150.2 30.27L137.52 28.84A15.96 13.18 13.08 0 0 111.2 21.31ZM141.03 39.63A26.19 20.63 13.08 0 1 91.8 26.71L104.48 28.14A15.96 13.18 13.08 0 0 130.8 35.67Z"/>
              </svg>
              <span>精准量化每一次学术表达</span>
            </span>
          </h1>
        </div>
        <div class="auth-cyber-features" aria-label="系统特性">
          <div class="auth-cyber-feat"><span>匿名互评</span><em>/01</em></div>
          <div class="auth-cyber-feat"><span>六维量化</span><em>/02</em></div>
          <div class="auth-cyber-feat"><span>云端同步</span><em>/03</em></div>
        </div>
      </div>

      <div class="auth-unified-stage">
        <div class="auth-ghost-word ghost-top" aria-hidden="true">PEER</div>
        <div class="auth-ghost-word ghost-bottom" aria-hidden="true">REVIEW</div>

        <div class="auth-stage-visual" aria-label="智能评审视觉形象">
          <div class="auth-robot-hero awake" id="auth-robot-hero">
            <div class="auth-robot-stack" id="auth-robot-stack">
              <img class="auth-robot-front" src="${AUTH_ROBOT_ASSETS.heroFront}" alt="智能学术评审机械形象" decoding="async" />
              <img class="auth-robot-back" id="auth-robot-back" src="${AUTH_ROBOT_ASSETS.heroBack}" alt="" aria-hidden="true" decoding="async" />
            </div>
          </div>
        </div>

        <div class="auth-stage-form">
          <div class="auth-focus-header">
            <h2 class="auth-focus-title">${
              state.authTab === 'signup'
                ? '邀请码注册'
                : state.authTab === 'recover'
                  ? '找回登录密码'
                  : portal === 'leader'
                    ? '组长登录'
                    : '组员登录'
            }</h2>
            <p class="auth-focus-desc">${
              state.authTab === 'signup'
                ? '凭组长发放的邀请码加入小组，注册后即可参与匿名评分'
                : state.authTab === 'recover'
                  ? '输入注册邮箱，通过一次性验证链接自助重置密码'
                  : esc(roleSummary)
            }</p>
          </div>

          ${
            !configured
              ? `
            <div class="alert alert-warn">
              <strong>云端尚未配置</strong>：当前 <code>js/config.js</code> 中的 Supabase 地址与密钥为空。
              为杜绝安全隐患，本系统<strong>不提供</strong>任何硬编码 <code>leader / 123456</code> 默认登录账号。
              <div class="toolbar-row" style="margin-top:10px;">
                <button type="button" class="btn btn-primary btn-sm" id="auth-sandbox-leader">体验组长视角（本地预览）</button>
                <button type="button" class="btn btn-sm" id="auth-sandbox-member">体验成员视角（本地预览）</button>
                <button type="button" class="btn btn-sm" id="auth-open-guide">查看部署指南</button>
              </div>
            </div>
          `
              : `
            <div class="auth-portal-tabs" role="tablist" aria-label="登录入口">
              <button type="button" role="tab" aria-selected="${state.authTab === 'member-login'}" class="auth-portal-tab ${state.authTab === 'member-login' ? 'active' : ''}" data-auth-tab="member-login">组员登录</button>
              <button type="button" role="tab" aria-selected="${state.authTab === 'leader-login'}" class="auth-portal-tab ${state.authTab === 'leader-login' ? 'active' : ''}" data-auth-tab="leader-login">组长登录</button>
            </div>
            <div id="auth-form-mount"></div>
            <div class="auth-secondary-links" aria-label="其他账号操作">
              <button type="button" class="auth-text-link ${state.authTab === 'signup' ? 'active' : ''}" data-auth-tab="signup">邀请码注册</button>
              <span class="auth-divider-dot" aria-hidden="true">·</span>
              <button type="button" class="auth-text-link ${state.authTab === 'recover' ? 'active' : ''}" data-auth-tab="recover">找回密码</button>
            </div>
            <p class="auth-privacy-footnote">对主讲人及其他成员匿名 · 仅组长实名核对 · 邀请制加入</p>
          `
          }
        </div>
      </div>
    </section>
  `;

  bindAuthRobotInteractions(main);

  if (!configured) {
    attachPasswordToggles(main);
    main.querySelector('#auth-sandbox-leader')?.addEventListener('click', () => enterSandboxMode('leader'));
    main.querySelector('#auth-sandbox-member')?.addEventListener('click', () => enterSandboxMode('member'));
    main.querySelector('#auth-open-guide')?.addEventListener('click', openDeployGuideModal);
    return;
  }

  main.querySelectorAll('[data-auth-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.authTab = btn.dataset.authTab;
      renderAuthView(main);
    });
  });

  const mount = main.querySelector('#auth-form-mount');
  if (isLoginTab) {
    mount.innerHTML = `
      <form id="login-form">
        <div class="field">
          <label for="login-email">邮箱</label>
          <input id="login-email" class="input" type="email" required autocomplete="email" placeholder="you@university.edu.cn" />
        </div>
        <div class="field">
          <label for="login-password">密码</label>
          <input id="login-password" class="input" type="password" required autocomplete="current-password" placeholder="请输入密码" />
        </div>
        <button type="submit" class="btn btn-primary btn-block">${portal === 'leader' ? '进入组长管理视图' : '进入组员评分视图'}</button>
      </form>
    `;
    mount.querySelector('#login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = mount.querySelector('#login-email').value.trim();
      const password = mount.querySelector('#login-password').value;
      const submitBtn = e.target.querySelector('button[type="submit"]');
      submitBtn.disabled = true;
      try {
        const res = await auth.signIn({ email, password });
        state.mode = 'supabase';
        state.user = res.user;
        const ok = await refreshSupabaseData();
        if (!ok) {
          try {
            await auth.signOut();
          } catch {
            clearSession();
          }
          state.user = null;
          state.profile = null;
          render();
          return;
        }

        if (state.profile?.status === 'removed') {
          render();
          showToast('该账号已被组长移出本小组', 'error', 6500);
          return;
        }

        const actualRole = state.profile?.role;
        // 真实 RBAC 校验（不信任前端入口 Tab）
        if (portal === 'leader' && actualRole !== 'leader') {
          try {
            await auth.signOut();
          } catch {
            clearSession();
          }
          state.user = null;
          state.profile = null;
          state.profiles = [];
          state.sessions = [];
          state.ratings = [];
          state.inviteCodes = [];
          state.auditLogs = [];
          state.authTab = 'member-login';
          render();
          showToast('该账号为普通成员，请从「组员登录」入口进入', 'error', 6500);
          return;
        }

        const nextView = resolvePostLoginView(actualRole);
        if (portal === 'member' && actualRole === 'leader') {
          state.view = nextView;
          render();
          showToast(
            nextView === 'rate'
              ? '已识别为组长账号，已直接进入该场次评分页'
              : '已识别为组长账号，已进入主页',
            'info',
            5000
          );
          return;
        }

        state.view = nextView;
        render();
        showToast('登录成功', 'success');
      } catch (err) {
        showToast(err.message || '登录失败', 'error');
      } finally {
        submitBtn.disabled = false;
      }
    });
  } else if (state.authTab === 'signup') {
    mount.innerHTML = `
      <form id="signup-form">
        <div class="field">
          <label for="su-invite">邀请码 *</label>
          <input id="su-invite" class="input" required autocomplete="off" placeholder="向组长获取（不区分大小写）" />
        </div>
        <div class="form-row cols-2">
          <div class="field">
            <label for="su-name">真实姓名 *</label>
            <input id="su-name" class="input" required placeholder="例如：张三" />
          </div>
          <div class="field">
            <label for="su-no">学号（选填）</label>
            <input id="su-no" class="input" placeholder="例如：2026xxxx" />
          </div>
        </div>
        <div class="field">
          <label for="su-email">邮箱 *</label>
          <input id="su-email" class="input" type="email" required autocomplete="email" placeholder="you@university.edu.cn" />
        </div>
        <div class="field">
          <label for="su-password">设置密码（至少 8 位） *</label>
          <input id="su-password" class="input" type="password" required minlength="8" autocomplete="new-password" placeholder="请设置强密码" />
        </div>
        <div id="signup-inline-msg" class="alert hidden" role="alert" style="margin-bottom:12px;font-size:13px;line-height:1.5;"></div>
        <button type="submit" class="btn btn-primary btn-block">验证邀请码并注册</button>
      </form>
    `;
    mount.querySelector('#signup-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type="submit"]');
      const msgEl = mount.querySelector('#signup-inline-msg');
      const showInline = (text, variant = 'danger') => {
        if (!msgEl) return;
        msgEl.className = `alert alert-${variant}`;
        msgEl.textContent = text;
        msgEl.classList.remove('hidden');
      };
      if (msgEl) {
        msgEl.classList.add('hidden');
        msgEl.textContent = '';
      }

      btn.disabled = true;
      btn.textContent = '正在验证邀请码并注册…';
      try {
        const res = await auth.signUp({
          inviteCode: mount.querySelector('#su-invite').value,
          fullName: mount.querySelector('#su-name').value,
          studentNo: mount.querySelector('#su-no').value,
          email: mount.querySelector('#su-email').value,
          password: mount.querySelector('#su-password').value,
          redirectTo: `${window.location.origin}${window.location.pathname}`
        });
        const accessToken = res?.access_token || res?.session?.access_token || '';
        const userObj = res?.user || res?.session?.user || null;

        if (accessToken && userObj) {
          state.mode = 'supabase';
          state.user = userObj;
          const ok = await refreshSupabaseData({ silent: true });
          if (ok) {
            state.view = resolvePostLoginView(state.profile?.role);
            render();
            showToast('注册成功并已自动登录', 'success');
          } else {
            clearSession();
            state.user = null;
            state.profile = null;
            showInline('账号已创建，但初始化个人档案或加载数据失败。请直接切换到「组员登录」尝试登录，或联系组长检查数据库权限。', 'warn');
            showToast('账号已创建，但加载数据失败，请尝试重新登录', 'warn', 7000);
          }
        } else {
          showInline('注册请求已提交！请前往注册邮箱点击确认链接后，再返回「组员登录」登录。', 'success');
          showToast('注册请求已提交，请前往邮箱点击确认链接后登录', 'info', 7000);
        }
      } catch (err) {
        const message = err?.message || '注册失败，请检查邀请码、邮箱与网络连接';
        showInline(message, 'danger');
        showToast(message, 'error', 6500);
      } finally {
        btn.disabled = false;
        btn.textContent = '验证邀请码并注册';
      }
    });
  } else {
    mount.innerHTML = `
      <form id="recover-form">
        <p class="hint" style="margin-top:0;">本系统不提供管理员重置为固定弱密码功能。输入注册邮箱后，Supabase 将发送一次性自助重置链接。</p>
        <div class="field">
          <label for="rc-email">注册邮箱</label>
          <input id="rc-email" class="input" type="email" required placeholder="you@university.edu.cn" />
        </div>
        <button type="submit" class="btn btn-primary btn-block">发送密码重置邮件</button>
      </form>
    `;
    mount.querySelector('#recover-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type="submit"]');
      btn.disabled = true;
      try {
        await auth.resetPassword(mount.querySelector('#rc-email').value, `${window.location.origin}${window.location.pathname}`);
        showToast('若该邮箱已注册，重置链接已发送，请查收收件箱', 'success', 6000);
      } catch (err) {
        showToast(err.message || '发送失败', 'error');
      } finally {
        btn.disabled = false;
      }
    });
  }

  attachPasswordToggles(mount);
}

function formatShortMonthDay(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function renderSessionBar(session) {
  const options = state.sessions
    .map((s) => {
      const statusText = s.status === 'collecting' ? '收分中' : '已截止';
      return `<option value="${esc(s.id)}" ${String(s.id) === String(session?.id) ? 'selected' : ''}>${esc(s.title)}（${esc(s.speaker_name)} · ${formatShortMonthDay(s.scheduled_at)} · ${statusText}）</option>`;
    })
    .join('');

  return `
    <div class="session-bar">
      <div class="session-meta">
        <div class="session-meta-top">
          <select id="session-switcher" class="select" style="max-width:460px;font-weight:600;" aria-label="切换分享场次">
            ${options}
          </select>
          <span class="badge ${session.status === 'collecting' ? 'badge-collecting' : 'badge-closed'}">
            ${session.status === 'collecting' ? '收集评分中' : '已截止收分'}
          </span>
        </div>
        <div class="session-meta-sub">
          <span>主讲人：<strong>${esc(session.speaker_name)}</strong></span>
          <span>时间：${esc(formatDateTime(session.scheduled_at))}</span>
          ${session.venue ? `<span>地点：${esc(session.venue)}</span>` : ''}
          ${session.paper_url ? `<a href="${esc(session.paper_url)}" target="_blank" rel="noopener noreferrer" style="color:var(--primary);">论文链接 ↗</a>` : ''}
        </div>
      </div>
      <div class="session-controls">
        ${getPapersForSession(session?.id).length > 0 ? `<button type="button" class="btn btn-sm btn-primary" id="btn-open-session-pdf">查看本场论文 PDF</button>` : ''}
        <button type="button" class="btn btn-sm" id="btn-open-qr">扫码投屏</button>
        <button type="button" class="btn btn-sm" id="btn-open-blind">匿名反馈单</button>
      </div>
    </div>
  `;
}

function attachSessionBarEvents(container, session) {
  container.querySelector('#session-switcher')?.addEventListener('change', (e) => {
    state.activeSessionId = e.target.value;
    state.editingSessionId = null;
    state.justSubmittedSessionId = null;
    loadDraftForSession(getActiveSession());
    render();
  });
  container.querySelector('#btn-open-qr')?.addEventListener('click', () => openQrModal(session));
  container.querySelector('#btn-open-session-pdf')?.addEventListener('click', () => {
    const linked = getPapersForSession(session?.id);
    if (linked.length === 1) {
      openPaperPdf(linked[0]);
    } else if (linked.length > 1) {
      state.view = 'papers';
      render();
    }
  });
  container.querySelector('#btn-open-blind')?.addEventListener('click', () => openBlindedFeedbackModal(session));
}

function openMySubmissionModal(session, existing) {
  const weights = session.weights || getDefaultWeights();
  const total = computeWeightedScore(existing.scores, weights);
  const scoresHtml = DIMENSIONS.map((d) => {
    const val = existing.scores?.[d.key];
    return `
      <div class="summary-score-item">
        <span>${esc(d.label)} <span class="muted" style="font-size:12px;">(${esc(weights[d.key] ?? d.defaultWeight)}%)</span></span>
        <strong>${Number.isInteger(val) ? `${val} 分` : '—'}</strong>
      </div>
    `;
  }).join('');

  const tagsHtml = Array.isArray(existing.tags) && existing.tags.length > 0
    ? existing.tags.map((t) => `<span class="tag-chip active" style="cursor:default;">${esc(t)}</span>`).join('')
    : '<span class="muted">未选择标签</span>';

  openModal({
    title: '我填写的评分内容',
    wide: true,
    bodyHtml: `
      <div style="text-align:left;">
        <p class="muted" style="margin:0 0 12px;font-size:13px;">
          ${esc(session.title)} · 主讲人：${esc(session.speaker_name)} · 提交时间：${esc(formatDateTime(existing.updated_at || existing.created_at))}
        </p>
        <div class="summary-total-banner">
          <span>加权总分</span>
          <span>${total.toFixed(2)} / 10.00</span>
        </div>
        <div class="summary-score-grid">${scoresHtml}</div>
        <div style="margin-bottom:12px;">
          <div style="font-size:13px;font-weight:600;margin-bottom:6px;">快捷标签</div>
          <div class="tag-list">${tagsHtml}</div>
        </div>
        <div class="field" style="margin-bottom:10px;">
          <label>做得好的地方 / 亮点</label>
          <div class="modal-text-scroll-box">${esc(existing.strengths || '（未填写）')}</div>
        </div>
        <div class="field" style="margin-bottom:14px;">
          <label>建议或疑问</label>
          <div class="modal-text-scroll-box">${esc(existing.suggestions || '（未填写）')}</div>
        </div>
        <div style="display:flex;justify-content:flex-end;">
          <button type="button" class="btn btn-primary btn-sm" id="close-my-submission">关闭</button>
        </div>
      </div>
    `,
    onMount(dialog) {
      dialog.querySelector('#close-my-submission')?.addEventListener('click', closeModal);
    }
  });
}

function openSessionsListModal() {
  const rows = state.sessions
    .map((s) => {
      const submitted = state.ratings.some(
        (r) => String(r.session_id) === String(s.id) && String(r.user_id) === String(state.user?.id)
      );
      const active = String(s.id) === String(state.activeSessionId);
      const speaker = isSessionSpeaker(s);
      const statusBadge = speaker
        ? '<span class="badge badge-info">本人主讲</span>'
        : submitted
          ? '<span class="badge badge-collecting">已提交</span>'
          : s.status === 'collecting'
            ? '<span class="badge badge-warn">待评分</span>'
            : '<span class="badge badge-closed">已截止</span>';
      return `
        <button type="button" class="session-picker-item ${active ? 'active' : ''}" data-pick-session="${esc(s.id)}">
          <div>
            <div style="font-weight:700;color:var(--text);font-size:14px;">${esc(s.title)}</div>
            <div class="muted" style="font-size:12.5px;margin-top:2px;">主讲人：${esc(s.speaker_name)} · ${esc(formatDateTime(s.scheduled_at))}</div>
          </div>
          ${statusBadge}
        </button>
      `;
    })
    .join('');

  openModal({
    title: '选择论文分享场次',
    wide: true,
    bodyHtml: `
      <div class="session-picker-list">${rows || '<p class="empty-state">暂无场次</p>'}</div>
    `,
    onMount(dialog) {
      dialog.querySelectorAll('[data-pick-session]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.activeSessionId = btn.dataset.pickSession;
          state.editingSessionId = null;
          state.justSubmittedSessionId = null;
          loadDraftForSession(getActiveSession());
          closeModal();
          render();
        });
      });
    }
  });
}

function renderHomeView(main) {
  const leader = isLeader();
  const allSessions = state.sessions || [];
  // 智能排序：收分中置顶，同状态按时间倒序（最新在前）
  const sortedSessions = [...allSessions].sort((a, b) => {
    const aLive = a.status === 'collecting' ? 0 : 1;
    const bLive = b.status === 'collecting' ? 0 : 1;
    if (aLive !== bLive) return aLive - bLive;
    const ta = new Date(a.scheduled_at || a.created_at || 0).getTime() || 0;
    const tb = new Date(b.scheduled_at || b.created_at || 0).getTime() || 0;
    return tb - ta;
  });

  const collectingCount = allSessions.filter((s) => s.status === 'collecting').length;
  const closedCount = allSessions.length - collectingCount;

  const query = String(state.homeSearch || '').trim().toLowerCase();
  const filtered = sortedSessions.filter((s) => {
    if (state.homeFilter === 'collecting' && s.status !== 'collecting') return false;
    if (state.homeFilter === 'closed' && s.status === 'collecting') return false;
    if (query) {
      const hay = `${s.title || ''} ${s.speaker_name || ''} ${s.venue || ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  if (
    !state.homeSelectedSessionId ||
    !filtered.some((s) => String(s.id) === String(state.homeSelectedSessionId))
  ) {
    const preferred =
      filtered.find((s) => String(s.id) === String(state.activeSessionId)) ||
      filtered[0] ||
      sortedSessions[0] ||
      null;
    state.homeSelectedSessionId = preferred ? preferred.id : null;
  }

  const active =
    sortedSessions.find((s) => String(s.id) === String(state.homeSelectedSessionId)) ||
    filtered[0] ||
    null;

  const getMyRating = (sid) =>
    state.ratings.find(
      (r) => String(r.session_id) === String(sid) && String(r.user_id) === String(state.user?.id)
    );

  const activeIndex = active
    ? sortedSessions.findIndex((s) => String(s.id) === String(active.id)) + 1
    : 0;
  const activeCode = String(activeIndex).padStart(2, '0');
  const activeRatings = active
    ? state.ratings.filter((r) => String(r.session_id) === String(active.id))
    : [];
  const activeStats = active
    ? computeSessionStats(active, activeRatings, {
        profileRoleById: getProfileRoleMap(),
        profiles: state.profiles
      })
    : null;
  const activeMyRating = active ? getMyRating(active.id) : null;
  const activeWeights = active?.weights || getDefaultWeights();
  const activeMyScore = activeMyRating
    ? computeWeightedScore(activeMyRating.scores, activeWeights)
    : null;
  const activeSpeaker = active ? isSessionSpeaker(active) : false;
  const activeClosed = active ? active.status !== 'collecting' : false;
  const activeLocked = active ? Boolean(active.weights_locked || activeRatings.length > 0) : false;
  const activePapers = active ? getPapersForSession(active.id) : [];

  const progressPct =
    activeStats && activeStats.expectedCount > 0
      ? Math.min(100, Math.round((activeStats.n / activeStats.expectedCount) * 100))
      : 0;

  const mySubmittedTotal = allSessions.filter((s) => Boolean(getMyRating(s.id))).length;
  const myPendingCount = allSessions.filter(
    (s) => s.status === 'collecting' && !isSessionSpeaker(s) && !getMyRating(s.id)
  ).length;

  const dimGridHtml = active
    ? DIMENSIONS.map((d) => {
        const w = activeWeights[d.key] ?? d.defaultWeight;
        if (leader && activeStats) {
          const ds = activeStats.dimensionStats.find((x) => x.key === d.key);
          const avg = ds?.avg ?? null;
          const pct = avg !== null ? Math.min(100, Math.round(avg * 10)) : 0;
          return `
            <div class="rime-dim-card">
              <div class="rime-dim-top">
                <span>${esc(d.shortLabel)}</span>
                <span class="rime-mono">${esc(w)}%</span>
              </div>
              <div class="rime-dim-val">${avg !== null ? avg.toFixed(1) : '—'}</div>
              <div class="rime-bar-track"><div class="rime-bar-fill" style="width:${pct}%"></div></div>
            </div>
          `;
        }
        const myVal = activeMyRating?.scores?.[d.key];
        const hasVal = Number.isFinite(Number(myVal));
        const pct = hasVal ? Math.min(100, Math.round(Number(myVal) * 10)) : 0;
        return `
          <div class="rime-dim-card">
            <div class="rime-dim-top">
              <span>${esc(d.shortLabel)}</span>
              <span class="rime-mono">${esc(w)}%</span>
            </div>
            <div class="rime-dim-val">${hasVal ? Number(myVal).toFixed(0) + ' 分' : '待评'}</div>
            <div class="rime-bar-track"><div class="rime-bar-fill" style="width:${pct}%"></div></div>
          </div>
        `;
      }).join('')
    : '';

  const buildQueueItemsHtml = (items) => {
    if (!items.length) {
      return '<p class="empty-state" style="padding:28px 12px;">未找到匹配的分享场次</p>';
    }
    return items
      .map((s) => {
        const idx = sortedSessions.findIndex((x) => String(x.id) === String(s.id)) + 1;
        const code = String(idx).padStart(2, '0');
        const isSelected = active && String(s.id) === String(active.id);
        const closed = s.status !== 'collecting';
        const speaker = isSessionSpeaker(s);
        const myR = getMyRating(s.id);
        const sRatings = state.ratings.filter((r) => String(r.session_id) === String(s.id));
        const sStats = leader
          ? computeSessionStats(s, sRatings, {
              profileRoleById: getProfileRoleMap(),
              profiles: state.profiles
            })
          : null;
        const statusText = speaker
          ? '本人主讲'
          : closed
            ? '已截止'
            : myR
              ? '收分中 · 已交'
              : '收分中';
        const rightMeta =
          leader && sStats
            ? `均分 ${sStats.formattedAvg} · ${sStats.n}/${sStats.expectedCount}`
            : myR
              ? `我的评分 ${computeWeightedScore(myR.scores, s.weights || getDefaultWeights()).toFixed(2)}`
              : speaker
                ? '主讲免评'
                : closed
                  ? '未提交'
                  : '待评分';

        return `
          <button type="button" class="rime-queue-item ${isSelected ? 'active' : ''}" data-rime-select="${esc(s.id)}">
            <div class="rime-queue-top">
              <span class="rime-mono rime-queue-code">#${code} · ${esc(formatShortMonthDay(s.scheduled_at))}</span>
              <span class="rime-queue-pill ${!closed ? 'live' : ''}">${esc(statusText)}</span>
            </div>
            <div class="rime-queue-title">${esc(s.title)}</div>
            <div class="rime-queue-foot">
              <span>主讲：${esc(s.speaker_name)}</span>
              <span class="rime-mono">${esc(rightMeta)}</span>
            </div>
          </button>
        `;
      })
      .join('');
  };

  const primaryBtnLabel = activeMyRating
    ? '查看 / 修改我的评分'
    : activeClosed || activeSpeaker
      ? '查看本场详情'
      : '立即进入评分';

  main.innerHTML = `
    <div class="rime-home">
      <div class="rime-topbar">
        <div>
          <h2 class="rime-page-title">论文分享工作台</h2>
          <p class="rime-page-sub">${
            leader
              ? '选择右侧任意场次查看六维实时概况，可快捷新建、扫码投屏或管理收分状态'
              : '选择任意场次查看论文信息与维度权重，进入匿名评分或修改已提交评价'
          }</p>
        </div>

        <div class="rime-topbar-right">
          <div class="rime-filter-bar" role="tablist" aria-label="场次状态筛选">
            <button type="button" class="rime-filter-btn ${state.homeFilter === 'all' ? 'active' : ''}" data-rime-filter="all">全部场次 (${allSessions.length})</button>
            <button type="button" class="rime-filter-btn ${state.homeFilter === 'collecting' ? 'active' : ''}" data-rime-filter="collecting">收分中 (${collectingCount})</button>
            <button type="button" class="rime-filter-btn ${state.homeFilter === 'closed' ? 'active' : ''}" data-rime-filter="closed">已截止 (${closedCount})</button>
          </div>
          ${leader ? '<button type="button" class="btn btn-primary btn-sm rime-new-btn" id="btn-new-session">+ 新建场次</button>' : ''}
        </div>
      </div>

      <div class="rime-kpi-grid">
        <div class="rime-kpi-card">
          <div class="rime-kpi-head"><span>场次总览</span><span class="rime-mono">/01</span></div>
          <div class="rime-kpi-val">${allSessions.length} <small>场</small></div>
          <div class="rime-kpi-note live-text">● ${collectingCount} 场收分进行中</div>
        </div>
        ${
          leader
            ? `
          <div class="rime-kpi-card">
            <div class="rime-kpi-head"><span>当前场次加权均分</span><span class="rime-mono">/02</span></div>
            <div class="rime-kpi-val">${activeStats ? activeStats.formattedAvg : '—'}</div>
            <div class="rime-kpi-note">${activeStats ? `标准差 σ = ${activeStats.formattedStd} · n = ${activeStats.n}` : '暂无场次'}</div>
          </div>
          <div class="rime-kpi-card">
            <div class="rime-kpi-head"><span>本场提交进度</span><span class="rime-mono">/03</span></div>
            <div class="rime-kpi-val">${activeStats ? `${activeStats.n} / ${activeStats.expectedCount}` : '—'}</div>
            <div class="rime-bar-track" style="margin-top:8px;"><div class="rime-bar-fill" style="width:${progressPct}%"></div></div>
          </div>
        `
            : `
          <div class="rime-kpi-card">
            <div class="rime-kpi-head"><span>我已完成评分</span><span class="rime-mono">/02</span></div>
            <div class="rime-kpi-val">${mySubmittedTotal} <small>场</small></div>
            <div class="rime-kpi-note">对主讲人及其他成员严格匿名</div>
          </div>
          <div class="rime-kpi-card">
            <div class="rime-kpi-head"><span>待我评分场次</span><span class="rime-mono">/03</span></div>
            <div class="rime-kpi-val">${myPendingCount} <small>场</small></div>
            <div class="rime-kpi-note">${myPendingCount > 0 ? '点击下方场次即可快速打分' : '当前收分场次已全部完成'}</div>
          </div>
        `
        }
        <div class="rime-kpi-card">
          <div class="rime-kpi-head"><span>本场我的状态</span><span class="rime-mono">/04</span></div>
          <div class="rime-kpi-val sm">${
            !active
              ? '—'
              : activeSpeaker
                ? '本人主讲'
                : activeMyScore !== null
                  ? `已交 · ${activeMyScore.toFixed(2)}`
                  : activeClosed
                    ? '已截止'
                    : '待我评分'
          }</div>
          <div class="rime-kpi-note accent-text">${active ? `主讲人：${esc(active.speaker_name)}` : '请选择场次'}</div>
        </div>
      </div>

      ${
        allSessions.length === 0
          ? '<div class="card"><p class="empty-state">当前还没有任何论文分享场次。</p></div>'
          : `
        <div class="rime-bento-grid">
          <section class="rime-detail-card">
            ${
              active
                ? `
              <div>
                <div class="rime-detail-top">
                  <div class="rime-detail-badges">
                    <span class="rime-code-pill">场次 #${activeCode}</span>
                    <span class="badge ${activeSpeaker ? 'badge-info' : activeClosed ? 'badge-closed' : 'badge-collecting'}">
                      ${activeSpeaker ? '本人主讲' : activeClosed ? '已截止收分' : '收集评分中'}
                    </span>
                    ${leader && activeLocked ? '<span class="badge badge-warn">权重锁定</span>' : ''}
                  </div>
                  <span class="rime-mono rime-detail-meta">主讲：${esc(active.speaker_name)} · ${esc(formatDateTime(active.scheduled_at))}${active.venue ? ` · ${esc(active.venue)}` : ''}</span>
                </div>

                <h3 class="rime-detail-title">${esc(active.title)}</h3>
                <p class="rime-detail-hint">${
                  leader
                    ? '六维度实时均分与权重分布（选中右侧不同场次可即时联动切换）'
                    : activeMyRating
                      ? '以下为你本场已提交的六维打分（截止前随时可修改覆盖）'
                      : '以下为本场六维度评分权重预览，点击下方按钮进入匿名打分'
                }</p>

                <div class="rime-dim-grid">${dimGridHtml}</div>
              </div>

              <div class="rime-detail-actions">
                <div class="toolbar-row">
                  <button type="button" class="btn btn-primary" data-home-open-session="${esc(active.id)}">${primaryBtnLabel}</button>
                  ${
                    activePapers.length > 0
                      ? `<button type="button" class="btn btn-secondary btn-sm" data-home-open-pdf="${esc(active.id)}">查看论文 PDF（${activePapers.length}）</button>`
                      : ''
                  }
                  ${
                    leader
                      ? `
                        <button type="button" class="btn btn-secondary btn-sm" data-home-qr="${esc(active.id)}">扫码投屏</button>
                        <button type="button" class="btn btn-secondary btn-sm" data-home-blind="${esc(active.id)}">匿名反馈单</button>
                      `
                      : ''
                  }
                </div>
                ${
                  leader
                    ? `
                  <div class="toolbar-row">
                    <button type="button" class="btn btn-sm" data-edit-session="${esc(active.id)}">编辑场次</button>
                    <button type="button" class="btn btn-sm" data-toggle-status="${esc(active.id)}">${activeClosed ? '重新开放收分' : '截止收分'}</button>
                    <button type="button" class="btn btn-sm btn-ghost" style="color:var(--danger);" data-del-session="${esc(active.id)}" ${allSessions.length <= 1 ? 'disabled title="至少保留一场分享"' : ''}>删除</button>
                  </div>
                `
                    : ''
                }
              </div>
            `
                : '<p class="empty-state">当前筛选条件下暂无场次。</p>'
            }
          </section>

          <aside class="rime-queue-col" aria-label="分享场次队列">
            <div class="rime-queue-head">
              <span>分享场次队列（点击切换）</span>
              <span class="rime-mono" id="rime-queue-count">${filtered.length} ITEMS</span>
            </div>
            <div class="rime-queue-search-wrap">
              <input id="rime-queue-search" class="input rime-queue-search" type="search" value="${esc(state.homeSearch || '')}" placeholder="搜索论文标题、主讲人或地点…" aria-label="搜索分享场次" />
            </div>
            <div class="rime-queue-list" id="rime-queue-list">
              ${buildQueueItemsHtml(filtered)}
            </div>
          </aside>
        </div>
      `
      }
    </div>
  `;

  const bindQueueItemClicks = (rootEl) => {
    rootEl.querySelectorAll('[data-rime-select]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.homeSelectedSessionId = btn.dataset.rimeSelect;
        state.activeSessionId = btn.dataset.rimeSelect;
        renderHomeView(main);
      });
    });
  };
  bindQueueItemClicks(main);

  // 搜索框仅局部刷新右侧队列与计数，输入中文不丢焦点
  main.querySelector('#rime-queue-search')?.addEventListener('input', (e) => {
    state.homeSearch = e.target.value;
    const q = String(state.homeSearch || '').trim().toLowerCase();
    const nextList = sortedSessions.filter((s) => {
      if (state.homeFilter === 'collecting' && s.status !== 'collecting') return false;
      if (state.homeFilter === 'closed' && s.status === 'collecting') return false;
      if (q) {
        const hay = `${s.title || ''} ${s.speaker_name || ''} ${s.venue || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const listEl = main.querySelector('#rime-queue-list');
    const countEl = main.querySelector('#rime-queue-count');
    if (listEl) {
      listEl.innerHTML = buildQueueItemsHtml(nextList);
      bindQueueItemClicks(listEl);
    }
    if (countEl) countEl.textContent = `${nextList.length} ITEMS`;
  });

  main.querySelectorAll('[data-rime-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.homeFilter = btn.dataset.rimeFilter;
      renderHomeView(main);
    });
  });

  main.querySelectorAll('[data-home-open-session]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeSessionId = btn.dataset.homeOpenSession;
      state.editingSessionId = null;
      state.justSubmittedSessionId = null;
      loadDraftForSession(getActiveSession());
      state.view = 'rate';
      render();
      window.scrollTo({ top: 0, behavior: 'auto' });
    });
  });

  main.querySelectorAll('[data-home-open-pdf]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const linked = getPapersForSession(btn.dataset.homeOpenPdf);
      if (linked.length === 1) {
        openPaperPdf(linked[0]);
      } else {
        state.view = 'papers';
        render();
      }
    });
  });

  if (leader) {
    main.querySelector('#btn-new-session')?.addEventListener('click', () => openSessionEditorModal(null));

    main.querySelectorAll('[data-home-qr]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = state.sessions.find((x) => String(x.id) === btn.dataset.homeQr);
        if (s) openQrModal(s);
      });
    });

    main.querySelectorAll('[data-home-blind]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = state.sessions.find((x) => String(x.id) === btn.dataset.homeBlind);
        if (s) openBlindedFeedbackModal(s);
      });
    });

    main.querySelectorAll('[data-edit-session]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = state.sessions.find((x) => String(x.id) === btn.dataset.editSession);
        if (s) openSessionEditorModal(s);
      });
    });

    main.querySelectorAll('[data-toggle-status]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (btn.disabled) return;
        const s = state.sessions.find((x) => String(x.id) === btn.dataset.toggleStatus);
        if (!s) return;
        const nextStatus = s.status === 'collecting' ? 'closed' : 'collecting';
        btn.disabled = true;
        try {
          if (state.mode === 'sandbox') {
            s.status = nextStatus;
            persistSandboxState();
          } else {
            await db.updateSession(s.id, { status: nextStatus });
            await refreshSupabaseData();
          }
          await recordAudit(nextStatus === 'closed' ? 'CLOSE_SESSION' : 'REOPEN_SESSION', 'session', s.id, { title: s.title });
          render();
          showToast(nextStatus === 'closed' ? '场次已截止收分' : '场次已重新开放收分', 'success');
        } catch (err) {
          btn.disabled = false;
          showToast(err.message || '状态更新失败', 'error');
        }
      });
    });

    main.querySelectorAll('[data-del-session]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (btn.disabled || state.sessions.length <= 1) return;
        const s = state.sessions.find((x) => String(x.id) === btn.dataset.delSession);
        if (!s) return;
        if (!window.confirm(`确认删除场次「${s.title}」及其关联评分？此操作不可撤销。`)) return;
        btn.disabled = true;
        try {
          if (state.mode === 'sandbox') {
            state.sessions = state.sessions.filter((x) => String(x.id) !== String(s.id));
            state.ratings = state.ratings.filter((r) => String(r.session_id) !== String(s.id));
            state.activeSessionId = state.sessions[0]?.id || null;
            state.homeSelectedSessionId = state.activeSessionId;
            persistSandboxState();
          } else {
            await db.deleteSession(s.id);
            await refreshSupabaseData();
            state.homeSelectedSessionId = state.activeSessionId;
          }
          await recordAudit('DELETE_SESSION', 'session', s.id, { title: s.title });
          render();
          showToast('场次已删除', 'success');
        } catch (err) {
          btn.disabled = false;
          showToast(err.message || '删除场次失败', 'error');
        }
      });
    });
  }
}

function renderSubmissionSuccessView(main, session, existing) {
  const closed = session.status !== 'collecting';
  const weights = session.weights || getDefaultWeights();
  const weightedTotal = computeWeightedScore(existing.scores, weights);
  const submittedAt = formatDateTime(existing.updated_at || existing.created_at);

  main.innerHTML = `
    <div class="submission-success-shell" style="margin-top:26px;">
      <div class="card submission-success-card">
        <div class="success-icon-circle" aria-hidden="true">
          <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="20 6 9 17 4 12"></polyline>
          </svg>
        </div>
        <h1 class="submission-success-title" style="font-size:24px;">谢谢你的评价！</h1>
        <p class="submission-success-sub">评分已成功提交，你的反馈将匿名汇总给主讲人</p>

        <div class="submission-meta-list">
          <div class="submission-meta-row">
            <span class="submission-meta-label">分享场次</span>
            <span class="submission-meta-value">${esc(session.title)}</span>
          </div>
          <div class="submission-meta-row">
            <span class="submission-meta-label">主讲人</span>
            <span class="submission-meta-value">${esc(session.speaker_name)}</span>
          </div>
          <div class="submission-meta-row">
            <span class="submission-meta-label">提交时间</span>
            <span class="submission-meta-value">${esc(submittedAt)}</span>
          </div>
          ${
            Number.isFinite(weightedTotal)
              ? `<div class="submission-meta-row">
                   <span class="submission-meta-label">本次加权总分</span>
                   <span class="submission-meta-value"><span class="badge badge-collecting">${weightedTotal.toFixed(2)} / 10.00</span></span>
                 </div>`
              : ''
          }
        </div>

        <div class="submission-actions" style="gap:10px;">
          <button type="button" class="btn btn-primary btn-block" id="btn-view-my-submission">查看我填的结果</button>
          <button type="button" class="btn btn-block" id="btn-edit-my-submission" ${closed ? 'disabled' : ''}>重新填写</button>
          ${closed ? '<p class="submission-closed-note">该场次已截止，无法重新填写</p>' : ''}
          <button type="button" class="btn btn-secondary btn-block" id="btn-back-home">回到主页</button>
        </div>
      </div>
    </div>
  `;

  main.querySelector('#btn-view-my-submission')?.addEventListener('click', () => {
    openMySubmissionModal(session, existing);
  });

  main.querySelector('#btn-edit-my-submission')?.addEventListener('click', () => {
    if (closed) return;
    state.editingSessionId = session.id;
    state.justSubmittedSessionId = null;
    state.draft = {
      sessionId: session.id,
      scores: { ...createEmptyScores(), ...(existing.scores || {}) },
      tags: Array.isArray(existing.tags) ? [...existing.tags] : [],
      strengths: existing.strengths || '',
      suggestions: existing.suggestions || ''
    };
    renderRateView(main, session);
    window.scrollTo({ top: 0, behavior: 'auto' });
  });

  main.querySelector('#btn-back-home')?.addEventListener('click', () => {
    state.editingSessionId = null;
    state.justSubmittedSessionId = null;
    state.view = 'home';
    render();
    window.scrollTo({ top: 0, behavior: 'auto' });
  });
}

function renderRateView(main, session) {
  const weights = session.weights || getDefaultWeights();
  const speakerBlocked = isSessionSpeaker(session);
  const closedBlocked = session.status !== 'collecting';
  const readOnly = speakerBlocked || closedBlocked;
  const existing = state.ratings.find(
    (r) => String(r.session_id) === String(session.id) && String(r.user_id) === String(state.user?.id)
  );

  // 仅在刚完成本次提交时展示「谢谢你的评价！」成功页；从主页重新进入则直接打开评分表单（可查看或修改）
  if (existing && !speakerBlocked && String(state.justSubmittedSessionId) === String(session.id)) {
    renderSubmissionSuccessView(main, session, existing);
    return;
  }

  const selectedCount = DIMENSIONS.filter(
    (d) => Number.isInteger(state.draft.scores[d.key]) && state.draft.scores[d.key] >= 1 && state.draft.scores[d.key] <= 10
  ).length;
  const feedbackChars =
    countMeaningfulChars(state.draft.strengths) + countMeaningfulChars(state.draft.suggestions);
  const currentWeighted =
    selectedCount === DIMENSIONS.length ? computeWeightedScore(state.draft.scores, weights) : null;

  const dimensionsHtml = DIMENSIONS.map((d) => {
    const val = state.draft.scores[d.key];
    const buttons = Array.from({ length: 10 }, (_, idx) => idx + 1)
      .map(
        (score) => `
        <button type="button" class="score-btn ${val === score ? 'active' : ''}" data-dim="${d.key}" data-score="${score}" ${readOnly ? 'disabled' : ''} aria-pressed="${val === score}">
          ${score}
        </button>`
      )
      .join('');

    const inRange = (rangeStr) => {
      if (!Number.isInteger(val)) return false;
      const [lo, hi] = rangeStr.split('-').map(Number);
      return val >= lo && val <= hi;
    };

    const anchors = Object.entries(d.anchors)
      .map(
        ([range, desc]) => `
        <div class="anchor-item ${inRange(range) ? 'active' : ''}">
          <span class="anchor-range">${range}</span>
          <span>${esc(desc)}</span>
        </div>`
      )
      .join('');

    return `
      <div class="dimension-card ${Number.isInteger(val) ? 'selected' : 'unselected'}">
        <div class="dimension-top">
          <span class="dimension-name">${esc(d.label)}</span>
          <span class="dimension-weight">权重 ${esc(weights[d.key] ?? d.defaultWeight)}% · 当前：<strong>${Number.isInteger(val) ? `${val} 分` : '未选择'}</strong></span>
        </div>
        <p class="dimension-desc">${esc(d.description)}</p>
        <div class="score-picker" role="group" aria-label="${esc(d.label)}评分">${buttons}</div>
        <div class="anchor-grid">${anchors}</div>
      </div>
    `;
  }).join('');

  const tagsHtml = QUICK_TAGS.map((tag) => {
    const active = state.draft.tags.includes(tag);
    return `<button type="button" class="tag-chip ${active ? 'active' : ''}" data-tag="${esc(tag)}" ${readOnly ? 'disabled' : ''}>${esc(tag)}</button>`;
  }).join('');

  main.innerHTML = `
    <div class="rate-back-row">
      <button type="button" class="btn btn-secondary btn-sm" id="btn-rate-back-home">← 返回主页</button>
    </div>
    ${renderSessionBar(session)}

    ${speakerBlocked ? `<div class="alert alert-speaker-info"><strong>本人主讲场次：</strong>您是本场分享的主讲人，本页仅供查看，无需为自己评分。</div>` : ''}
    ${closedBlocked && !speakerBlocked ? `<div class="alert alert-warn"><strong>本场已截止收分：</strong>当前仅支持查看${existing ? '您已提交的评分' : '场次信息'}，不可再新增或修改。</div>` : ''}
    ${existing && !readOnly ? `<div class="alert alert-success">您已提交过本场评分（当前加权总分 ${computeWeightedScore(existing.scores, weights).toFixed(2)}），截止前修改并重新提交将覆盖更新。</div>` : ''}

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">六维度量化评分（无默认分，须逐项主动选择）</h2>
          <p class="card-subtitle">已选 ${selectedCount} / ${DIMENSIONS.length} 项${currentWeighted !== null ? ` · 实时加权总分：${currentWeighted.toFixed(2)}` : ''}</p>
        </div>
        <span class="badge badge-info">1–10 整数</span>
      </div>
      ${dimensionsHtml}
    </div>

    <div class="card">
      <h2 class="card-title" style="margin-bottom:6px;">快捷标签（可选）</h2>
      <div class="tag-list" style="margin-bottom:16px;">${tagsHtml}</div>

      <h2 class="card-title" style="margin-bottom:6px;">建设性文字反馈（必填）</h2>
      <p class="card-subtitle" style="margin-bottom:12px;">
        「建议或疑问」必填 ≥ ${CONFIG.MIN_SUGGESTION_CHARS} 字（当前 <strong id="sug-char-count" style="color:${countMeaningfulChars(state.draft.suggestions) >= CONFIG.MIN_SUGGESTION_CHARS ? 'var(--success)' : 'var(--warning)'};">${countMeaningfulChars(state.draft.suggestions)}</strong> / ${CONFIG.MIN_SUGGESTION_CHARS}），合计 ≥ ${CONFIG.MIN_FEEDBACK_CHARS} 字（当前 <strong id="total-char-count">${feedbackChars}</strong> / ${CONFIG.MIN_FEEDBACK_CHARS}）
      </p>
      <div class="form-row cols-2">
        <div class="field">
          <label for="fb-strengths">做得好的地方 / 亮点（选填）</label>
          <textarea id="fb-strengths" class="textarea" ${readOnly ? 'disabled' : ''} placeholder="例如：核心公式的维度推导非常直观，实验对比图清晰…">${esc(state.draft.strengths)}</textarea>
        </div>
        <div class="field">
          <label for="fb-suggestions">建议或疑问（必填 ≥ ${CONFIG.MIN_SUGGESTION_CHARS} 字）*</label>
          <textarea id="fb-suggestions" class="textarea" ${readOnly ? 'disabled' : ''} placeholder="例如：建议补充讨论该方法在长序列上的局限性；问：为何选择余弦退火？">${esc(state.draft.suggestions)}</textarea>
        </div>
      </div>
    </div>

    ${
      readOnly
        ? ''
        : `
      <div class="submit-bar">
        <div class="submit-status">
          维度：<strong>${selectedCount}/${DIMENSIONS.length}</strong> · 反馈：<strong>${feedbackChars}字</strong>
          ${currentWeighted !== null ? ` · 预览总分：<strong>${currentWeighted.toFixed(2)}</strong>` : ''}
        </div>
        <div class="toolbar-row">
          ${existing ? '<button type="button" class="btn btn-sm btn-ghost" id="btn-cancel-edit">取消修改</button>' : ''}
          <button type="button" class="btn btn-sm btn-dark-outline" id="btn-clear-draft">清空重填</button>
          <button type="button" class="btn btn-primary" id="btn-submit-rating" ${state.submitting ? 'disabled' : ''}>
            ${state.submitting ? '提交中…' : existing ? '更新评分' : '提交评分'}
          </button>
        </div>
      </div>
    `
    }
  `;

  main.querySelector('#btn-rate-back-home')?.addEventListener('click', () => {
    state.editingSessionId = null;
    state.justSubmittedSessionId = null;
    state.view = 'home';
    render();
    window.scrollTo({ top: 0, behavior: 'auto' });
  });
  attachSessionBarEvents(main, session);

  if (readOnly) return;

  main.querySelectorAll('.score-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const dim = btn.dataset.dim;
      const score = Number(btn.dataset.score);
      state.draft.scores[dim] = score;
      saveDraft();
      renderRateView(main, session);
    });
  });

  main.querySelectorAll('.tag-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tag = btn.dataset.tag;
      const idx = state.draft.tags.indexOf(tag);
      if (idx >= 0) state.draft.tags.splice(idx, 1);
      else state.draft.tags.push(tag);
      saveDraft();
      btn.classList.toggle('active');
    });
  });

  const updateFooterStatus = () => {
    const sugChars = countMeaningfulChars(state.draft.suggestions);
    const chars = countMeaningfulChars(state.draft.strengths) + sugChars;
    const sugEl = main.querySelector('#sug-char-count');
    if (sugEl) {
      sugEl.textContent = String(sugChars);
      sugEl.style.color = sugChars >= CONFIG.MIN_SUGGESTION_CHARS ? 'var(--success)' : 'var(--warning)';
    }
    const totalEl = main.querySelector('#total-char-count');
    if (totalEl) totalEl.textContent = String(chars);
    const bar = main.querySelector('.submit-status');
    if (bar) {
      bar.innerHTML = `维度：<strong>${selectedCount}/${DIMENSIONS.length}</strong> · 建议：<strong>${sugChars}/${CONFIG.MIN_SUGGESTION_CHARS}字</strong>${currentWeighted !== null ? ` · 预览总分：<strong>${currentWeighted.toFixed(2)}</strong>` : ''}`;
    }
  };

  main.querySelector('#fb-strengths')?.addEventListener('input', (e) => {
    state.draft.strengths = e.target.value;
    saveDraft();
    updateFooterStatus();
  });
  main.querySelector('#fb-suggestions')?.addEventListener('input', (e) => {
    state.draft.suggestions = e.target.value;
    saveDraft();
    updateFooterStatus();
  });

  main.querySelector('#btn-cancel-edit')?.addEventListener('click', () => {
    const cameFromSuccess = String(state.editingSessionId) === String(session.id);
    clearDraft(session.id);
    loadDraftForSession(session);
    state.editingSessionId = null;
    if (cameFromSuccess) {
      state.justSubmittedSessionId = session.id;
      renderRateView(main, session);
    } else {
      state.justSubmittedSessionId = null;
      state.view = 'home';
      render();
    }
    window.scrollTo({ top: 0, behavior: 'auto' });
    showToast('已取消修改，保留原评分', 'info');
  });

  main.querySelector('#btn-clear-draft')?.addEventListener('click', () => {
    clearDraft(session.id);
    state.draft = {
      sessionId: session.id,
      scores: createEmptyScores(),
      tags: [],
      strengths: '',
      suggestions: ''
    };
    renderRateView(main, session);
    showToast('已清空当前表单草稿', 'info');
  });

  main.querySelector('#btn-submit-rating')?.addEventListener('click', async () => {
    const check = validateRatingSubmission({
      session,
      userId: state.user?.id,
      scores: state.draft.scores,
      strengths: state.draft.strengths,
      suggestions: state.draft.suggestions,
      minFeedbackChars: CONFIG.MIN_FEEDBACK_CHARS,
      minSuggestionChars: CONFIG.MIN_SUGGESTION_CHARS
    });
    if (!check.valid) {
      showToast(check.errors[0], 'error', 6000);
      return;
    }

    state.submitting = true;
    const submitBtn = main.querySelector('#btn-submit-rating');
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = '提交中…';
    }

    const payload = {
      session_id: session.id,
      user_id: state.user.id,
      scores: { ...state.draft.scores },
      tags: [...state.draft.tags],
      strengths: state.draft.strengths.trim(),
      suggestions: state.draft.suggestions.trim()
    };

    try {
      if (state.mode === 'sandbox') {
        const now = new Date().toISOString();
        const existingIdx = state.ratings.findIndex(
          (r) => String(r.session_id) === String(session.id) && String(r.user_id) === String(state.user.id)
        );
        if (existingIdx >= 0) {
          state.ratings[existingIdx] = { ...state.ratings[existingIdx], ...payload, updated_at: now };
        } else {
          state.ratings.unshift({ id: genId(), ...payload, created_at: now, updated_at: now });
          session.weights_locked = true;
        }
        persistSandboxState();
      } else {
        const saved = await db.upsertRating(payload);
        const refreshed = await refreshSupabaseData({ silent: true });
        if (!refreshed && saved) {
          const idx = state.ratings.findIndex(
            (r) => String(r.session_id) === String(session.id) && String(r.user_id) === String(state.user.id)
          );
          if (idx >= 0) state.ratings[idx] = saved;
          else state.ratings.unshift(saved);
        }
      }
      clearDraft(session.id);
      state.editingSessionId = null;
      state.justSubmittedSessionId = session.id;
      state.view = 'rate';
      window.scrollTo({ top: 0, behavior: 'smooth' });
      showToast(existing ? '评分已成功更新！' : '谢谢你的评价！评分已提交成功', 'success');
    } catch (err) {
      // 提交失败时保留本地草稿！
      saveDraft();
      showToast(`提交失败（草稿已为你保留）：${err.message}`, 'error', 7000);
    } finally {
      state.submitting = false;
      render();
    }
  });
}

function renderAnalyticsView(main, session) {
  const sessionRatings = state.ratings.filter((r) => String(r.session_id) === String(session.id));
  const stats = computeSessionStats(session, sessionRatings, {
    profileRoleById: getProfileRoleMap(),
    profiles: state.profiles
  });
  const historical = computeHistoricalAverage(session.id, state.sessions, state.ratings);
  const delta =
    stats.overallAvg !== null && historical.avg !== null ? stats.overallAvg - historical.avg : null;

  const canRevealToMember =
    isLeader() ||
    session.status === 'closed' ||
    stats.n >= Number(session.min_reveal_count || CONFIG.DEFAULT_MIN_REVEAL_COUNT);

  if (!isLeader()) {
    main.innerHTML = `
      ${renderSessionBar(session)}
      <div class="card">
        <h2 class="card-title">成员视角权限说明</h2>
        <p class="card-subtitle" style="margin-top:6px;">
          根据课题组隐私规则，<strong>仅组长可查看全员实名评分明细</strong>。
          您可点击上方「<strong>匿名反馈单</strong>」查看已打乱并移除姓名/时间的公开反馈
          （需满足 <code>count &gt;= ${esc(session.min_reveal_count)}</code> 或场次已截止）。
        </p>
        <div class="toolbar-row" style="margin-top:12px;">
          <button type="button" class="btn btn-primary btn-sm" id="member-open-blind" ${canRevealToMember ? '' : 'disabled'}>
            查看匿名打乱反馈单
          </button>
          <span class="muted" style="font-size:12.5px;">您在本场已提交：${sessionRatings.length > 0 ? '是' : '否'}</span>
        </div>
      </div>
    `;
    attachSessionBarEvents(main, session);
    main.querySelector('#member-open-blind')?.addEventListener('click', () => openBlindedFeedbackModal(session));
    return;
  }

  // 组长视角：完整统计分析 + 实名核对表
  const tagHtml = stats.tagCounts.length
    ? stats.tagCounts
        .map(
          (t) =>
            `<span class="tag-cloud-pill ${t.count >= 2 ? 'hot' : ''}"><span>${esc(t.tag)}</span><em class="tag-cloud-count">×${t.count}</em></span>`
        )
        .join('')
    : '<span class="muted" style="font-size:13px;">暂无快捷标签</span>';

  const shortDimMap = {
    topic_value: '选题',
    method_depth: '方法',
    logic_clarity: '逻辑',
    slides_visual: 'PPT',
    qa_performance: '问答',
    critical_thinking: '批判'
  };
  const realNameRows = sessionRatings
    .map((r) => {
      const score = computeWeightedScore(r.scores, stats.weights);
      const role = getProfileRoleMap()[String(r.user_id)] || 'member';
      const subScoresHtml = DIMENSIONS.map((d) => {
        const val = r.scores?.[d.key];
        const shortName = shortDimMap[d.key] || d.shortLabel.slice(0, 2);
        return `<span class="subscore-pill">${esc(shortName)} <strong>${Number.isFinite(Number(val)) ? esc(val) : '—'}</strong></span>`;
      }).join('');
      const tagsHtml = (r.tags || []).length
        ? `<div class="tag-scroll-box">${(r.tags || []).map((t) => `<span class="badge badge-closed">${esc(t)}</span>`).join('')}</div>`
        : '—';
      return `
        <tr>
          <td style="white-space:nowrap;vertical-align:top;">
            <strong>${esc(getProfileName(r.user_id))}</strong>
            <span class="role-pill ${role === 'leader' ? 'leader' : ''}" style="margin-left:4px;">${role === 'leader' ? '组长' : '成员'}</span>
          </td>
          <td style="font-family:var(--font-mono);font-weight:700;vertical-align:top;">${score.toFixed(2)}</td>
          <td style="vertical-align:top;"><div class="subscore-grid">${subScoresHtml}</div></td>
          <td style="vertical-align:top;">${tagsHtml}</td>
          <td style="vertical-align:top;"><div class="text-scroll-box">${esc(r.strengths || '—')}</div></td>
          <td style="vertical-align:top;"><div class="text-scroll-box">${esc(r.suggestions || '—')}</div></td>
          <td class="muted" style="white-space:nowrap;vertical-align:top;">${esc(formatDateTime(r.updated_at))}</td>
          <td class="sticky-col-action" style="white-space:nowrap;vertical-align:top;">
            <button type="button" class="btn btn-sm" data-view-rating-detail="${esc(r.user_id)}">查看详情</button>
          </td>
        </tr>
      `;
    })
    .join('');

  main.innerHTML = `
    ${renderSessionBar(session)}

    ${stats.lowSampleWarning ? `<div class="alert alert-warn"><strong>低样本提示：</strong>${esc(stats.lowSampleWarning)}（当前已自动按 1 位小数呈现，防止过度解读精确度）。</div>` : ''}

    <div class="grid-kpi cols-3" style="margin-bottom:16px;">
      <div class="kpi-box">
        <div class="kpi-label">加权均分（± σ）</div>
        <div class="kpi-value">${stats.formattedAvg}</div>
        <div class="kpi-note">标准差 σ = ${stats.formattedStd} · n = ${stats.n} 份</div>
      </div>
      <div class="kpi-box">
        <div class="kpi-label">已交 / 应评（剔除主讲）</div>
        <div class="kpi-value">${stats.n} / ${stats.expectedCount}</div>
        <div class="kpi-note">成员 ${stats.submittedMemberCount} 份 · 组长 ${stats.submittedLeaderCount} 份</div>
      </div>
      <div class="kpi-box">
        <div class="kpi-label">最需关注维度（加权）</div>
        <div class="kpi-value" style="font-size:18px;">${stats.topAttention ? esc(stats.topAttention.shortLabel) : '—'}</div>
        <div class="kpi-note">${stats.topAttention ? `影响值 ${stats.topAttention.weightedImpact.toFixed(2)} = (10−${stats.topAttention.avg.toFixed(1)})×${stats.topAttention.weight}%` : '暂无数据'}</div>
      </div>
    </div>

    <div class="grid-2 equal" style="margin-bottom:16px;">
      <div class="card radar-card">
        <h3 class="card-title" style="margin-bottom:8px;">六维度均分雷达图</h3>
        ${renderRadarChartSvg(stats.dimensionStats)}
      </div>
      <div class="card">
        <h3 class="card-title" style="margin-bottom:10px;">加权总分分布</h3>
        ${renderDistributionChartSvg(stats.distribution, stats.n)}
        <div class="divider"></div>
        <h4 style="margin:0 0 10px;font-size:13.5px;">高频标签汇总</h4>
        <div class="tag-summary-cloud">${tagHtml}</div>
      </div>
    </div>

    <div class="grid-2 equal" style="margin-bottom:16px;">
      <div class="card">
        <h3 class="card-title" style="margin-bottom:6px;">分维度离散度（均分 ± σ）</h3>
        <p class="card-subtitle" style="margin-bottom:10px;">圆点为均分，色带为 1 个标准差波动区间</p>
        <div class="chart-list-fill">${renderStdDevBarsHtml(stats.dimensionStats, stats.decimals)}</div>
      </div>
      <div class="card">
        <h3 class="card-title" style="margin-bottom:6px;">优先改进维度排序</h3>
        <p class="card-subtitle" style="margin-bottom:10px;">结合「扣分 × 权重」排序：越靠前说明越拉低总分、越值得优先讲透</p>
        <div class="chart-list-fill">${renderAttentionBarsHtml(stats.attentionPriorities)}</div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">组长专属实名核对表（仅 leader 可见）</h3>
          <p class="card-subtitle">导出表格可用 Excel / WPS 直接打开；可查看每位成员的 6 项分项小分与完整评语</p>
        </div>
        <div class="toolbar-row">
          <button type="button" class="btn btn-sm" id="btn-export-leader-csv">导出实名 Excel</button>
          <button type="button" class="btn btn-sm btn-primary" id="btn-analytics-blind">导出匿名反馈单</button>
        </div>
      </div>
      ${
        sessionRatings.length === 0
          ? '<p class="empty-state">本场次暂未收到任何评分。</p>'
          : `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>评分人</th>
                <th>加权总分</th>
                <th>分项小分</th>
                <th>标签</th>
                <th>做得好的地方</th>
                <th>改进建议与追问</th>
                <th>更新时间</th>
                <th class="sticky-col-action">操作</th>
              </tr>
            </thead>
            <tbody>${realNameRows}</tbody>
          </table>
        </div>
      `
      }
    </div>
  `;

  attachSessionBarEvents(main, session);
  main.querySelectorAll('[data-view-rating-detail]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rating = sessionRatings.find((r) => String(r.user_id) === btn.dataset.viewRatingDetail);
      if (!rating) return;
      const rRole = getProfileRoleMap()[String(rating.user_id)] || 'member';
      const rTotal = computeWeightedScore(rating.scores, stats.weights);
      const rScoresHtml = DIMENSIONS.map((d) => {
        const val = rating.scores?.[d.key];
        return `
          <div class="summary-score-item">
            <span>${esc(d.label)} <span class="muted" style="font-size:12px;">(${esc(stats.weights[d.key] ?? d.defaultWeight)}%)</span></span>
            <strong>${Number.isFinite(Number(val)) ? `${esc(val)} 分` : '—'}</strong>
          </div>
        `;
      }).join('');
      const rTagsHtml = Array.isArray(rating.tags) && rating.tags.length > 0
        ? rating.tags.map((t) => `<span class="tag-chip active" style="cursor:default;">${esc(t)}</span>`).join('')
        : '<span class="muted">未选择标签</span>';
      openModal({
        title: `评分详情 · ${getProfileName(rating.user_id)}（${rRole === 'leader' ? '组长' : '成员'}）`,
        wide: true,
        bodyHtml: `
          <div style="text-align:left;">
            <p class="muted" style="margin:0 0 12px;font-size:13px;">
              ${esc(session.title)} · 主讲人：${esc(session.speaker_name)} · 更新时间：${esc(formatDateTime(rating.updated_at || rating.created_at))}
            </p>
            <div class="summary-total-banner">
              <span>加权总分</span>
              <span>${rTotal.toFixed(2)} / 10.00</span>
            </div>
            <div class="summary-score-grid">${rScoresHtml}</div>
            <div style="margin-bottom:12px;">
              <div style="font-size:13px;font-weight:600;margin-bottom:6px;">快捷标签</div>
              <div class="tag-list">${rTagsHtml}</div>
            </div>
            <div class="field" style="margin-bottom:10px;">
              <label>做得好的地方 / 亮点</label>
              <div class="modal-text-scroll-box">${esc(rating.strengths || '（未填写）')}</div>
            </div>
            <div class="field" style="margin-bottom:14px;">
              <label>改进建议与追问</label>
              <div class="modal-text-scroll-box">${esc(rating.suggestions || '（未填写）')}</div>
            </div>
            <div style="display:flex;justify-content:flex-end;">
              <button type="button" class="btn btn-primary btn-sm" id="close-rating-detail">关闭</button>
            </div>
          </div>
        `,
        onMount(dialog) {
          dialog.querySelector('#close-rating-detail')?.addEventListener('click', closeModal);
        }
      });
    });
  });
  main.querySelector('#btn-analytics-blind')?.addEventListener('click', () => openBlindedFeedbackModal(session));
  main.querySelector('#btn-export-leader-csv')?.addEventListener('click', () => {
    const dateStr = formatIsoDate();
    const shortLabels = {
      topic_value: '选题',
      method_depth: '方法',
      logic_clarity: '逻辑',
      slides_visual: 'PPT',
      qa_performance: '问答',
      critical_thinking: '批判'
    };
    const headers = [
      '评分人',
      '身份',
      '加权总分',
      ...DIMENSIONS.map((d) => shortLabels[d.key] || d.shortLabel),
      '标签',
      '做得好的地方',
      '改进建议与追问',
      '更新时间'
    ];
    const rows = sessionRatings.map((r) => [
      getProfileName(r.user_id),
      (getProfileRoleMap()[String(r.user_id)] || 'member') === 'leader' ? '组长' : '成员',
      Number(computeWeightedScore(r.scores, stats.weights).toFixed(2)),
      ...DIMENSIONS.map((d) => (r.scores?.[d.key] ?? '')),
      (r.tags || []).join(' / ') || '—',
      r.strengths || '—',
      r.suggestions || '—',
      formatDateTime(r.updated_at)
    ]);
    const bytes = buildXlsxBytes({
      sheetName: '实名评分汇总',
      title: `${session.title} · 实名评分汇总（主讲人：${session.speaker_name}）`,
      subtitle: `导出时间：${dateStr} · 共 ${rows.length} 份评分 · 仅组长可见（含加权总分与 6 项分项小分）`,
      headers,
      rows,
      colWidths: [14, 10, 12, 10, 10, 10, 10, 10, 10, 26, 38, 46, 18],
      colAlign: ['center', 'center', 'bold-center', 'center', 'center', 'center', 'center', 'center', 'center', 'left', 'left', 'left', 'center'],
      numericCols: [2, 3, 4, 5, 6, 7, 8]
    });
    downloadXlsxFile(`实名评分汇总_${sanitizeFilenamePart(session.title)}_${dateStr}.xlsx`, bytes);
    showToast('已导出实名评分汇总 Excel（WPS / Excel 可直接打开）', 'success');
  });
}

function generateInviteCode(role) {
  const prefix = role === 'leader' ? 'LDR' : 'MEM';
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let rand = '';
  if (window.crypto && window.crypto.getRandomValues) {
    const buf = new Uint8Array(6);
    window.crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length; i += 1) {
      rand += chars[buf[i] % chars.length];
    }
  } else {
    for (let i = 0; i < 6; i += 1) {
      rand += chars[Math.floor(Math.random() * chars.length)];
    }
  }
  return `${prefix}-${rand}-${new Date().getFullYear()}`;
}

async function copyTextToClipboard(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

function openCreateInviteModal() {
  openModal({
    title: '生成封闭邀请码',
    bodyHtml: `
      <form id="create-invite-form">
        <div class="field">
          <label for="inv-role">邀请码角色 *</label>
          <select id="inv-role" class="select">
            <option value="member">组员邀请码（member，默认 50 次）</option>
            <option value="leader">组长邀请码（leader，默认 1 次）</option>
          </select>
        </div>
        <div id="inv-leader-warning" class="alert alert-danger hidden" style="font-size:12.5px;">
          <strong>高权限安全提醒：</strong>组长邀请码仅限私发给管理员，切勿发大群。
        </div>
        <div class="form-row cols-2">
          <div class="field">
            <label for="inv-max-uses">最大使用人数 *</label>
            <input id="inv-max-uses" class="input" type="number" min="1" max="1000" required value="50" />
          </div>
          <div class="field">
            <label for="inv-note">备注（选填）</label>
            <input id="inv-note" class="input" maxlength="80" placeholder="例如：2026 春季组会" />
          </div>
        </div>
        <div class="modal-actions" style="display:flex;justify-content:flex-end;gap:8px;margin-top:16px;">
          <button type="button" class="btn btn-sm" id="inv-cancel">取消</button>
          <button type="submit" class="btn btn-primary btn-sm">立即生成</button>
        </div>
      </form>
    `,
    onMount(dialog) {
      const roleEl = dialog.querySelector('#inv-role');
      const maxUsesEl = dialog.querySelector('#inv-max-uses');
      const noteEl = dialog.querySelector('#inv-note');
      const warnEl = dialog.querySelector('#inv-leader-warning');

      roleEl.addEventListener('change', () => {
        if (roleEl.value === 'leader') {
          warnEl.classList.remove('hidden');
          maxUsesEl.value = '1';
          noteEl.placeholder = '例如：交接给副组长/管理员';
        } else {
          warnEl.classList.add('hidden');
          maxUsesEl.value = '50';
          noteEl.placeholder = '例如：2026 春季组会';
        }
      });

      dialog.querySelector('#inv-cancel')?.addEventListener('click', closeModal);

      dialog.querySelector('#create-invite-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const role = roleEl.value === 'leader' ? 'leader' : 'member';
        const maxUses = Math.max(1, Math.min(1000, Math.floor(Number(maxUsesEl.value) || (role === 'leader' ? 1 : 50))));
        const note = noteEl.value.trim() || (role === 'leader' ? '组长私发邀请码' : '组员邀请码');
        const code = generateInviteCode(role);
        const submitBtn = e.target.querySelector('button[type="submit"]');
        submitBtn.disabled = true;
        try {
          if (state.mode === 'sandbox') {
            state.inviteCodes.unshift({
              code,
              role,
              max_uses: maxUses,
              used_count: 0,
              expires_at: null,
              active: true,
              note,
              created_at: new Date().toISOString()
            });
            persistSandboxState();
          } else {
            await db.createInviteCode({ code, role, max_uses: maxUses, active: true, note });
            await refreshSupabaseData();
          }
          await recordAudit('CREATE_INVITE_CODE', 'invite_code', code, { role, max_uses: maxUses, note });
          closeModal();
          render();
          showToast(`已生成${role === 'leader' ? '组长' : '组员'}邀请码：${code}`, 'success', 6500);
        } catch (err) {
          showToast(err.message || '生成邀请码失败', 'error');
        } finally {
          submitBtn.disabled = false;
        }
      });
    }
  });
}

const AUDIT_ACTION_LABELS = Object.freeze({
  CREATE_INVITE_CODE: '生成邀请码',
  TOGGLE_INVITE_CODE: '切换邀请码状态',
  DISABLE_INVITE_CODE: '停用邀请码',
  ENABLE_INVITE_CODE: '启用邀请码',
  CREATE_SESSION: '新建场次',
  UPDATE_SESSION: '修改场次',
  DELETE_SESSION: '删除场次',
  CLOSE_SESSION: '截止收分',
  REOPEN_SESSION: '重新开放收分',
  EXPORT_LEADER_CSV: '导出实名表格',
  EXPORT_BLINDED_CSV: '导出匿名反馈单',
  EXPORT_ANONYMOUS_CSV: '导出匿名反馈单',
  EXPORT_JSON_BACKUP: '导出备份数据',
  CHANGE_USER_ROLE: '调整角色',
  ROLE_CHANGED: '调整角色',
  UPDATE_ROLE: '调整角色',
  MEMBER_REMOVED: '移出成员',
  member_removed: '移出成员',
  MEMBER_RESTORED: '恢复成员',
  member_restored: '恢复成员',
  UPLOAD_PAPER: '上传论文',
  DELETE_PAPER: '删除论文',
  SANDBOX_INIT: '初始化演示环境'
});

const AUDIT_TARGET_LABELS = Object.freeze({
  session: '场次',
  invite_code: '邀请码',
  profile: '成员',
  paper: '论文',
  rating: '评分',
  system: '系统'
});

const AUDIT_ENUM_LABELS = Object.freeze({
  collecting: '收分中',
  closed: '已截止',
  leader: '组长',
  member: '组员',
  active: '启用',
  removed: '已移出'
});

function formatAuditAction(action, detail = {}) {
  const key = String(action || '');
  if (key === 'TOGGLE_INVITE_CODE' && typeof detail?.active === 'boolean') {
    return detail.active ? '启用邀请码' : '停用邀请码';
  }
  return AUDIT_ACTION_LABELS[key] || '系统操作';
}

function formatAuditTarget(targetType) {
  const key = String(targetType || '');
  return AUDIT_TARGET_LABELS[key] || '记录';
}

function formatAuditDetail(action, detail) {
  if (!detail || typeof detail !== 'object') return '—';
  const parts = [];
  if (detail.title) {
    const statusText = detail.status ? `（${AUDIT_ENUM_LABELS[detail.status] || detail.status}）` : '';
    parts.push(`场次：${detail.title}${statusText}`);
  }
  if (detail.full_name) {
    parts.push(`成员：${detail.full_name}`);
  }
  if (detail.from && detail.to) {
    parts.push(`${AUDIT_ENUM_LABELS[detail.from] || detail.from} → ${AUDIT_ENUM_LABELS[detail.to] || detail.to}`);
  }
  if (detail.role) {
    parts.push(`角色：${AUDIT_ENUM_LABELS[detail.role] || detail.role}`);
  }
  if (detail.max_uses !== undefined && detail.max_uses !== null) {
    parts.push(`上限 ${detail.max_uses} 次`);
  }
  if (typeof detail.active === 'boolean') {
    parts.push(detail.active ? '状态：已启用' : '状态：已停用');
  }
  if (detail.count !== undefined && detail.count !== null) {
    parts.push(`共 ${detail.count} 份记录`);
  }
  if (detail.sessions !== undefined || detail.ratings !== undefined) {
    const s = detail.sessions ?? 0;
    const r = detail.ratings ?? 0;
    parts.push(`${s} 场分享 · ${r} 份评分`);
  }
  if (detail.note) {
    parts.push(`备注：${detail.note}`);
  }
  if (parts.length > 0) return parts.join(' · ');

  // 通用兜底：避免直接暴露 JSON 花括号与英文引号
  const fallback = Object.entries(detail)
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => {
      const val = AUDIT_ENUM_LABELS[v] || String(v);
      return `${k}：${val}`;
    });
  return fallback.length > 0 ? fallback.join(' · ') : '—';
}

function renderAdminView(main) {
  const memberRows = state.profiles
    .map((p) => {
      const isSelf = String(p.id) === String(state.user?.id);
      const isRemoved = p.status === 'removed';
      const nextRole = p.role === 'leader' ? 'member' : 'leader';
      return `
      <tr style="${isRemoved ? 'opacity:0.75;' : ''}">
        <td>
          <strong>${esc(p.full_name)}</strong>
          ${isSelf ? '<span class="muted" style="font-size:12px;">（当前登录）</span>' : ''}
        </td>
        <td>${esc(p.student_no || '—')}</td>
        <td>
          <span class="role-pill ${p.role === 'leader' ? 'leader' : ''}">${p.role === 'leader' ? '组长' : '成员'}</span>
          ${isRemoved ? '<span class="badge badge-danger" style="margin-left:4px;">已移出</span>' : ''}
        </td>
        <td style="white-space:nowrap;">
          ${
            isSelf
              ? '<span class="muted" style="font-size:12px;">不可调整或移出自己</span>'
              : isRemoved
                ? `<button type="button" class="btn btn-sm btn-primary" data-restore-member="${esc(p.id)}">恢复成员</button>`
                : `
                  <button type="button" class="btn btn-sm ${p.role === 'leader' ? 'btn-danger-outline' : 'btn-primary'}" data-change-role="${esc(p.id)}" data-next-role="${nextRole}">${p.role === 'leader' ? '设为组员' : '设为组长'}</button>
                  <button type="button" class="btn btn-sm btn-ghost" style="color:var(--danger);margin-left:4px;" data-remove-member="${esc(p.id)}">移出小组</button>
                `
          }
        </td>
      </tr>
    `;
    })
    .join('');

  const inviteRows = state.inviteCodes
    .map(
      (c) => `
      <tr>
        <td>
          <div class="invite-code-cell">
            <code style="font-weight:700;">${esc(c.code)}</code>
            <button type="button" class="btn btn-sm btn-ghost" data-copy-invite="${esc(c.code)}">复制</button>
          </div>
        </td>
        <td><span class="role-pill ${c.role === 'leader' ? 'leader' : ''}">${c.role === 'leader' ? '组长' : '组员'}</span></td>
        <td>${c.used_count} / ${c.max_uses}</td>
        <td><span class="badge ${c.active ? 'badge-collecting' : 'badge-closed'}">${c.active ? '启用中' : '已停用'}</span></td>
        <td>${esc(c.note || '—')}</td>
        <td style="white-space:nowrap;">
          <button type="button" class="btn btn-sm" data-toggle-invite="${esc(c.code)}">${c.active ? '停用' : '启用'}</button>
        </td>
      </tr>
    `
    )
    .join('');

  const HIDDEN_EXPORT_ACTIONS = new Set(['EXPORT_LEADER_CSV', 'EXPORT_BLINDED_CSV', 'EXPORT_ANONYMOUS_CSV']);
  const auditRows = state.auditLogs
    .filter((a) => !HIDDEN_EXPORT_ACTIONS.has(String(a.action || '').toUpperCase()))
    .slice(0, 10)
    .map((a) => {
      const actor = a.actor_id ? state.profiles.find((p) => String(p.id) === String(a.actor_id)) : null;
      const actorHtml = actor
        ? `<strong>${esc(actor.full_name)}</strong> <span class="role-pill ${actor.role === 'leader' ? 'leader' : ''}" style="margin-left:4px;">${actor.role === 'leader' ? '组长' : '成员'}</span>`
        : `<span class="muted">${a.actor_id ? '—' : '系统'}</span>`;
      return `
      <tr>
        <td class="muted" style="white-space:nowrap;">${esc(formatDateTime(a.created_at))}</td>
        <td style="white-space:nowrap;">${actorHtml}</td>
        <td style="white-space:nowrap;"><strong>${esc(formatAuditAction(a.action, a.detail))}</strong></td>
        <td class="text-wrap-cell" style="font-size:13px;color:var(--text-secondary);max-width:420px;">${esc(formatAuditDetail(a.action, a.detail))}</td>
      </tr>
    `;
    })
    .join('');

  main.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">成员与权限</h2>
          <p class="card-subtitle">直接在界面升降级组长/组员（无需打开 SQL Editor）；已禁止组长自行降级以防误锁</p>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>姓名</th><th>学号</th><th>当前角色</th><th>操作</th></tr></thead>
          <tbody>${memberRows || '<tr><td colspan="4" class="empty-state">暂无成员记录</td></tr>'}</tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">邀请码管理</h2>
          <p class="card-subtitle">新成员注册需使用有效邀请码；成员忘记密码请在登录页通过邮箱自助找回</p>
        </div>
        <button type="button" class="btn btn-sm btn-primary" id="btn-new-invite">+ 生成邀请码</button>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>邀请码</th><th>角色</th><th>已用 / 上限</th><th>状态</th><th>备注</th><th>操作</th></tr></thead>
          <tbody>${inviteRows || `<tr><td colspan="6" class="empty-state">${state.adminDataLoading ? '正在加载邀请码…' : '暂无邀请码'}</td></tr>`}</tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">数据安全备份（平时无需操作）</h2>
          <p class="card-subtitle">低频保险功能：仅在学期末存档、换届交接或修改系统前留底（不含账号与操作记录）。要看评分表格，请去「统计与实名总览」导出表格（CSV）。</p>
        </div>
      </div>
      <div class="toolbar-row">
        <button type="button" class="btn btn-sm" id="btn-export-json">下载数据存档</button>
        <label class="btn btn-sm" style="margin:0;">
          恢复存档（测试用）
          <input type="file" id="input-import-json" accept="application/json,.json" hidden />
        </label>
        ${
          state.mode === 'sandbox'
            ? `<button type="button" class="btn btn-sm btn-danger" id="btn-open-reset">清空演示数据（需输入 RESET）</button>`
            : `<span class="badge badge-info">已关闭一键清空（防误删）</span>`
        }
      </div>
    </div>

    <div class="card">
      <h2 class="card-title" style="margin-bottom:10px;">审计日志（最近 10 条，组长只读）</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>详情</th></tr></thead>
          <tbody>${auditRows || `<tr><td colspan="4" class="empty-state">${state.adminDataLoading ? '正在加载审计日志…' : '暂无审计记录'}</td></tr>`}</tbody>
        </table>
      </div>
    </div>
  `;

  main.querySelectorAll('[data-change-role]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetId = btn.dataset.changeRole;
      const nextRole = btn.dataset.nextRole === 'leader' ? 'leader' : 'member';
      if (String(targetId) === String(state.user?.id)) {
        showToast('为防止锁定后台，不允许调整当前登录账号的角色', 'warn');
        return;
      }
      const target = state.profiles.find((p) => String(p.id) === String(targetId));
      if (!target) return;
      const actionLabel = nextRole === 'leader' ? '设为组长' : '设为组员';
      if (!window.confirm(`确认将「${target.full_name}」${actionLabel}吗？`)) return;
      btn.disabled = true;
      try {
        const prevRole = target.role;
        if (state.mode === 'sandbox') {
          target.role = nextRole;
          persistSandboxState();
        } else {
          await db.updateUserRole(target.id, nextRole);
          await refreshSupabaseData();
        }
        await recordAudit('CHANGE_USER_ROLE', 'profile', target.id, {
          full_name: target.full_name,
          from: prevRole,
          to: nextRole
        });
        render();
        showToast(`已将「${target.full_name}」${actionLabel}`, 'success');
      } catch (err) {
        showToast(err.message || '角色更新失败', 'error', 6500);
      } finally {
        btn.disabled = false;
      }
    });
  });

  main.querySelectorAll('[data-remove-member]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.removeMember;
      if (String(targetId) === String(state.user?.id)) {
        showToast('不允许移出当前登录账号', 'warn');
        return;
      }
      const target = state.profiles.find((p) => String(p.id) === String(targetId));
      if (!target) return;
      openModal({
        title: `移出成员：${target.full_name}`,
        bodyHtml: `
          <div class="alert alert-warn" style="font-size:13.5px;line-height:1.6;">
            移出后对方将立即无法查看场次或提交评分，历史评分记录会保留，且随时可恢复。
          </div>
          <p class="muted" style="font-size:13px;margin:0 0 16px;">是否确认将「<strong>${esc(target.full_name)}</strong>」移出本小组？</p>
          <div style="display:flex;justify-content:flex-end;gap:8px;">
            <button type="button" class="btn btn-sm" id="rm-cancel">取消</button>
            <button type="button" class="btn btn-sm btn-danger" id="rm-confirm">确认移出</button>
          </div>
        `,
        onMount(dialog) {
          dialog.querySelector('#rm-cancel')?.addEventListener('click', closeModal);
          dialog.querySelector('#rm-confirm')?.addEventListener('click', async (e) => {
            const confirmBtn = e.currentTarget;
            confirmBtn.disabled = true;
            try {
              if (state.mode === 'sandbox') {
                target.status = 'removed';
                persistSandboxState();
              } else {
                await db.updateUserStatus(target.id, 'removed');
                await refreshSupabaseData();
              }
              await recordAudit('MEMBER_REMOVED', 'profile', target.id, { full_name: target.full_name });
              closeModal();
              render();
              showToast(`已将「${target.full_name}」移出小组`, 'success');
            } catch (err) {
              showToast(err.message || '移出成员失败', 'error', 6500);
            } finally {
              confirmBtn.disabled = false;
            }
          });
        }
      });
    });
  });

  main.querySelectorAll('[data-restore-member]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetId = btn.dataset.restoreMember;
      const target = state.profiles.find((p) => String(p.id) === String(targetId));
      if (!target) return;
      btn.disabled = true;
      try {
        if (state.mode === 'sandbox') {
          target.status = 'active';
          persistSandboxState();
        } else {
          await db.updateUserStatus(target.id, 'active');
          await refreshSupabaseData();
        }
        await recordAudit('MEMBER_RESTORED', 'profile', target.id, { full_name: target.full_name });
        render();
        showToast(`已恢复成员「${target.full_name}」`, 'success');
      } catch (err) {
        showToast(err.message || '恢复成员失败', 'error', 6500);
      } finally {
        btn.disabled = false;
      }
    });
  });

  main.querySelector('#btn-new-invite')?.addEventListener('click', () => {
    openCreateInviteModal();
  });

  main.querySelectorAll('[data-copy-invite]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const code = btn.dataset.copyInvite;
      const ok = await copyTextToClipboard(code);
      if (ok) {
        showToast(`已复制邀请码：${code}`, 'success');
      } else {
        showToast(`请手动复制：${code}`, 'info', 6000);
      }
    });
  });

  main.querySelectorAll('[data-toggle-invite]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const code = btn.dataset.toggleInvite;
      const item = state.inviteCodes.find((c) => c.code === code);
      if (!item) return;
      try {
        if (state.mode === 'sandbox') {
          item.active = !item.active;
          persistSandboxState();
        } else {
          await db.updateInviteCode(code, { active: !item.active });
          await refreshSupabaseData();
        }
        await recordAudit('TOGGLE_INVITE_CODE', 'invite_code', code, { active: !item.active });
        render();
        showToast(`邀请码 ${code} 已${item.active ? '启用' : '停用'}`, 'success');
      } catch (err) {
        showToast(err.message || '操作失败', 'error');
      }
    });
  });

  main.querySelector('#btn-export-json')?.addEventListener('click', () => {
    const backup = {
      schema_version: '2.0',
      exported_at: new Date().toISOString(),
      mode: state.mode,
      sessions: state.sessions,
      ratings: state.ratings,
      invite_codes: state.inviteCodes
    };
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `paper-review-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    recordAudit('EXPORT_JSON_BACKUP', 'system', 'all', { sessions: state.sessions.length, ratings: state.ratings.length });
    showToast('数据存档已下载', 'success');
  });

  main.querySelector('#input-import-json')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const check = validateBackupSchema(parsed);
      if (!check.valid) {
        throw new Error(check.error);
      }
      if (state.mode === 'sandbox') {
        state.sessions = parsed.sessions;
        state.ratings = parsed.ratings;
        if (Array.isArray(parsed.invite_codes)) state.inviteCodes = parsed.invite_codes;
        state.activeSessionId = state.sessions[0]?.id || null;
        persistSandboxState();
        render();
        showToast(`已恢复数据存档（${parsed.sessions.length} 场 / ${parsed.ratings.length} 条评分）`, 'success');
      } else {
        showToast('存档检查通过！为防止误覆盖线上数据，正式环境不会自动写入，如需恢复请联系管理员处理。', 'info', 7000);
      }
    } catch {
      showToast('存档格式不正确，未执行导入', 'error', 6500);
    } finally {
      e.target.value = '';
    }
  });

  main.querySelector('#btn-open-reset')?.addEventListener('click', openSandboxResetModal);
}

// ============================================================================
// 主渲染调度
// ============================================================================

function formatFileSize(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function getPapersForSession(sessionId) {
  if (!sessionId) return [];
  return (state.papers || []).filter((paper) => String(paper.session_id) === String(sessionId));
}

async function openPaperPdf(paper) {
  if (!paper) return;
  if (state.mode === 'sandbox') {
    showToast('仅本地演示模式，无法真实保存或预览 PDF（云端模式自动生成 5 分钟签名链接）', 'warn', 6500);
    return;
  }
  try {
    const signedUrl = await db.createSignedPaperUrl(paper.file_path, 300);
    window.open(signedUrl, '_blank', 'noopener,noreferrer');
  } catch (err) {
    showToast(err.message || '获取 PDF 链接失败', 'error', 6500);
  }
}

function openUploadPaperModal(defaultSessionId = '') {
  const sessionOptions = state.sessions
    .map(
      (s) =>
        `<option value="${esc(s.id)}" ${String(defaultSessionId) === String(s.id) ? 'selected' : ''}>${esc(s.title)}（${esc(s.speaker_name)}）</option>`
    )
    .join('');

  openModal({
    title: '上传论文 PDF',
    wide: true,
    bodyHtml: `
      <form id="upload-paper-form">
        ${state.mode === 'sandbox' ? '<div class="alert alert-warn" style="font-size:12.5px;">仅本地演示模式，无法真实保存 PDF 至云端。</div>' : ''}
        <div class="field">
          <label for="up-title">论文标题 *</label>
          <input id="up-title" class="input" required maxlength="160" placeholder="例如：Attention Is All You Need" />
        </div>
        <div class="field">
          <label for="up-file">选择 PDF 文件（仅 .pdf，最大 20 MB）*</label>
          <input id="up-file" class="input" type="file" accept=".pdf,application/pdf" required />
        </div>
        <div class="field">
          <label for="up-session">关联分享场次（选填）</label>
          <select id="up-session" class="select">
            <option value="">暂不绑定场次</option>
            ${sessionOptions}
          </select>
        </div>
        <div class="field">
          <label for="up-notes">备注（选填）</label>
          <textarea id="up-notes" class="textarea" rows="2" maxlength="300" placeholder="例如：重点阅读第 3 节方法推导与消融实验"></textarea>
        </div>
        <div class="toolbar-row" style="justify-content:flex-end;margin-top:14px;">
          <button type="button" class="btn btn-sm" id="up-cancel">取消</button>
          <button type="submit" class="btn btn-primary btn-sm">上传并入库</button>
        </div>
      </form>
    `,
    onMount(dialog) {
      const fileEl = dialog.querySelector('#up-file');
      const titleEl = dialog.querySelector('#up-title');
      fileEl?.addEventListener('change', () => {
        const f = fileEl.files?.[0];
        if (f && !titleEl.value.trim()) {
          titleEl.value = f.name.replace(/\.pdf$/i, '');
        }
      });
      dialog.querySelector('#up-cancel')?.addEventListener('click', closeModal);
      dialog.querySelector('#upload-paper-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const file = fileEl?.files?.[0];
        const title = titleEl.value.trim();
        const sessionId = dialog.querySelector('#up-session').value || null;
        const notes = dialog.querySelector('#up-notes').value.trim();
        const submitBtn = e.target.querySelector('button[type="submit"]');

        try {
          validatePaperFile(file);
        } catch (err) {
          showToast(err.message, 'error', 6000);
          return;
        }
        if (!title) {
          showToast('请填写论文标题', 'error');
          return;
        }

        submitBtn.disabled = true;
        submitBtn.textContent = '上传中…';
        try {
          if (state.mode === 'sandbox') {
            state.papers.unshift({
              id: genId(),
              title,
              session_id: sessionId,
              uploader_id: state.user.id,
              file_path: `sandbox/${genId()}.pdf`,
              file_name: file.name,
              file_size: file.size,
              mime_type: 'application/pdf',
              notes,
              created_at: new Date().toISOString()
            });
            persistSandboxState();
            closeModal();
            render();
            showToast('已添加至本地演示列表（仅本地演示模式，无法真实保存 PDF 至云端）', 'warn', 6500);
            return;
          }

          const filePath = await db.uploadPaperFile(file, state.user.id);
          await db.createPaperRecord({
            title,
            session_id: sessionId,
            uploader_id: state.user.id,
            file_path: filePath,
            file_name: file.name,
            file_size: file.size,
            mime_type: 'application/pdf',
            notes
          });
          await refreshSupabaseData();
          closeModal();
          render();
          showToast('论文 PDF 已上传并存入资料库', 'success');
        } catch (err) {
          showToast(err.message || '上传失败', 'error', 6500);
        } finally {
          submitBtn.disabled = false;
          submitBtn.textContent = '上传并入库';
        }
      });
    }
  });
}

function renderPapersView(main) {
  const sessionMap = new Map(state.sessions.map((s) => [String(s.id), s]));
  const cards = (state.papers || [])
    .map((paper) => {
      const linked = paper.session_id ? sessionMap.get(String(paper.session_id)) : null;
      const canManage = isLeader() || String(paper.uploader_id) === String(state.user?.id);
      const uploaderName = getProfileName(paper.uploader_id);
      const sessionOptions = state.sessions
        .map(
          (s) =>
            `<option value="${esc(s.id)}" ${String(paper.session_id) === String(s.id) ? 'selected' : ''}>${esc(s.title)}</option>`
        )
        .join('');

      return `
        <article class="paper-card">
          <div class="paper-card-main">
            <h3 class="paper-card-title">${esc(paper.title)}</h3>
            <div class="paper-card-meta">
              <span>${esc(paper.file_name)}</span>
              <span>${esc(formatFileSize(paper.file_size))}</span>
              <span>上传者：${esc(uploaderName === '未知成员' ? '组内成员' : uploaderName)}</span>
              <span>${esc(formatDateTime(paper.created_at))}</span>
              ${
                linked
                  ? `<span class="badge badge-collecting">已绑定：${esc(linked.title)}</span>`
                  : `<span class="badge badge-closed">未绑定场次</span>`
              }
            </div>
            ${paper.notes ? `<p class="paper-card-notes">${esc(paper.notes)}</p>` : ''}
          </div>
          <div class="paper-card-actions">
            ${
              isLeader()
                ? `<select class="select" style="font-size:12.5px;padding:6px 8px;max-width:190px;" data-bind-paper-session="${esc(paper.id)}" aria-label="绑定场次">
                    <option value="">未绑定场次</option>
                    ${sessionOptions}
                  </select>`
                : ''
            }
            <button type="button" class="btn btn-sm btn-primary" data-open-paper="${esc(paper.id)}">查看 / 下载 PDF</button>
            ${canManage ? `<button type="button" class="btn btn-sm btn-ghost" style="color:var(--danger);" data-delete-paper="${esc(paper.id)}">删除</button>` : ''}
          </div>
        </article>
      `;
    })
    .join('');

  main.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">论文资料库</h2>
          <p class="card-subtitle">单次上传、零重复存储：关联场次的 PDF 会同步显示在对应场次评分页；仅支持私有受控链接预览下载（≤ 20 MB）。</p>
        </div>
        <button type="button" class="btn btn-primary btn-sm" id="btn-upload-paper">+ 上传论文 PDF</button>
      </div>
      <div class="paper-list">
        ${cards || '<p class="empty-state">资料库暂无 PDF，点击右上角「+ 上传论文 PDF」添加第一篇论文。</p>'}
      </div>
    </div>
  `;

  main.querySelector('#btn-upload-paper')?.addEventListener('click', () => openUploadPaperModal(''));

  main.querySelectorAll('[data-open-paper]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const paper = state.papers.find((x) => String(x.id) === btn.dataset.openPaper);
      if (paper) openPaperPdf(paper);
    });
  });

  main.querySelectorAll('[data-bind-paper-session]').forEach((sel) => {
    sel.addEventListener('change', async () => {
      const paperId = sel.dataset.bindPaperSession;
      const nextSessionId = sel.value || null;
      const paper = state.papers.find((x) => String(x.id) === String(paperId));
      if (!paper) return;
      try {
        if (state.mode === 'sandbox') {
          paper.session_id = nextSessionId;
          persistSandboxState();
        } else {
          await db.updatePaperSession(paperId, nextSessionId);
          await refreshSupabaseData();
        }
        render();
        showToast(nextSessionId ? '已绑定到指定场次' : '已取消场次绑定', 'success');
      } catch (err) {
        showToast(err.message || '绑定场次失败', 'error', 6000);
      }
    });
  });

  main.querySelectorAll('[data-delete-paper]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const paper = state.papers.find((x) => String(x.id) === btn.dataset.deletePaper);
      if (!paper) return;
      openModal({
        title: '确认删除论文 PDF',
        bodyHtml: `
          <div class="alert alert-warn" style="font-size:13.5px;">
            将永久删除「<strong>${esc(paper.title)}</strong>」（${esc(paper.file_name)}）及云端 PDF 文件，此操作不可撤销。
          </div>
          <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">
            <button type="button" class="btn btn-sm" id="dp-cancel">取消</button>
            <button type="button" class="btn btn-sm btn-danger" id="dp-confirm">确认删除</button>
          </div>
        `,
        onMount(dialog) {
          dialog.querySelector('#dp-cancel')?.addEventListener('click', closeModal);
          dialog.querySelector('#dp-confirm')?.addEventListener('click', async (e) => {
            const confirmBtn = e.currentTarget;
            confirmBtn.disabled = true;
            try {
              if (state.mode === 'sandbox') {
                state.papers = state.papers.filter((x) => String(x.id) !== String(paper.id));
                persistSandboxState();
              } else {
                await db.deletePaper(paper.id, paper.file_path);
                await refreshSupabaseData();
              }
              closeModal();
              render();
              showToast('已删除论文 PDF', 'success');
            } catch (err) {
              showToast(err.message || '删除失败', 'error', 6500);
            } finally {
              confirmBtn.disabled = false;
            }
          });
        }
      });
    });
  });
}

function render() {
  const isAuthPage = !state.user || !state.profile;
  document.body.classList.toggle('is-auth-v35', isAuthPage);
  renderSetupBanner();
  renderHeader();

  const main = document.getElementById('main-content');
  if (!main) return;

  if (isAuthPage) {
    renderAuthView(main);
    return;
  }

  if (isRemovedUser()) {
    stopLivePolling();
    main.innerHTML = `
      <div class="auth-shell">
        <div class="card" style="text-align:center;padding:34px 24px;">
          <div class="alert alert-danger" style="font-size:14.5px;margin-bottom:20px;">
            该账号已被组长移出本小组，无法查看场次或提交评分
          </div>
          <button type="button" class="btn btn-primary btn-block" id="removed-logout-btn">退出登录</button>
        </div>
      </div>
    `;
    main.querySelector('#removed-logout-btn')?.addEventListener('click', async () => {
      if (state.mode === 'sandbox') {
        exitSandboxMode();
        return;
      }
      try {
        await auth.signOut();
      } catch {
        clearSession();
      }
      state.user = null;
      state.profile = null;
      state.profiles = [];
      state.sessions = [];
      state.ratings = [];
      state.inviteCodes = [];
      state.auditLogs = [];
      render();
      showToast('已安全退出登录', 'success');
    });
    return;
  }

  if (state.view === 'home') {
    stopLivePolling();
    renderHomeView(main);
    return;
  }

  if (state.view === 'papers') {
    stopLivePolling();
    renderPapersView(main);
    return;
  }

  if (state.view === 'admin' && isLeader()) {
    renderAdminView(main);
    return;
  }

  const session = getActiveSession();
  if (!session) {
    main.innerHTML = `
      <div class="card empty-state">
        <p>当前还没有任何论文分享场次。</p>
        ${isLeader() ? '<button type="button" class="btn btn-primary" id="empty-create-session">+ 创建第一场分享</button>' : '<p class="muted">请联系组长创建场次。</p>'}
      </div>
    `;
    main.querySelector('#empty-create-session')?.addEventListener('click', () => openSessionEditorModal(null));
    return;
  }

  if (state.view === 'analytics') {
    renderAnalyticsView(main, session);
  } else {
    renderRateView(main, session);
  }
  syncLivePolling();
}

// ============================================================================
// 启动流程
// ============================================================================

async function bootstrap() {
  const recovery = parseRecoveryFromUrl();
  if (isSupabaseConfigured()) {
    state.mode = 'supabase';
    if (recovery.errorDesc || recovery.errorCode) {
      clearRecoveryUrl();
      showToast(`邮件链接无效或已过期：${recovery.errorDesc || recovery.errorCode}`, 'error', 7000);
    } else if (recovery.isRecovery && recovery.accessToken) {
      state.recoveryToken = recovery.accessToken;
      state.loading = false;
      render();
      openResetPasswordModal(recovery.accessToken);
      return;
    } else if (recovery.isRecovery && !recovery.accessToken) {
      clearRecoveryUrl();
      showToast('密码重置链接缺少有效令牌，请重新发送重置邮件', 'error', 7000);
    }
    try {
      const saved = getStoredSession();
      if (saved?.access_token) {
        const nowSec = Math.floor(Date.now() / 1000);
        const exp = Number(saved.expires_at || 0);
        const hasFreshToken = Boolean(exp && exp - nowSec > 60);
        const cachedUser = saved.user?.id ? saved.user : null;

        if (hasFreshToken && cachedUser) {
          state.user = cachedUser;
          const ok = await refreshSupabaseData({ includeAdmin: false });
          if (ok) {
            state.view = resolvePostLoginView(state.profile?.role);
          } else {
            // 若并发请求因令牌失效返回 401/失败，兜底清理登录态
            clearSession();
            state.user = null;
            state.profile = null;
          }
        } else {
          const user = await auth.getUser();
          if (user?.id) {
            state.user = user;
            const ok = await refreshSupabaseData({ includeAdmin: false });
            if (ok) {
              state.view = resolvePostLoginView(state.profile?.role);
            }
          }
        }
      }
    } catch (err) {
      clearSession();
      showToast(`自动恢复登录态失败，请重新登录：${err.message}`, 'warn', 5500);
    }
  } else {
    state.mode = 'unconfigured';
  }
  state.loading = false;
  render();
}

bootstrap();
