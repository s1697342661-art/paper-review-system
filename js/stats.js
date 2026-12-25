/**
 * 纯函数统计与校验引擎（可被浏览器 ES Modules 与 Node.js node --test 直接引用）
 */

export const MIN_FEEDBACK_LENGTH = 8;
export const MIN_SUGGESTION_LENGTH = 6;

export const DIMENSIONS = Object.freeze([
  Object.freeze({
    key: 'topic_value',
    label: '选题价值与问题定义',
    shortLabel: '选题价值',
    defaultWeight: 15,
    description: '论文问题是否清晰、研究动机是否扎实、对课题组是否有启发。',
    anchors: Object.freeze({
      '1-3': '未说清研究问题，背景堆砌或偏离主题',
      '4-6': '能复述论文背景，但核心痛点与动机不够锐利',
      '7-8': '问题定义清晰，能说明为何该问题重要及已有工作不足',
      '9-10': '动机极具洞察力，准确串联课题组当前研究方向'
    })
  }),
  Object.freeze({
    key: 'method_depth',
    label: '方法理解与原理深度',
    shortLabel: '方法深度',
    defaultWeight: 20,
    description: '是否真正吃透核心算法、公式推导与关键假设。',
    anchors: Object.freeze({
      '1-3': '仅念摘要或翻译原文，无法解释关键步骤',
      '4-6': '交代了整体流程，但核心机制与假设说明含糊',
      '7-8': '核心公式/结构讲解准确，能用自己的语言复述原理',
      '9-10': '深入拆解关键设计权衡，并能对比替代方案的差异'
    })
  }),
  Object.freeze({
    key: 'logic_clarity',
    label: '讲解逻辑与表达清晰度',
    shortLabel: '讲解逻辑',
    defaultWeight: 20,
    description: '叙事主线是否连贯、重点是否突出、时间把控是否得当。',
    anchors: Object.freeze({
      '1-3': '跳跃混乱、照读讲稿或严重超时',
      '4-6': '结构基本完整，但重点分散或衔接生硬',
      '7-8': '起承转合清晰，重点突出，时间控制合理',
      '9-10': '叙事引人入胜，复杂概念由浅入深且节奏恰到好处'
    })
  }),
  Object.freeze({
    key: 'slides_visual',
    label: 'PPT 结构与可视化',
    shortLabel: 'PPT 结构',
    defaultWeight: 15,
    description: '版面可读性、图表重新绘制/标注质量与信息密度。',
    anchors: Object.freeze({
      '1-3': '满屏大段原文截图，字号过小难以辨认',
      '4-6': '页面整洁但缺乏结构化高亮或关键对比图',
      '7-8': '排版清晰，重点图表有标注，一页一核心观点',
      '9-10': '原创示意图精准直观，视觉层级极具专业学术水准'
    })
  }),
  Object.freeze({
    key: 'qa_performance',
    label: '现场问答表现',
    shortLabel: '现场问答',
    defaultWeight: 15,
    description: '面对听众提问的理解准确度与回应深度（坦诚态度可另选快捷标签「坦诚不硬编」）。',
    anchors: Object.freeze({
      '1-3': '回避问题或答非所问，难以理解提问意图',
      '4-6': '能回答表层问题，但面对深入追问时易卡壳',
      '7-8': '切题准确，能答清核心追问并给出合理依据',
      '9-10': '快速抓住提问本质，回应透彻并能有据扩展思考'
    })
  }),
  Object.freeze({
    key: 'critical_thinking',
    label: '批判性思考与局限分析',
    shortLabel: '批判思考',
    defaultWeight: 15,
    description: '能否独立审视论文实验边界、隐藏假设与可复现风险。',
    anchors: Object.freeze({
      '1-3': '全盘照收论文结论，未提及任何局限',
      '4-6': '仅泛泛重复作者自述的 Limitation',
      '7-8': '能指出 1–2 个具体实验缺口或潜在失效场景',
      '9-10': '提出犀利且可验证的质疑，并给出可落地的改进实验思路'
    })
  })
]);

export const QUICK_TAGS = Object.freeze([
  '动机清晰',
  '公式讲得透',
  '示意图很棒',
  '实验对比扎实',
  '节奏把控好',
  '批判性视角强',
  '坦诚不硬编',
  '节奏偏快',
  '细节过多',
  'PPT字号偏小',
  '缺少局限分析',
  '公式跳跃快',
  '问答待加强'
]);

