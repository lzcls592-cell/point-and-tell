// 绑定规则体检：不改数据，只按 prompts/bind.md 把现有批注重跑一遍，看每层判成什么
//
//   node scripts/bind-report.js --project 7ec99973 --elements /tmp/els-7ec.json
//   node scripts/bind-report.js --project 7ec99973 --elements /tmp/els-7ec.json --show 8
//
// 加 --apply 才会写回 annotations.json（谨慎使用）

const fs = require('fs');
const path = require('path');
const bindEngine = require('../bind-engine');

const ROOT = path.join(__dirname, '..');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

const projectId = arg('project');
if (!projectId) {
  console.error('用法: node scripts/bind-report.js --project <id> --elements <扫元素结果.json> [--apply]');
  process.exit(1);
}
const elementsPath = arg('elements');
if (!elementsPath || !fs.existsSync(elementsPath)) {
  console.error('缺少元素扫描结果，先用 scripts/scan-elements.js 生成，再传 --elements');
  process.exit(1);
}

const dir = path.join(ROOT, 'data', 'projects', projectId);
const annosPath = path.join(dir, 'annotations.json');
if (!fs.existsSync(annosPath)) {
  console.error('项目没有批注数据：' + annosPath);
  process.exit(1);
}

const annos = JSON.parse(fs.readFileSync(annosPath, 'utf8'));
const elements = JSON.parse(fs.readFileSync(elementsPath, 'utf8'));
const skill = bindEngine.loadSkill(projectId);

const before = {
  total: annos.length,
  valid: annos.filter((a) => !a.mergedInto).length,
  element: annos.filter((a) => !a.mergedInto && a.level === 'element').length,
  global: annos.filter((a) => !a.mergedInto && a.level === 'global').length
};

// 与线上完全相同的四段
const s1 = bindEngine.dropAcceptance(annos, skill);
const s2 = bindEngine.bindBySkill(s1.annos, elements, skill);
let s3annos = s2.annos;
const prdPath = path.join(dir, 'prd.md');
let tableNote = '跳过';
if (fs.existsSync(prdPath)) {
  // 表格重组在 server.js 里，这里只提示：报表不含第③段
  tableNote = '已导入 prd.md，但表格重组仅在服务端流程里执行';
}
const s3 = skill.meta.merge && skill.meta.merge.enabled
  ? bindEngine.mergeSameContext(s3annos, skill)
  : { annos: s3annos, merged: 0, groups: 0 };
const result = s3.annos;

const valid = result.filter((a) => !a.mergedInto);
const after = {
  total: result.length,
  valid: valid.length,
  element: valid.filter((a) => a.level === 'element').length,
  global: valid.filter((a) => a.level === 'global').length
};

console.log('规则来源 :', skill.file.replace(ROOT, '.'));
console.log('规则版本 :', skill.meta.version, '| hash', skill.hash);
console.log('元素池   :', elements.length, '个');
console.log('');
console.log('          改前    改后');
console.log('有效批注  ' + String(before.valid).padStart(4) + '    ' + String(after.valid).padStart(4));
console.log('  元素级  ' + String(before.element).padStart(4) + '    ' + String(after.element).padStart(4)
  + '   (占 ' + (after.valid ? Math.round(100 * after.element / after.valid) : 0) + '%)');
console.log('  全局    ' + String(before.global).padStart(4) + '    ' + String(after.global).padStart(4));
console.log('');
console.log('绑定过程 :', JSON.stringify(Object.assign({ dropped: s1.dropped }, s2.stats)));
console.log('同上下文合并 :', s3.groups, '组，吸收', s3.merged, '条');
console.log('表格重组 :', tableNote);
console.log('');

const tierCount = {};
valid.forEach((a) => { const t = a.bindTier || (a.level === 'global' ? 'global' : '-'); tierCount[t] = (tierCount[t] || 0) + 1; });
console.log('层级分布 :', JSON.stringify(tierCount));
console.log('');

const show = parseInt(arg('show', '6'), 10);
function dump(label, list) {
  if (!list.length) return;
  console.log('--- ' + label + '（' + list.length + ' 条，展示 ' + Math.min(show, list.length) + '）---');
  list.slice(0, show).forEach((a) => {
    console.log('  [' + (a.bindTier || '-') + (a.bindScore != null ? ' ' + a.bindScore + '%' : '') + '] '
      + String(a.title || '').slice(0, 18) + ' | ' + String(a.reason || '').slice(0, 40));
  });
  console.log('');
}

dump('被提升为元素（字面完全命中）', valid.filter((a) => a.promoted));
dump('转全局（低于语义线 / 全局含义）', valid.filter((a) => a.downgraded));
dump('低置信绑定（semantic）', valid.filter((a) => a.weakBind));
dump('同上下文合并', valid.filter((a) => a.mergedParts));

if (arg('apply')) {
  const backup = annosPath.replace(/\.json$/, '.bak-' + Date.now() + '.json');
  fs.copyFileSync(annosPath, backup);
  fs.writeFileSync(annosPath, JSON.stringify(result, null, 1));
  console.log('已写回:', annosPath);
  console.log('备份  :', backup);
} else {
  console.log('（只读模式，未改动数据。确认无误后加 --apply 写回，或直接点「生成批注稿」走完整流程）');
}
