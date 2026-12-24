import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DIMENSIONS,
  MIN_SUGGESTION_LENGTH,
  getDefaultWeights,
  createEmptyScores,
  validateWeights,
  validateRatingSubmission,
  computeWeightedScore,
  computeSessionStats,
  computeHistoricalAverage,
  computeAttentionPriorities,
  buildBlindedFeedbackSheet,
  validateBackupSchema,
  formatScore
} from '../js/stats.js';
import { neutralizeCsvFormula, escapeCsvCell, buildCsv } from '../js/csv.js';
import { encodeQrMatrix, renderQrSvg } from '../js/qr.js';

test('6 个独立维度存在且默认权重总和为 100', () => {
  assert.equal(DIMENSIONS.length, 6);
  const keys = DIMENSIONS.map((d) => d.key);
  assert.ok(keys.includes('qa_performance'));
  assert.ok(keys.includes('critical_thinking'));
  const w = getDefaultWeights();
  const check = validateWeights(w);
  assert.equal(check.valid, true);
  assert.equal(check.sum, 100);
});

test('权重校验拒绝非整数、超范围或总和不为 100', () => {
  const badSum = { ...getDefaultWeights(), topic_value: 20 };
  assert.equal(validateWeights(badSum).valid, false);

  const badFloat = { ...getDefaultWeights(), topic_value: 15.5, method_depth: 19.5 };
  assert.equal(validateWeights(badFloat).valid, false);

  const badNeg = { ...getDefaultWeights(), topic_value: -5, method_depth: 40 };
  assert.equal(validateWeights(badNeg).valid, false);
});

test('初始评分为全 null，禁止默认 8 分且未选择不可提交', () => {
  const empty = createEmptyScores();
  for (const d of DIMENSIONS) {
    assert.equal(empty[d.key], null);
  }
  const session = { id: 's1', status: 'collecting', speaker_user_id: 'u-speaker' };
  const check = validateRatingSubmission({
    session,
    userId: 'u-member',
    scores: empty,
    strengths: '讲解整体非常清晰有条理',
    suggestions: '建议补充长序列复杂度对比实验'
  });
  assert.equal(check.valid, false);
  assert.equal(check.errors.length, 6);
});

test('强制填写具体「建议或疑问」（>= 6 字符），仅写表扬必须被拒绝', () => {
  const session = { id: 's1', status: 'collecting', speaker_user_id: 'u-speaker' };
  const fullScores = {
    topic_value: 8,
    method_depth: 8,
    logic_clarity: 7,
    slides_visual: 8,
    qa_performance: 7,
    critical_thinking: 6
  };
  assert.equal(MIN_SUGGESTION_LENGTH, 6);

  // 仅写表扬、建议为空 -> 拒绝
  const praiseOnly = validateRatingSubmission({
    session,
    userId: 'u-member',
    scores: fullScores,
    strengths: '讲得非常好，逻辑清晰，图表漂亮！',
    suggestions: ''
  });
  assert.equal(praiseOnly.valid, false);
  assert.ok(praiseOnly.errors.some((e) => e.includes('建议或疑问')));

  // 建议不足 6 个有效字符 -> 拒绝
  const shortSuggestion = validateRatingSubmission({
    session,
    userId: 'u-member',
    scores: fullScores,
    strengths: '公式讲解很透彻',
    suggestions: '略快  了'
  });
  assert.equal(shortSuggestion.valid, false);

  // 建议 >= 6 字，合计 >= 8 字 -> 通过
  const valid = validateRatingSubmission({
    session,
    userId: 'u-member',
    scores: fullScores,
    strengths: '清晰',
    suggestions: '建议补充消融实验与误差棒说明'
  });
  assert.equal(valid.valid, true);
});