export function getDefaultWeights() {
  const weights = {};
  for (const d of DIMENSIONS) {
    weights[d.key] = d.defaultWeight;
  }
  return weights;
}

export function createEmptyScores() {
  const scores = {};
  for (const d of DIMENSIONS) {
    scores[d.key] = null;
  }
  return scores;
}

export function validateWeights(weights) {
  if (!weights || typeof weights !== 'object' || Array.isArray(weights)) {
    return { valid: false, error: '权重配置格式无效', sum: 0 };
  }
  let sum = 0;
  for (const d of DIMENSIONS) {
    const raw = weights[d.key];
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 100) {
      return { valid: false, error: `「${d.shortLabel}」权重必须为 0–100 的整数`, sum };
    }
    sum += raw;
  }
  if (sum !== 100) {
    return { valid: false, error: `权重总和必须严格等于 100%（当前 ${sum}%）`, sum };
  }
  return { valid: true, sum };
}

export function countMeaningfulChars(text) {
  return String(text || '').replace(/\s+/g, '').length;
}

/**
 * 校验单份评分提交（运行时严格守卫）
 * - 强制要求 suggestions（建议或疑问）至少 >= minSuggestionChars（默认 6 字）
 * - 同时要求 strengths + suggestions 合计 >= minFeedbackChars（默认 8 字）
 */
export function validateRatingSubmission({
  session,
  userId,
  scores,
  strengths = '',
  suggestions = '',
  minFeedbackChars = MIN_FEEDBACK_LENGTH,
  minSuggestionChars = MIN_SUGGESTION_LENGTH
}) {
  const errors = [];

  if (!session) {
    errors.push('未找到对应分享场次');
    return { valid: false, errors };
  }

  if (session.status !== 'collecting') {
    errors.push('该场次已截止收分，当前无法提交或修改评分');
  }

  const speakerId = session.speaker_user_id ?? session.speakerUserId ?? null;
  if (!speakerId) {
    errors.push('该场次尚未绑定主讲人账号，请联系组长补充后再评分');
  } else if (userId && String(userId) === String(speakerId)) {
    errors.push('主讲人不能为自己的分享评分');
  }

  if (!scores || typeof scores !== 'object') {
    errors.push('请先完成全部 6 个维度的评分');
  } else {
    for (const d of DIMENSIONS) {
      const val = scores[d.key];
      if (val === null || val === undefined || val === '') {
        errors.push(`请为「${d.shortLabel}」选择 1–10 分`);
      } else if (typeof val !== 'number' || !Number.isInteger(val) || val < 1 || val > 10) {
        errors.push(`「${d.shortLabel}」分值必须为 1–10 的整数`);
      }
    }
  }

  const suggestionChars = countMeaningfulChars(suggestions);
  if (suggestionChars < minSuggestionChars) {
    errors.push(
      `请至少填写 ${minSuggestionChars} 个有效字符的具体「建议或疑问」（当前 ${suggestionChars} 字），不能只写表扬`
    );
  }

  const totalFeedbackChars = countMeaningfulChars(strengths) + suggestionChars;
  if (totalFeedbackChars < minFeedbackChars) {
    errors.push(
      `优点与建议合计至少需要 ${minFeedbackChars} 个有效字符（当前 ${totalFeedbackChars} 字）`
    );
  }

  return { valid: errors.length === 0, errors };
}

export function computeWeightedScore(scores, weights = getDefaultWeights()) {
  let total = 0;
  for (const d of DIMENSIONS) {
    const s = Number(scores?.[d.key]);
    const w = Number(weights?.[d.key] ?? d.defaultWeight);
    if (!Number.isFinite(s) || !Number.isFinite(w)) return NaN;
    total += s * (w / 100);
  }
  return total;
}

export function computeMean(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sum = values.reduce((acc, v) => acc + v, 0);
  return sum / values.length;
}

export function computeStdDev(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  if (values.length === 1) return 0;
  const mean = computeMean(values);
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

export function formatScore(value, sampleSize) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return sampleSize < 8 ? value.toFixed(1) : value.toFixed(2);
}

