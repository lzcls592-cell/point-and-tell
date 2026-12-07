#!/usr/bin/env node
/**
 * 把绑定引擎的落地后处理重放到已有批注上（与「生成批注稿」同一套函数）：
 *   ① capPerElement        同一落点超 3 条 → 合并，不扔全局
 *   ② mergeLonelyGlobals   同章节同 module 只有一处落点 → 全局条并过去
 *   ③ finalizeGuards       章节总述 / 无表现 / 同页同文重复 → 收口
 *
 *   node scripts/apply-guards.js --project 7beea7f7
 *
 * 注：全局批注的「提升」需要浏览器扫描出的元素池（data/projects/<id>/elements.json），
 * 这一步得点一次「生成批注稿」才会跑到，重放不含它。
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

const cap = engine.capPerElement(annos, skill);
const lonely = engine.mergeLonelyGlobals(annos, skill);
const guards = engine.finalizeGuards(annos, skill);
fs.writeFileSync(file, JSON.stringify(annos, null, 1));

const vis = annos.filter((a) => !a.mergedInto);
const el = vis.filter((a) => a.level === 'element');
console.log('cap:', JSON.stringify(cap), '| chapterFallback:', lonely.merged, '| guards:', JSON.stringify(guards.stats));
console.log('可见', vis.length, '| 元素级', el.length, '| 全局', vis.filter((a) => a.level === 'global').length,
  '| 浮标锚点(去重后)', new Set(el.map((a) => (a.page || '') + '|' + a.selector)).size);
