/**
 * RFC-4180 CSV 生成与导出工具
 * - 包含 UTF-8 BOM (\uFEFF)，确保 Excel / WPS 打开中文不乱码
 * - 完整中和公式注入风险（CSV / Spreadsheet Formula Injection）
 */

const FORMULA_PREFIX_RE = /^[\s\uFEFF]*[=+\-@\t\r]/;

/**
 * 对单个单元格执行公式注入中和
 * 若文本（忽略前导空白或 BOM）以 = + - @ \t \r 开头，则在最前面加单引号 '
 * @param {unknown} value
 * @returns {string}
 */
export function neutralizeCsvFormula(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  const str = String(value);
  if (FORMULA_PREFIX_RE.test(str)) {
    return `'${str}`;
  }
  return str;
}

/**
 * 按 RFC-4180 转义单个字段
 * @param {unknown} value
 * @returns {string}
 */
export function escapeCsvCell(value) {
  const safe = neutralizeCsvFormula(value);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/**
 * 生成带 UTF-8 BOM 的 RFC-4180 CSV 字符串
 * @param {Array<string>} headers
 * @param {Array<Array<unknown>>} rows
 * @param {{ includeBom?: boolean, lineEnding?: string }} [options]
 * @returns {string}
 */
export function buildCsv(headers, rows, options = {}) {
  const { includeBom = true, lineEnding = '\r\n' } = options;
  const headerLine = headers.map(escapeCsvCell).join(',');
  const dataLines = rows.map((row) => row.map(escapeCsvCell).join(','));
  const body = [headerLine, ...dataLines].join(lineEnding);
  return includeBom ? `\uFEFF${body}` : body;
}

/**
 * 触发浏览器下载 CSV 文件
 * @param {string} filename
 * @param {string} csvContent
 */
export function downloadCsvFile(filename, csvContent) {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename.endsWith('.csv') ? filename : `${filename}.csv`;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
