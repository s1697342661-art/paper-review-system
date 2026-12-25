/**
 * 零依赖纯前端 OOXML (.xlsx) 生成与导出工具
 * - 无任何外部 CDN 或第三方库，100% 离线可用（GitHub Pages / 本地静态部署）
 * - 使用 UTF-8 CRC32 + STORE ZIP 构建标准 .xlsx，WPS Office 与 Microsoft Excel 均无警告打开
 * - 所有文本以 inlineStr 写入（不会触发公式执行），并对危险控制字符与 XML 实体做严格转义
 */

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// Precomputed CRC32 lookup table (IEEE 802.3)
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const textEncoder = new TextEncoder();

function encodeUtf8(str) {
  return textEncoder.encode(str);
}

function getDosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  return { dosDate, dosTime };
}

/**
 * 构建无压缩 STORE ZIP（支持 UTF-8 文件名与完整 CRC32）
 * @param {Array<{ name: string, data: string | Uint8Array }>} entries
 * @returns {Uint8Array}
 */
function buildStoreZip(entries) {
  const { dosDate, dosTime } = getDosDateTime();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encodeUtf8(entry.name);
    const dataBytes = entry.data instanceof Uint8Array ? entry.data : encodeUtf8(String(entry.data));
    const crc = crc32(dataBytes);
    const size = dataBytes.length;

    // Local file header (30 bytes + name)
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); // signature
    lv.setUint16(4, 20, true); // version needed to extract (2.0)
    lv.setUint16(6, 0x0800, true); // UTF-8 flag
    lv.setUint16(8, 0, true); // compression method: 0 (STORE)
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // extra length
    local.set(nameBytes, 30);

    localParts.push(local, dataBytes);

    // Central directory header (46 bytes + name)
    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true); // signature
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 flag
    cv.setUint16(10, 0, true); // STORE
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // extra length
    cv.setUint16(32, 0, true); // comment length
    cv.setUint16(34, 0, true); // disk start
    cv.setUint16(36, 0, true); // internal attrs
    cv.setUint32(38, 0, true); // external attrs
    cv.setUint32(42, offset, true); // local header offset
    central.set(nameBytes, 46);

    centralParts.push(central);
    offset += local.length + dataBytes.length;
  }

  let centralSize = 0;
  for (const part of centralParts) centralSize += part.length;

  // End of central directory (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalSize = offset + centralSize + eocd.length;
  const result = new Uint8Array(totalSize);
  let pos = 0;
  for (const p of localParts) {
    result.set(p, pos);
    pos += p.length;
  }
  for (const p of centralParts) {
    result.set(p, pos);
    pos += p.length;
  }
  result.set(eocd, pos);
  return result;
}