test('运行时守卫阻止未绑定主讲人账号、已截止场次提交与主讲人自评', () => {
  const fullScores = {
    topic_value: 9,
    method_depth: 9,
    logic_clarity: 9,
    slides_visual: 9,
    qa_performance: 9,
    critical_thinking: 9
  };

  const unboundRes = validateRatingSubmission({
    session: { id: 's1', status: 'collecting', speaker_user_id: null },
    userId: 'u-member',
    scores: fullScores,
    strengths: '推导很扎实',
    suggestions: '建议补充实验边界讨论'
  });
  assert.equal(unboundRes.valid, false);
  assert.ok(unboundRes.errors.some((e) => e.includes('绑定主讲人账号')));

  const closedRes = validateRatingSubmission({
    session: { id: 's1', status: 'closed', speaker_user_id: 'u-speaker' },
    userId: 'u-member',
    scores: fullScores,
    strengths: '这是一段合规长度的优点',
    suggestions: '这是一段合规长度的改进建议'
  });
  assert.equal(closedRes.valid, false);
  assert.ok(closedRes.errors.some((e) => e.includes('已截止')));

  const selfRes = validateRatingSubmission({
    session: { id: 's1', status: 'collecting', speaker_user_id: 'u-speaker' },
    userId: 'u-speaker',
    scores: fullScores,
    strengths: '这是一段合规长度的优点',
    suggestions: '这是一段合规长度的改进建议'
  });
  assert.equal(selfRes.valid, false);
  assert.ok(selfRes.errors.some((e) => e.includes('主讲人不能')));
});

test('历史均分严格排除当前场次', () => {
  const weights = getDefaultWeights();
  const s1 = { id: 's1', status: 'closed', weights };
  const s2 = { id: 's2', status: 'collecting', weights };
  const scoreAll = (v) => ({
    topic_value: v,
    method_depth: v,
    logic_clarity: v,
    slides_visual: v,
    qa_performance: v,
    critical_thinking: v
  });
  const ratings = [
    { session_id: 's1', user_id: 'u1', scores: scoreAll(6) },
    { session_id: 's2', user_id: 'u2', scores: scoreAll(10) }
  ];
  const hist = computeHistoricalAverage('s2', [s1, s2], ratings);
  assert.equal(hist.sessionCount, 1);
  assert.equal(hist.avg, 6);
});

test('统计口径：剔除主讲人、区分成员与组长份数、低样本警示与小数位数', () => {
  const session = {
    id: 's1',
    status: 'collecting',
    speaker_user_id: 'u-speaker',
    expected_voter_ids: ['u-leader', 'u-m1', 'u-m2', 'u-speaker'],
    weights: getDefaultWeights()
  };
  const scoreAll = (v) => ({
    topic_value: v,
    method_depth: v,
    logic_clarity: v,
    slides_visual: v,
    qa_performance: v,
    critical_thinking: v
  });
  const ratings = [
    { user_id: 'u-leader', scores: scoreAll(8) },
    { user_id: 'u-m1', scores: scoreAll(6) },
    { user_id: 'u-speaker', scores: scoreAll(10) }
  ];

  const stats = computeSessionStats(session, ratings, {
    profileRoleById: { 'u-leader': 'leader', 'u-m1': 'member', 'u-speaker': 'member' }
  });

  assert.equal(stats.n, 2);
  assert.equal(stats.expectedCount, 3);
  assert.equal(stats.submittedLeaderCount, 1);
  assert.equal(stats.submittedMemberCount, 1);
  assert.equal(stats.pendingCount, 1);
  assert.equal(stats.overallAvg, 7);
  assert.equal(stats.overallStd, 1);
  assert.ok(stats.lowSampleWarning.includes('样本量 < 5'));
  assert.equal(formatScore(7.123, 4), '7.1');
  assert.equal(formatScore(7.123, 8), '7.12');
});

test('加权关注优先级按 (10 - avg) * (weight / 100) 排序', () => {
  const priorities = computeAttentionPriorities([
    { key: 'a', shortLabel: '低权重低分', avg: 5, weight: 10 },
    { key: 'b', shortLabel: '高权重中分', avg: 7, weight: 40 }
  ]);
  assert.equal(priorities[0].key, 'b');
  assert.ok(Math.abs(priorities[0].weightedImpact - 1.2) < 1e-9);
  assert.ok(Math.abs(priorities[1].weightedImpact - 0.5) < 1e-9);
});

