#!/usr/bin/env node
/**
 * 一次性迁移：把旧的结构化表格（a.table）搬进规则文本（Markdown 表格）。
 *
 *   node scripts/migrate-table-to-md.js --project 7beea7f7 [--dry]
 *
 * 编辑页已经没有「表格栏」了，表格只作为规则里的 md 文本存在。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const md = require(path.join(ROOT, 'public/md.js'));

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const has = (k) => argv.indexOf('--' + k) >= 0;
const pid = arg('project', '');
const dry = has('dry');
const file = path.join(ROOT, 'data/projects', pid, 'annotations.json');
const annos = JSON.parse(fs.readFileSync(file, 'utf8'));

let changed = 0;
annos.forEach((a) => {
  if (!a.table) return;
  const mdTable = md.fromTable(a.table);
  const base = String(a.rule || '').trim();
  a.rule = (base && !md.hasTable(base)) ? (base + '\n\n' + mdTable) : (base || mdTable);
  a.tableMeta = {
    tableId: a.table.tableId || '',
    section: a.table.section || '',
    rowRange: a.table.rowRange || '',
    rows: (a.table.rows || []).length
  };
  a.updatedAt = Date.now();
  delete a.table;
  changed++;
});

console.log('迁移', changed, '条表格批注');
if (!dry) {
  fs.writeFileSync(file, JSON.stringify(annos, null, 1));
  console.log('已写入', file);
}
const withTable = annos.filter((a) => a.table).length;
console.log('仍有结构化 table 的:', withTable);
