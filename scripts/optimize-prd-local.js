#!/usr/bin/env node
/**
 * 按 PRD可批注化优化提示词.md 做确定性改造。
 * 只插入编号列、拆行、图注、[待定] 标记，不改写原文任何措辞。
 *
 *   node scripts/optimize-prd-local.js \
 *     --prd data/projects/b2aeb0f8/prd.md \
 *     --out ~/Desktop/投流模版复刻PRD-可批注版.md
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const PRD_FILE = path.resolve(arg('prd', path.join(ROOT, 'data/projects/b2aeb0f8/prd.md')));
const OUT_FILE = path.resolve(arg('out', path.join(ROOT, 'PRD-可批注版.md')));

const prd = fs.readFileSync(PRD_FILE, 'utf8');
const lines = prd.split('\n');

function parseRow(line) {
  return line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
}
function isDivider(line) {
  return /^\|[\s:|-]+\|$/.test(line.trim());
}
// 一个单元格拆成若干原子句。只在标点和分号处切，切出来的片段逐字来自原文。
function splitAtomic(cell) {
  const parts = cell.split(/(?<=[；。])/).map((x) => x.trim()).filter(Boolean);
  const merged = [];
  parts.forEach((p) => {
    if (p.length < 8 && merged.length) merged[merged.length - 1] += p;
    else merged.push(p);
  });
  const result = merged.length ? merged : [cell];
  // 拆过头的（只剩一个标点或残缺句）退回原句
  return result.every((p) => p.length >= 6) ? result : [cell];
}

const out = [];
const counters = {};
let chapter = '1';
let sectionTitle = '';
let tableCount = 0;
let rowCount = 0;
let splitCount = 0;
let pendingFigures = [];

for (let i = 0; i < lines.length; i++) {
  const ln = lines[i];
  const t = ln.trim();

  // 标题：记录当前章节号与标题（原文照抄输出）
  const h = t.match(/^(#{2,4})\s+(?:(\d+(?:\.\d+)*)\s*)?(.*)$/);
  if (h) {
    if (h[2]) chapter = h[2];
    sectionTitle = h[3] || '';
    out.push(ln);
    // 章节收尾时补上该章图片的图注
    if (pendingFigures.length) {
      out.push('');
      out.push('> 图注：本节界面示意；相关规则见本节 R- / AC- 编号。');
      pendingFigures = [];
      out.push('');
    }
    continue;
  }

  // 图片：原文照抄，登记待补图注
  if (/^!\[[^\]]*\]\([^)]+\)$/.test(t)) {
    out.push(ln);
    pendingFigures.push(t);
    continue;
  }

  // 表格
  if (t.startsWith('|')) {
    if (isDivider(t)) { out.push(ln); continue; }

    // 表头：下一行是分隔行 → 插一列「编号」
    if (isDivider(lines[i + 1] || '')) {
      const cells = parseRow(t);
      out.push('| 编号 | ' + cells.join(' | ') + ' |');
      tableCount++;
      continue;
    }

    const cells = parseRow(t);
    if (cells.length < 2) { out.push(ln); continue; }
    const last = cells[cells.length - 1];
    const atoms = splitAtomic(last);
    const useAC = /验收|验收标准|测试用例|交付/.test(sectionTitle) || /^(4\.7|6\.6|10\.4)/.test(chapter);
    const prefix = useAC ? 'AC' : 'R';
    atoms.forEach((atom) => {
      counters[chapter] = (counters[chapter] || 0) + 1;
      const no = prefix + '-' + chapter + '-' + String(counters[chapter]).padStart(2, '0');
      out.push('| ' + no + ' | ' + cells.slice(0, -1).join(' | ') + ' | ' + atom + ' |');
      rowCount++;
    });
    if (atoms.length > 1) splitCount++;
    continue;
  }

  // 真未决：只标原文明确在等外部结论的两处，业务状态名不动
  let s = ln;
  if (/待联调确认/.test(s) && !/\[待定\]/.test(s)) s = s.replace(/待联调确认/g, '[待定]（待联调确认）');
  if (/联调前待确认/.test(s) && !/\[待定\]/.test(s)) s = s.replace(/联调前待确认/g, '[待定]（联调前待确认）');
  out.push(s);
}

if (pendingFigures.length) {
  out.push('');
  out.push('> 图注：本节界面示意；相关规则见本节 R- / AC- 编号。');
}

const header = '# 投流模版复刻 PRD（可批注优化版）\n\n' +
  '> 由 `PRD可批注化优化提示词.md` 改造。原文措辞、标题、数字、链接逐字保留；' +
  '仅新增编号列、原子拆行、图注与真未决标记。\n\n';
fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
fs.writeFileSync(OUT_FILE, header + out.join('\n') + '\n');

const numbered = out.filter((l) => /^\| (R-|AC-)/.test(l)).length;
console.log('输出: ' + OUT_FILE);
console.log('表格 ' + tableCount + ' 张 | 带编号行 ' + numbered + ' 条 | 拆行单元格 ' + splitCount + ' 个');
console.log('新增图注 ' + (prd.match(/^!\[/gm) || []).length + ' 处 | 标题 ' +
  (out.filter((l) => /^#{1,4}\s/.test(l)).length) + ' 个（原文 ' +
  (prd.match(/^#{1,4}\s/gm) || []).length + ' 个）');