test('脱敏打乱主讲人反馈单不含身份/时间/顺序编号，且明确标注规则归类', () => {
  const raw = [
    { user_id: 'u1', voterName: '张三', created_at: '2026-12-01T10:00:00Z', tags: ['清晰'], strengths: '亮点A', suggestions: '建议增加对照表说明' },
    { user_id: 'u2', voterName: '李四', created_at: '2026-12-01T10:01:00Z', tags: ['逻辑好'], strengths: '亮点B', suggestions: '为什么没有对比基线？' },
    { user_id: 'u3', voterName: '王五', created_at: '2026-12-01T10:02:00Z', tags: [], strengths: '亮点C', suggestions: 'PPT字号可以更大一些' }
  ];
  const sheet = buildBlindedFeedbackSheet({ id: 'session-xyz' }, raw);
  assert.equal(sheet.label, '规则归类反馈单（非伪装 AI）');
  assert.equal(sheet.entries.length, 3);
  assert.equal(sheet.openQuestions.length, 1);
  assert.ok(sheet.openQuestions[0].includes('为什么'));
  for (const entry of sheet.entries) {
    assert.deepEqual(Object.keys(entry).sort(), ['strengths', 'suggestions', 'tags']);
    assert.equal('user_id' in entry, false);
    assert.equal('voterName' in entry, false);
    assert.equal('created_at' in entry, false);
  }
});

test('CSV 公式注入中和、RFC-4180 转义与 UTF-8 BOM', () => {
  assert.equal(neutralizeCsvFormula('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(neutralizeCsvFormula('+1+2'), "'+1+2");
  assert.equal(neutralizeCsvFormula('-cmd'), "'-cmd");
  assert.equal(neutralizeCsvFormula('@malicious'), "'@malicious");
  assert.equal(neutralizeCsvFormula('  =1+1'), "'  =1+1");
  assert.equal(neutralizeCsvFormula(9.25), '9.25');

  assert.equal(escapeCsvCell('含,逗号"引号"'), '"含,逗号""引号"""');
  const csv = buildCsv(['字段A', '字段B'], [['=1+1', '正常文本']]);
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes("'=1+1,正常文本"));
});

test('JSON 备份结构校验拒绝非法输入', () => {
  assert.equal(validateBackupSchema(null).valid, false);
  assert.equal(validateBackupSchema({ sessions: [] }).valid, false);
  assert.equal(validateBackupSchema({ sessions: [{ title: '无ID' }], ratings: [] }).valid, false);
  assert.equal(
    validateBackupSchema({
      sessions: [{ id: 's1', title: '测试场次', status: 'collecting' }],
      ratings: [{ session_id: 's1', scores: { topic_value: 8 } }]
    }).valid,
    true
  );
});

test('离线 ISO/IEC 18004 二维码编码器输出有效矩阵与 SVG', () => {
  const { size, modules } = encodeQrMatrix('https://example.edu.cn/?session=abc-123');
  assert.ok(size >= 21);
  assert.equal(modules[0][0], 1);
  assert.equal(modules[3][3], 1);
  assert.equal(modules[6][6], 1);
  const svg = renderQrSvg('https://example.edu.cn/?session=abc-123');
  assert.ok(svg.startsWith('<svg'));
  assert.ok(svg.includes('<path d='));
});

test('加权总分计算准确', () => {
  const score = computeWeightedScore(
    {
      topic_value: 10,
      method_depth: 8,
      logic_clarity: 8,
      slides_visual: 6,
      qa_performance: 8,
      critical_thinking: 6
    },
    getDefaultWeights()
  );
  assert.ok(Math.abs(score - 7.7) < 1e-9);
});
