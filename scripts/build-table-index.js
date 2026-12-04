#!/usr/bin/env node
/**
 * 解析项目 PRD 的 Markdown 表格，建表格归属索引。
 * 不改 PRD，只读。输出 data/projects/<id>/table-index.json
 *
 *   node scripts/build-table-index.js --project b2aeb0f8
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const PROJECT = arg('project', 'b2aeb0f8');
const dir = path.join(ROOT, 'data/projects', PROJECT);
const prdFile = path.join(dir, 'prd.md');
const outFile = path.join(dir, 'table-index.json');

const lines = fs.readFileSync(prdFile, 'utf8').split('\n');
const tables = [];
let h2 = '', h3 = '', h4 = '';

for (let i = 0; i < lines.length; i++) {
  const t = lines[i].strip ? lines[i].strip() : lines[i].trim();
  if (t.startsWith('## ')) { h2 = t.slice(3).trim(); h3 = ''; h4 = ''; }
  else if (t.startsWith('### ')) { h3 = t.slice(4).trim(); h4 = ''; }
  else if (t.startsWith('#### ')) { h4 = t.slice(5).trim(); }

  if (!t.startsWith('|')) continue;
  const hdr = t.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  let j = i + 1;
  while (j < lines.length && !lines[j].trim().startsWith('|')) j++;
  if (j >= lines.length) continue;
  const sep = lines[j].trim();
  if (!/^\|[\s:|-]+\|$/.test(sep)) continue;

  const rows = [];
  let k = j + 1;
  while (k < lines.length && lines[k].trim().startsWith('|')) {
    const cells = lines[k].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    rows.push({ cells, line: k + 1 });
    k++;
  }
  const title = h4 || h3 || h2 || '未命名章节';
  const id = 'T' + String(tables.length + 1).padStart(2, '0');
  tables.push({
    id,
    section: title,
    h2, h3, h4,
    line: i + 1,
    columns: hdr,
    rows
  });
  i = k - 1;
}

// 建立 ref -> 表格位置 的索引
const refMap = {};
tables.forEach((tb) => {
  tb.rows.forEach((r, idx) => {
    const ref = r.cells[0];
    if (!ref || !/^(R|AC)-/.test(ref)) return;
    refMap[ref] = {
      tableId: tb.id,
      section: tb.section,
      columns: tb.columns,
      rowIndex: idx + 1,
      cells: r.cells.slice(1),
      line: r.line
    };
  });
});

fs.writeFileSync(outFile, JSON.stringify({ tables, refMap }, null, 1));
console.log('表格 ' + tables.length + ' 张，行 ' + tables.reduce((s, t) => s + t.rows.length, 0) + '，带编号引用 ' + Object.keys(refMap).length);
console.log('输出: ' + path.relative(ROOT, outFile));
tables.forEach((t) => {
  console.log('  ' + t.id + ' | ' + t.section.slice(0, 24) + ' | ' + t.rows.length + ' 行 | ' + t.columns.join('/'));
});