function escapeXml(value) {
  return String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colIndexToLetter(index) {
  let n = index + 1;
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function sanitizeSheetName(name) {
  const cleaned = String(name || 'Sheet1')
    .replace(/[\\/*?:[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || 'Sheet1').slice(0, 31);
}

/**
 * 清理下载文件名中的非法字符，保留中文
 * @param {string} str
 * @returns {string}
 */
export function sanitizeFilenamePart(str) {
  return String(str || '')
    .replace(/[\\/:*?"<>|\r\n]+/g, ' ')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48) || '未命名';
}

/**
 * 返回本地 YYYY-MM-DD 日期字符串
 * @param {Date} [date]
 * @returns {string}
 */
export function formatIsoDate(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 估算文本显示宽度（中文/全角字符约占 2 个字符宽度）
 * @param {string} str
 * @returns {number}
 */
function visualWidth(str) {
  let w = 0;
  for (const ch of String(str || '')) {
    const code = ch.codePointAt(0);
    w += code > 0x7f ? 2 : 1;
  }
  return w;
}

/**
 * 根据内容长度、显式换行和列宽估算行高（单位：pt），防止长文本在 WPS/Excel 中被截断
 */
function estimateRowHeight(cells, colWidths) {
  let maxLines = 1;
  for (let i = 0; i < cells.length; i += 1) {
    const raw = cells[i] === null || cells[i] === undefined ? '' : String(cells[i]);
    if (!raw) continue;
    const width = Math.max(8, Number(colWidths[i] || 18));
    // 保守估算：减去边距后，单行能容纳的 ASCII 等效字符数约为 width * 0.92
    const charsPerLine = Math.max(6, width * 0.92);
    const paragraphs = raw.split(/\r\n|\r|\n/);
    let totalLines = 0;
    for (const p of paragraphs) {
      const w = visualWidth(p);
      totalLines += Math.max(1, Math.ceil(w / charsPerLine));
    }
    if (totalLines > maxLines) {
      maxLines = totalLines;
    }
  }
  // 单行高 24pt，多行按 16.5pt/行 + 上下留白 10pt，最高限制 320pt（Excel 单行上限 409pt）
  return Math.min(320, Math.max(24, Math.ceil(maxLines * 16.5 + 10)));
}

function buildStylesXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="5">
    <font>
      <sz val="11"/>
      <color rgb="FF0F172A"/>
      <name val="Microsoft YaHei"/>
      <charset val="134"/>
    </font>
    <font>
      <b/>
      <sz val="14"/>
      <color rgb="FF0F172A"/>
      <name val="Microsoft YaHei"/>
      <charset val="134"/>
    </font>
    <font>
      <sz val="10"/>
      <color rgb="FF64748B"/>
      <name val="Microsoft YaHei"/>
      <charset val="134"/>
    </font>
    <font>
      <b/>
      <sz val="11"/>
      <color rgb="FFFFFFFF"/>
      <name val="Microsoft YaHei"/>
      <charset val="134"/>
    </font>
    <font>
      <b/>
      <sz val="11"/>
      <color rgb="FF0F172A"/>
      <name val="Microsoft YaHei"/>
      <charset val="134"/>
    </font>
  </fonts>
  <fills count="6">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEFF6FF"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF2563EB"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFFFFFF"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="3">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
    <border>
      <left style="thin"><color rgb="FF1D4ED8"/></left>
      <right style="thin"><color rgb="FF1D4ED8"/></right>
      <top style="thin"><color rgb="FF1D4ED8"/></top>
      <bottom style="thin"><color rgb="FF1D4ED8"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="10">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="3" fillId="4" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="left" vertical="top" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="left" vertical="top" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="4" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="4" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center" wrapText="1"/>
    </xf>
  </cellXfs>
  <cellStyles count="1">
    <cellStyle name="Normal" xfId="0" builtinId="0"/>
  </cellStyles>
</styleSheet>`;
}

function buildCellXml(ref, value, styleId, isNumeric = false) {
  if (isNumeric && value !== null && value !== undefined && value !== '') {
    const num = Number(value);
    if (Number.isFinite(num)) {
      return `<c r="${ref}" s="${styleId}"><v>${num}</v></c>`;
    }
  }
  const text = value === null || value === undefined ? '' : String(value);
  return `<c r="${ref}" s="${styleId}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
}

/**
 * 构建格式化后的 .xlsx 文件字节流
 * @param {object} opts
 * @param {string} opts.sheetName
 * @param {string} opts.title
 * @param {string} opts.subtitle
 * @param {string[]} opts.headers
 * @param {Array<Array<unknown>>} opts.rows
 * @param {number[]} [opts.colWidths]
 * @param {Array<'left'|'center'|'bold-center'>} [opts.colAlign]
 * @param {Set<number>|number[]} [opts.numericCols]
 * @returns {Uint8Array}
 */
export function buildXlsxBytes({
  sheetName = 'Sheet1',
  title = '',
  subtitle = '',
  headers = [],
  rows = [],
  colWidths = [],
  colAlign = [],
  numericCols = []
}) {
  const numCols = Math.max(1, headers.length);
  const lastCol = colIndexToLetter(numCols - 1);
  const lastRow = Math.max(3, 3 + rows.length);
  const numericSet = numericCols instanceof Set ? numericCols : new Set(numericCols);
  const resolvedWidths = headers.map((h, i) => Number(colWidths[i]) || Math.max(14, visualWidth(h) + 4));

  const colsXml = resolvedWidths
    .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
    .join('');

  const sheetRows = [];

  // Row 1: Merged title
  const r1Cells = headers.map((_, i) =>
    buildCellXml(`${colIndexToLetter(i)}1`, i === 0 ? title : '', 1, false)
  );
  sheetRows.push(`<row r="1" ht="32" customHeight="1">${r1Cells.join('')}</row>`);

  // Row 2: Merged subtitle / meta
  const r2Cells = headers.map((_, i) =>
    buildCellXml(`${colIndexToLetter(i)}2`, i === 0 ? subtitle : '', 2, false)
  );
  sheetRows.push(`<row r="2" ht="22" customHeight="1">${r2Cells.join('')}</row>`);

  // Row 3: Header
  const r3Cells = headers.map((h, i) =>
    buildCellXml(`${colIndexToLetter(i)}3`, h, 3, false)
  );
  sheetRows.push(`<row r="3" ht="28" customHeight="1">${r3Cells.join('')}</row>`);

  // Data rows (Row 4+)
  rows.forEach((row, rIdx) => {
    const excelRow = rIdx + 4;
    const isOdd = rIdx % 2 === 1;
    const height = estimateRowHeight(row, resolvedWidths);
    const cellsXml = headers.map((_, cIdx) => {
      const val = row[cIdx];
      const align = colAlign[cIdx] || 'left';
      let styleId;
      if (align === 'bold-center') {
        styleId = isOdd ? 9 : 8;
      } else if (align === 'center') {
        styleId = isOdd ? 7 : 6;
      } else {
        styleId = isOdd ? 5 : 4;
      }
      return buildCellXml(`${colIndexToLetter(cIdx)}${excelRow}`, val, styleId, numericSet.has(cIdx));
    });
    sheetRows.push(`<row r="${excelRow}" ht="${height}" customHeight="1">${cellsXml.join('')}</row>`);
  });

  const safeSheetName = sanitizeSheetName(sheetName);

  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:${lastCol}${lastRow}"/>
  <sheetViews>
    <sheetView workbookViewId="0">
      <pane ySplit="3" topLeftCell="A4" activePane="bottomLeft" state="frozen"/>
      <selection pane="bottomLeft" activeCell="A4" sqref="A4"/>
    </sheetView>
  </sheetViews>
  <sheetFormatPr defaultRowHeight="20" customHeight="1"/>
  <cols>${colsXml}</cols>
  <sheetData>${sheetRows.join('')}</sheetData>
  <autoFilter ref="A3:${lastCol}${lastRow}"/>
  <mergeCells count="2">
    <mergeCell ref="A1:${lastCol}1"/>
    <mergeCell ref="A2:${lastCol}2"/>
  </mergeCells>
  <pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>
</worksheet>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="${escapeXml(safeSheetName)}" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;

  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  return buildStoreZip([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: relsXml },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml },
    { name: 'xl/styles.xml', data: buildStylesXml() },
    { name: 'xl/worksheets/sheet1.xml', data: sheet1Xml }
  ]);
}

/**
 * 触发浏览器下载 .xlsx Excel 文件
 * @param {string} filename
 * @param {Uint8Array} bytes
 */
export function downloadXlsxFile(filename, bytes) {
  const blob = new Blob([bytes], { type: XLSX_MIME });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename.endsWith('.xlsx') ? filename : `${filename}.xlsx`;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