export function computeSessionStats(session, sessionRatings = [], options = {}) {
  const weights = session?.weights || getDefaultWeights();
  const speakerId = session?.speaker_user_id ?? session?.speakerUserId ?? null;
  const rawExpected = session?.expected_voter_ids ?? session?.expectedVoterIds ?? [];
  const profileRoleById = options.profileRoleById || {};

  const expectedSet = new Set(
    (Array.isArray(rawExpected) ? rawExpected : [])
      .map(String)
      .filter((id) => !speakerId || id !== String(speakerId))
  );

  const validRatings = sessionRatings.filter((r) => {
    const uid = String(r.user_id ?? r.userId ?? '');
    if (speakerId && uid && uid === String(speakerId)) return false;
    const wScore = computeWeightedScore(r.scores, weights);
    return Number.isFinite(wScore);
  });

  const n = validRatings.length;
  const weightedScores = validRatings.map((r) => computeWeightedScore(r.scores, weights));
  const overallAvg = computeMean(weightedScores);
  const overallStd = computeStdDev(weightedScores);
  const overallMin = n > 0 ? Math.min(...weightedScores) : null;
  const overallMax = n > 0 ? Math.max(...weightedScores) : null;

  let submittedMemberCount = 0;
  let submittedLeaderCount = 0;
  let submittedInExpectedCount = 0;
  for (const r of validRatings) {
    const uid = String(r.user_id ?? r.userId ?? '');
    const role = r.voter_role || profileRoleById[uid] || 'member';
    if (role === 'leader') submittedLeaderCount += 1;
    else submittedMemberCount += 1;
    if (expectedSet.has(uid)) submittedInExpectedCount += 1;
  }

  const activeProfiles = Array.isArray(options.profiles) ? options.profiles : null;
  const activeNonSpeakerIds = activeProfiles
    ? new Set(
        activeProfiles
          .filter((p) => p && p.status !== 'removed' && (!speakerId || String(p.id) !== String(speakerId)))
          .map((p) => String(p.id))
      )
    : null;

  const fallbackTarget = Number(session?.target_count ?? session?.targetCount ?? 0);
  const rawExpectedCount =
    expectedSet.size > 0
      ? expectedSet.size
      : activeNonSpeakerIds !== null
        ? activeNonSpeakerIds.size
        : fallbackTarget > 0
          ? fallbackTarget
          : 0;
  // 安全不变量：分母永不小于已有效提交人数，杜绝 3 / 1 等异常比例
  const expectedCount = Math.max(rawExpectedCount, n);

  const pendingCount =
    expectedSet.size > 0
      ? Math.max(0, expectedSet.size - submittedInExpectedCount)
      : Math.max(0, expectedCount - n);

  const completionRate =
    expectedCount > 0 ? Math.min(1, (expectedSet.size > 0 ? submittedInExpectedCount : n) / expectedCount) : 0;

  const dimensionStats = DIMENSIONS.map((d) => {
    const vals = validRatings.map((r) => Number(r.scores[d.key]));
    const avg = computeMean(vals);
    const std = computeStdDev(vals);
    const weight = Number(weights[d.key] ?? d.defaultWeight);
    const weightedImpact = avg !== null ? (10 - avg) * (weight / 100) : null;
    return {
      key: d.key,
      label: d.label,
      shortLabel: d.shortLabel,
      weight,
      avg,
      std,
      min: vals.length > 0 ? Math.min(...vals) : null,
      max: vals.length > 0 ? Math.max(...vals) : null,
      weightedImpact
    };
  });

  const attentionPriorities = computeAttentionPriorities(dimensionStats);

  const distribution = [
    { label: '1–4', min: 1, max: 4.9999, count: 0 },
    { label: '5–6', min: 5, max: 6.9999, count: 0 },
    { label: '7–8', min: 7, max: 8.9999, count: 0 },
    { label: '9–10', min: 9, max: 10.0001, count: 0 }
  ];
  for (const score of weightedScores) {
    const bucket = distribution.find((b) => score >= b.min && score <= b.max);
    if (bucket) bucket.count += 1;
  }

  const tagCountsMap = new Map();
  for (const r of validRatings) {
    const tags = Array.isArray(r.tags) ? r.tags : [];
    for (const t of tags) {
      const clean = String(t || '').trim();
      if (!clean) continue;
      tagCountsMap.set(clean, (tagCountsMap.get(clean) || 0) + 1);
    }
  }
  const tagCounts = [...tagCountsMap.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh-CN'));

  return {
    n,
    overallAvg,
    overallStd,
    overallMin,
    overallMax,
    expectedCount,
    submittedInExpectedCount,
    submittedMemberCount,
    submittedLeaderCount,
    pendingCount,
    completionRate,
    lowSampleWarning: n > 0 && n < 5 ? '样本量 < 5，仅供参考，避免过度解读' : null,
    decimals: n < 8 ? 1 : 2,
    formattedAvg: formatScore(overallAvg, n),
    formattedStd: overallStd !== null ? overallStd.toFixed(n < 8 ? 1 : 2) : '—',
    dimensionStats,
    attentionPriorities,
    topAttention: attentionPriorities[0] || null,
    distribution,
    tagCounts,
    weights
  };
}

export function computeAttentionPriorities(dimensionStats) {
  return dimensionStats
    .filter((d) => d.avg !== null && Number.isFinite(d.avg))
    .map((d) => ({
      ...d,
      weightedImpact: (10 - d.avg) * (d.weight / 100)
    }))
    .sort((a, b) => b.weightedImpact - a.weightedImpact || a.avg - b.avg);
}

export function computeHistoricalAverage(currentSessionId, allSessions = [], allRatings = []) {
  const otherSessions = allSessions.filter((s) => String(s.id) !== String(currentSessionId));
  const sessionMap = new Map(otherSessions.map((s) => [String(s.id), s]));

  const perSessionAvgs = [];
  let ratingCount = 0;

  for (const s of otherSessions) {
    const sRatings = allRatings.filter((r) => String(r.session_id ?? r.sessionId) === String(s.id));
    if (sRatings.length === 0) continue;
    const stats = computeSessionStats(s, sRatings);
    if (stats.n > 0 && stats.overallAvg !== null) {
      perSessionAvgs.push(stats.overallAvg);
      ratingCount += stats.n;
    }
  }

  if (sessionMap.has(String(currentSessionId))) {
    throw new Error('Historical average must exclude current session');
  }

  return {
    avg: computeMean(perSessionAvgs),
    sessionCount: perSessionAvgs.length,
    ratingCount
  };
}

export function deterministicShuffle(items, seedText = 'blinded') {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedText.length; i += 1) {
    h ^= seedText.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  const rand = () => {
    h += 0x6d2b79f5;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

const QUESTION_RE = /[?？]|为什么|为何|如何|怎么|是否|能否|假设|边界|复现|对比|局限/;

export function buildBlindedFeedbackSheet(session, rawRatings = [], options = {}) {
  const seed = options.seed || `${session?.id || 'session'}-blind-salt`;
  const shuffled = deterministicShuffle(rawRatings, seed);

  const entries = shuffled.map((r) => {
    const strengths = String(r.strengths || '').trim();
    const suggestions = String(r.suggestions || '').trim();
    const tags = Array.isArray(r.tags) ? r.tags.map((t) => String(t).trim()).filter(Boolean) : [];
    return {
      tags,
      strengths,
      suggestions
    };
  });

  const wellDone = [];
  const topImprovements = [];
  const openQuestions = [];

  for (const item of entries) {
    if (item.strengths) {
      wellDone.push(item.strengths);
    }
    if (item.suggestions) {
      if (QUESTION_RE.test(item.suggestions)) {
        openQuestions.push(item.suggestions);
      } else {
        topImprovements.push(item.suggestions);
      }
    }
  }

  return {
    label: '规则归类反馈单（非伪装 AI）',
    totalCount: entries.length,
    privacyNotice: '以下反馈已自动打乱顺序，并移除提交人姓名、账号 ID、精确时间与顺序编号。',
    wellDone,
    topImprovements,
    openQuestions,
    entries
  };
}

export function validateBackupSchema(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, error: '备份文件必须是 JSON 对象' };
  }
  const obj = payload;
  if (!Array.isArray(obj.sessions)) {
    return { valid: false, error: '缺少 sessions 数组字段' };
  }
  if (!Array.isArray(obj.ratings)) {
    return { valid: false, error: '缺少 ratings 数组字段' };
  }
  for (const s of obj.sessions) {
    if (!s || typeof s !== 'object' || !s.id || !s.title) {
      return { valid: false, error: 'sessions 中存在缺少 id 或 title 的记录' };
    }
    if (s.status && s.status !== 'collecting' && s.status !== 'closed') {
      return { valid: false, error: `场次「${s.title}」的 status 无效` };
    }
  }
  for (const r of obj.ratings) {
    if (!r || typeof r !== 'object' || !r.session_id || !r.scores || typeof r.scores !== 'object') {
      return { valid: false, error: 'ratings 中存在缺少 session_id 或 scores 的记录' };
    }
  }
  return { valid: true, data: obj };
}
