/**
 * 纯 SVG 数据可视化组件（零外部图表库依赖，清晰锐利、支持无障碍访问）
 * - 雷达图（6 维均分对比）
 * - 评分分布柱状图
 * - 标准差区间条（Avg ± σ）
 * - 加权关注影响条形图
 */

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 渲染 6 维雷达图 SVG
 * @param {Array<{ shortLabel: string, avg: number|null, weight: number }>} dimensionStats
 * @param {{ historicalAvgs?: Record<string, number|null> }} [options]
 * @returns {string}
 */
export function renderRadarChartSvg(dimensionStats, options = {}) {
  const width = 480;
  const height = 390;
  const cx = width / 2;
  const cy = height / 2 + 3;
  const radius = 86;
  const levels = [2, 4, 6, 8, 10];
  const n = dimensionStats.length;

  const pointAt = (index, value) => {
    const angle = (Math.PI * 2 * index) / n - Math.PI / 2;
    const r = (Math.max(0, Math.min(10, value)) / 10) * radius;
    return [cx + r * Math.cos(angle), cy + r * Math.sin(angle)];
  };

  const gridPolygons = levels
    .map((lvl) => {
      const pts = dimensionStats
        .map((_, i) => pointAt(i, lvl).map((c) => c.toFixed(1)).join(','))
        .join(' ');
      return `<polygon points="${pts}" fill="none" stroke="rgba(148,163,184,0.22)" stroke-width="1" />`;
    })
    .join('');

  const axes = dimensionStats
    .map((d, i) => {
      const [x, y] = pointAt(i, 10);
      const isTop = i === 0;
      const isBottom = i === Math.floor(n / 2) && n % 2 === 0;
      const isRight = x > cx + 8;
      const isLeft = x < cx - 8;
      const lx = isRight ? x + 26 : isLeft ? x - 26 : x;
      const adjY = isTop ? y - 34 : isBottom ? y + 36 : y;
      const anchor = isRight ? 'start' : isLeft ? 'end' : 'middle';
      const valText = d.avg !== null ? d.avg.toFixed(1) : '—';
      return `
        <line x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="rgba(148,163,184,0.26)" stroke-width="1" />
        <text x="${lx.toFixed(1)}" y="${(adjY - 4).toFixed(1)}" text-anchor="${anchor}" font-size="11.5" font-weight="600" fill="#f1f5f9">${escapeXml(d.shortLabel)}</text>
        <text x="${lx.toFixed(1)}" y="${(adjY + 12).toFixed(1)}" text-anchor="${anchor}" font-size="10.5" fill="#94a3b8">${valText} · ${d.weight}%</text>
      `;
    })
    .join('');

  const levelLabels = levels
    .filter((l) => l === 4 || l === 8 || l === 10)
    .map((l) => {
      const [, y] = pointAt(0, l);
      return `<text x="${cx + 6}" y="${(y + 3).toFixed(1)}" font-size="8.5" fill="#64748b" opacity="0.95">${l}</text>`;
    })
    .join('');

  const hasData = dimensionStats.some((d) => d.avg !== null);
  const dataPolygon = hasData
    ? (() => {
        const pts = dimensionStats
          .map((d, i) => pointAt(i, d.avg ?? 0).map((c) => c.toFixed(1)).join(','))
          .join(' ');
        const dots = dimensionStats
          .map((d, i) => {
            if (d.avg === null) return '';
            const [x, y] = pointAt(i, d.avg);
            return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4.4" fill="#38bdf8" stroke="#0f172a" stroke-width="1.8" />`;
          })
          .join('');
        return `<polygon points="${pts}" fill="rgba(56,189,248,0.22)" stroke="#38bdf8" stroke-width="2.2" stroke-linejoin="round" />${dots}`;
      })()
    : '';

  // 可选历史均值参考线
  let histPolygon = '';
  if (options.historicalAvgs) {
    const hasHist = dimensionStats.some((d) => Number.isFinite(options.historicalAvgs[d.key]));
    if (hasHist) {
      const pts = dimensionStats
        .map((d, i) =>
          pointAt(i, options.historicalAvgs[d.key] ?? 0)
            .map((c) => c.toFixed(1))
            .join(',')
        )
        .join(' ');
      histPolygon = `<polygon points="${pts}" fill="none" stroke="#818cf8" stroke-width="1.5" stroke-dasharray="4 3" opacity="0.85" />`;
    }
  }

  return `
    <svg class="chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="六维度评分雷达图">
      <title>六维度评分雷达图</title>
      ${gridPolygons}
      ${axes}
      ${levelLabels}
      ${histPolygon}
      ${dataPolygon}
    </svg>
  `;
}

/**
 * 渲染加权总分分布柱状图 SVG
 * @param {Array<{ label: string, count: number }>} distribution
 * @param {number} total
 * @returns {string}
 */
