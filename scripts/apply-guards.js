#!/usr/bin/env node
/**
 * 把绑定引擎的最后一道闸重放到已有批注上（与「生成批注稿」走同一个函数）。
 *
 *   node scripts/apply-guards.js --project 7beea7f7
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const engine = require(path.join(ROOT, 'bind-engine.js'));

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const pid = arg('project', '');
const file = path.join(ROOT, 'data/projects', pid, 'annotations.json');
const annos = JSON.parse(fs.readFileSync(file, 'utf8'));
const skill = engine.loadSkill(pid);
const res = engine.finalizeGuards(annos, skill);
fs.writeFileSync(file, JSON.stringify(res.annos, null, 1));

const vis = res.annos.filter((a) => !a.mergedInto);
const el = vis.filter((a) => a.level === 'element' && a.selector);
console.log('guards:', JSON.stringify(res.stats));
console.log('可见总数', vis.length, '| 元素级', el.length, '| 全局', vis.filter((a) => a.level === 'global').length, '| 表格', vis.filter((a) => a.type === 'table').length);
