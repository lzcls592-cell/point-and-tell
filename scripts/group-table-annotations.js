#!/usr/bin/env node
/**
 * 按 (表格, 落点) 把表格行批注重组为一条表格批注。
 * 同一张表 + 同一落点元素/全局 → 一条 table 批注，内含多行；
 * 不同落点各成一条，各自挂对应浮标。原条目标 mergedInto 隐藏，不物理删除。
 *
 *   node scripts/group-table-annotations.js --project b2aeb0f8 [--dry]
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const DRY = argv.includes('--dry');
const PROJECT = arg('project', 'b2aeb0f8');
const dir = path.join(ROOT, 'data/projects', PROJECT);
const idx = JSON.parse(fs.readFileSync(path.join(dir, 'table-index.json'), 'utf8'));
const annos = JSON.parse(fs.readFileSync(path.join(dir, 'annotations.json'), 'utf8'));

function findRef(r) {
  if (!r) return null;
  if (idx.refMap[r]) return idx.refMap[r];
  // 处理 R-4-01/查看公式拆解 这类带后缀的出处
  const base = String(r).split('/')[0].trim();
  return idx.refMap[base] || null;
}

// 分组键：表格ID + 落点
const groups = new Map();
const unmatched = [];
annos.forEach((a) => {
  if (a.mergedInto) return;
  const info = findRef(a.prdRef);
  if (!info) { unmatched.push(a); return; }
  const landing = a.level === 'element' ? ('E|' + (a.page || '') + '|' + (a.selector || '')) : 'G';
  const key = info.tableId + '||' + landing;
  if (!groups.has(key)) {
    groups.set(key, {
      tableId: info.tableId,
      section: info.section,
      columns: info.columns,
      landing,
      level: a.level,
      page: a.page || '',
      selector: a.selector || '',
      selectors: a.selectors || [],
      items: []
    });
  }
  groups.get(key).items.push({ anno: a, info });
});

const now = Date.now();
const created = [];
let groupNo = 0;
groups.forEach((g) => {
  // 单行的表不重组，保持原样更有价值（避免为了合并而合并）
  if (g.items.length < 2) { unmatched.push(...g.items.map((x) => x.anno)); return; }
  groupNo++;
  // 按 PRD 原表行号排序
  const sorted = g.items.slice().sort((x, y) => x.info.rowIndex - y.info.rowIndex);
  const first = sorted[0].info;
  const last = sorted[sorted.length - 1].info;
  const rowRange = first.rowIndex === last.rowIndex
    ? '第' + first.rowIndex + '行'
    : '第' + first.rowIndex + '-' + last.rowIndex + '行';
  const id = 'tb' + require('crypto').createHash('md5')
    .update(g.tableId + '|' + g.landing).digest('hex').slice(0, 9);

  const tableAnno = {
    id,
    level: g.level,
    page: g.page,
    selector: g.selector,
    selectors: g.selectors,
    type: 'table',
    title: g.section + '（' + (g.level === 'global' ? '全局' : g.page || '表格') + '）',
    rule: g.section + '：共 ' + sorted.length + ' 条规则，原表 ' + rowRange + '。',
    exception: '',
    acceptance: '',
    // 出处只要章节名
    prdRef: g.section,
    table: {
      tableId: g.tableId,
      section: g.section,
      columns: g.columns.slice(1),
      rowRange,
      rows: sorted.map((x) => ({
        cells: x.info.cells,
        prdRef: x.anno.prdRef,
        line: x.info.line,
        note: ''
      }))
    },
    keywords: [],
    reason: '表格按落点合并：' + g.tableId + ' · ' + rowRange + ' · ' + sorted.length + ' 行',
    createdAt: now,
    updatedAt: now,
    mergedCount: sorted.length
  };
  created.push(tableAnno);
  sorted.forEach((x) => { x.anno.mergedInto = id; });
});

// 原条目保留并标记 mergedInto，由前端渲染时隐藏，可追溯可还原
const hidden = annos.filter((a) => a.mergedInto).length;
const result = annos.concat(created);

console.log('表格批注生成:', created.length, '条');
console.log('原批注标记隐藏:', hidden, '条');
console.log('未参与重组:', unmatched.length, '条');
console.log('最终批注:', result.length, '条（原', annos.length, '条）');
console.log('  table 类型:', result.filter((a) => a.type === 'table').length);
console.log('  元素级:', result.filter((a) => a.level === 'element').length);
console.log('  全局:', result.filter((a) => a.level === 'global').length);

if (!DRY) {
  fs.writeFileSync(path.join(dir, 'annotations.json'), JSON.stringify(result, null, 1));
  console.log('已写入 annotations.json');
} else {
  console.log('(--dry 未写入)');
}