export function renderDistributionChartSvg(distribution, total) {
  const width = 340;
  const height = 180;
  const padLeft = 28;
  const padRight = 16;
  const padTop = 24;
  const padBottom = 34;
  const chartW = width - padLeft - padRight;
  const chartH = height - padTop - padBottom;
  const maxCount = Math.max(1, ...distribution.map((d) => d.count));
  const barGap = 18;
  const barW = (chartW - barGap * (distribution.length - 1)) / distribution.length;

  const palette = ['#fb7185', '#fbbf24', '#38bdf8', '#34d399'];

  const bars = distribution
    .map((bucket, idx) => {
      const h = (bucket.count / maxCount) * chartH;
      const x = padLeft + idx * (barW + barGap);
      const y = padTop + chartH - h;
      const pct = total > 0 ? Math.round((bucket.count / total) * 100) : 0;
      return `
        <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(h, 2).toFixed(1)}" rx="7" fill="${palette[idx % palette.length]}" opacity="${bucket.count > 0 ? '0.92' : '0.22'}" />
        <text x="${(x + barW / 2).toFixed(1)}" y="${(y - 6).toFixed(1)}" text-anchor="middle" font-size="11" font-weight="600" fill="#f1f5f9">${bucket.count}份${total > 0 ? ` (${pct}%)` : ''}</text>
        <text x="${(x + barW / 2).toFixed(1)}" y="${(height - 12).toFixed(1)}" text-anchor="middle" font-size="11" fill="#94a3b8">${escapeXml(bucket.label)}分</text>
      `;
    })
    .join('');

  return `
    <svg class="chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="加权总分分布柱状图">
      <title>加权总分分布柱状图</title>
      <line x1="${padLeft}" y1="${padTop + chartH}" x2="${width - padRight}" y2="${padTop + chartH}" stroke="rgba(148,163,184,0.28)" stroke-width="1" />
      ${bars}
    </svg>
  `;
}

/**
 * 渲染分维度标准差区间条（均分 ± σ）
 * @param {Array<{ shortLabel: string, avg: number|null, std: number|null, min: number|null, max: number|null, weight: number }>} dimensionStats
 * @param {number} decimals
 * @returns {string}
 */
export function renderStdDevBarsHtml(dimensionStats, decimals = 1) {
  return dimensionStats
    .map((d) => {
      if (d.avg === null) {
        return `
          <div class="stddev-row">
            <div class="stddev-label">
              <span>${escapeXml(d.shortLabel)}</span>
              <span class="muted">${d.weight}%</span>
            </div>
            <div class="stddev-track"><span class="muted" style="font-size:11px;padding-left:8px;">暂无数据</span></div>
            <div class="stddev-value">—</div>
          </div>
        `;
      }
      const std = d.std ?? 0;
      const low = Math.max(1, d.avg - std);
      const high = Math.min(10, d.avg + std);
      const leftPct = ((low - 1) / 9) * 100;
      const widthPct = Math.max(2, ((high - low) / 9) * 100);
      const meanPct = ((d.avg - 1) / 9) * 100;
      return `
        <div class="stddev-row">
          <div class="stddev-label">
            <span>${escapeXml(d.shortLabel)}</span>
            <span class="muted">${d.weight}%</span>
          </div>
          <div class="stddev-track" aria-label="${escapeXml(d.shortLabel)} 均分 ${d.avg.toFixed(decimals)}，标准差 ${std.toFixed(decimals)}">
            <div class="stddev-range" style="left:${leftPct.toFixed(1)}%;width:${widthPct.toFixed(1)}%"></div>
            <div class="stddev-mean-dot" style="left:${meanPct.toFixed(1)}%"></div>
          </div>
          <div class="stddev-value">
            <strong>${d.avg.toFixed(decimals)}</strong>
            <span class="muted">±${std.toFixed(decimals)}</span>
          </div>
        </div>
      `;
    })
    .join('');
}

/**
 * 渲染加权关注影响条形图（(10 - avg) * weight/100）
 * @param {Array<{ shortLabel: string, avg: number, weight: number, weightedImpact: number }>} priorities
 * @returns {string}
 */
export function renderAttentionBarsHtml(priorities) {
  if (!priorities || priorities.length === 0) {
    return '<p class="empty-inline">暂无足够数据计算关注优先级。</p>';
  }
  const maxImpact = Math.max(0.2, ...priorities.map((p) => p.weightedImpact));
  return priorities
    .map((p, idx) => {
      const pct = Math.min(100, (p.weightedImpact / maxImpact) * 100);
      return `
        <div class="impact-row">
          <div class="impact-meta">
            <span class="impact-rank ${idx === 0 ? 'top' : ''}">${idx + 1}</span>
            <span class="impact-name">${escapeXml(p.shortLabel)}</span>
            <span class="muted">均分 ${p.avg.toFixed(1)} · 权重 ${p.weight}%</span>
          </div>
          <div class="impact-bar-track">
            <div class="impact-bar-fill ${idx === 0 ? 'top' : ''}" style="width:${pct.toFixed(1)}%"></div>
          </div>
          <div class="impact-score">${p.weightedImpact.toFixed(2)}</div>
        </div>
      `;
    })
    .join('');
}
