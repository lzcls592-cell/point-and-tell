#!/usr/bin/env node
/**
 * 全池重扫：把绑定引擎完整跑一遍（不含模型调用），元素池 = 浏览器扫描 + 原型里的说明小字。
 *
 *   node scripts/rescan-globals.js --project 7beea7f7 --dry   只看会怎么变
 *   node scripts/rescan-globals.js --project 7beea7f7         落库
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const engine = require(path.join(ROOT, 'bind-engine.js'));
const { extractHintElements } = require(path.join(ROOT, 'proto-hints.js'));

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const has = (k) => argv.indexOf('--' + k) >= 0;
const pid = arg('project', '');
const dry = has('dry');
const dir = path.join(ROOT, 'data/projects', pid);

const raw = fs.readFileSync(path.join(dir, 'annotations.json'), 'utf8');
const annos = JSON.parse(raw);
const before = JSON.parse(raw);
const skill = engine.loadSkill(pid);

const elements = JSON.parse(fs.readFileSync(path.join(dir, 'elements.json'), 'utf8'));
let protoHtml = '';
try { protoHtml = fs.readFileSync(path.join(dir, 'prototype.html'), 'utf8'); } catch (e) {}
const hints = protoHtml ? extractHintElements(protoHtml) : [];
const seen = {};
elements.forEach((el) => { seen[(el.selector || '') + '|' + String(el.text || '').slice(0, 40)] = 1; });
let added = 0;
hints.forEach((el) => {
  const k = (el.selector || '') + '|' + String(el.text || '').slice(0, 40);
  if (seen[k]) return;
  seen[k] = 1; elements.push(el); added++;
});
console.log('元素池', elements.length, '(说明小字补充', added + ')');

// 不再拆已有合并（落点信息已在合并前算过，拆开反而会丢）。
// 改为：合并组内成员落点纠偏 → 全局 rescue → 表格按章节名归位 → 兜底与闸门。
const split = engine.splitMismatchedMembers(annos, elements, skill);
const res = engine.bindBySkill(annos, elements, skill);
const capped = engine.capPerElement(annos, skill);
const lonely = engine.mergeLonelyGlobals(annos, skill);
const sameCtx = engine.mergeSameContext(annos, skill);
const guards = engine.finalizeGuards(annos, skill);

const bmap = {};
before.forEach((a) => { bmap[a.id] = a; });
const up = [];
const down = [];
annos.forEach((a) => {
  const b = bmap[a.id];
  if (!b) return;
  if (b.level === 'global' && a.level === 'element') up.push(a);
  if (b.level === 'element' && a.level === 'global') down.push(a);
});

console.log('--- 提回元素级', up.length);
up.forEach((a) => console.log('  ✔', (a.title || '').slice(0, 18).padEnd(20), (a.bindScore || 0) + '%',
  (a.page || '') + ' ' + String(a.selector || '').slice(0, 56)));
console.log('--- 掉回全局', down.length);
down.forEach((a) => console.log('  ✖', (a.title || '').slice(0, 18).padEnd(20), (a.bindScore || 0) + '%',
  (a.downgradeWhy || '').slice(0, 40)));
console.log('stats', JSON.stringify(res.stats), '| cap', JSON.stringify(capped), '| 章节兜底', lonely.merged, '| 闸门', JSON.stringify(guards.stats));

const v = annos.filter((a) => !a.mergedInto);
console.log('可见', v.length, '| 元素级', v.filter((a) => a.level === 'element').length,
  '| 全局', v.filter((a) => a.level === 'global').length);

if (!dry) {
  fs.writeFileSync(path.join(dir, 'annotations.json'), JSON.stringify(annos, null, 1));
  console.log('已落库');
}
