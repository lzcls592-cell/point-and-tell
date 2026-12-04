// 绑定规则自测：验证「跨段落的同模块合并」与「验收完全不批注」
//   node scripts/test-bind-rules.js

const bindEngine = require('../bind-engine');

const skill = bindEngine.loadSkill();
let pass = 0;
let fail = 0;

function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  ← ' + extra : '')); }
}

function anno(o) {
  return Object.assign({
    id: 't' + Math.random().toString(36).slice(2, 8),
    level: 'element', page: '模版广场', selector: '#cards', selectors: ['#cards'],
    type: 'field', title: '', rule: '', review: '', prdRef: '', keywords: [],
    module: '', reason: '', createdAt: 1, updatedAt: 1
  }, o);
}

// ---- 1. 验收类：完全剔除 ----
console.log('\n[1] 验收类内容是否彻底不生成批注');
const accCase = [
  anno({ prdRef: '10/验收', title: '风险词拦截', rule: '风险词单独触发拦截' }),
  anno({ prdRef: '2.5.1', title: '命名验收标准', rule: '命名需符合规范' }),
  anno({ prdRef: '4.7', title: '联调范围', rule: '验收用例见附录 A' }),
  anno({ prdRef: '2.6', title: '联调清单', rule: '与美摄联调' }),
  anno({ prdRef: '2.5.2', title: '按钮置灰', rule: '无权限时按钮置灰，验收时需确认' }),
  anno({ prdRef: '2.5.3', title: '超限提示', rule: '超过 200 条阻断并提示' })
];
const accRes = bindEngine.dropAcceptance(accCase, skill);
check('丢弃 4 条验收类', accRes.dropped === 4, '实际 ' + accRes.dropped);
const keptTitles = accRes.annos.map((a) => a.title);
check('保留界面规则（按钮置灰）', keptTitles.indexOf('按钮置灰') >= 0);
check('保留界面规则（超限提示）', keptTitles.indexOf('超限提示') >= 0);
check('顺带提验收的界面规则没被误删', keptTitles.length === 2, '留下 ' + keptTitles.join(' / '));

// ---- 2. 同模块跨章节合并 ----
console.log('\n[2] 同一模块被文档段落隔开，是否合成一条');
const crossCase = [
  anno({ id: 'a1', module: '投流卡片', prdRef: '2.5.4', title: '指标显示', rule: '卡片展示所选指标', keywords: ['消耗'] }),
  anno({ id: 'a2', module: '投流卡片', prdRef: '2.5.9', title: '排序方向', rule: '按消耗降序排列', keywords: ['排序'] }),
  anno({ id: 'b1', module: '空态', prdRef: '2.5.4', title: '无数据空态', rule: '无内容时展示插画', keywords: ['空态'] })
];
const crossRes = bindEngine.mergeSameContext(crossCase.slice(), skill);
const crossValid = crossRes.annos.filter((a) => !a.mergedInto);
check('2.5.4 与 2.5.9 同模块被合并成 1 条', crossValid.some((a) => a.mergedParts === 2 && a.module === '投流卡片'));
check('不同模块（空态）没有被并进去', crossValid.some((a) => a.title.indexOf('无数据空态') >= 0));
check('合并后规则条数 = 2', crossRes.merged === 1, '实际 ' + crossRes.merged);
const mergedAnno = crossValid.find((a) => a.mergedParts === 2);
check('合并体规则用序号并列', !!mergedAnno && /^1\. /.test(mergedAnno.rule) && mergedAnno.rule.indexOf('\n2. ') > 0);

// ---- 3. 无 module 的老数据退回章节合并 ----
console.log('\n[3] 老数据没有 module，是否按章节号合并');
const legacy = [
  anno({ module: '', prdRef: '2.5.4', title: 'A', rule: '规则 A' }),
  anno({ module: '', prdRef: '2.5.4.1', title: 'B', rule: '规则 B' }),
  anno({ module: '', prdRef: '2.5.9', title: 'C', rule: '规则 C' })
];
const legacyRes = bindEngine.mergeSameContext(legacy.slice(), skill);
const legacyValid = legacyRes.annos.filter((a) => !a.mergedInto);
check('同属 2.5 的两条被合并', legacyValid.some((a) => a.mergedParts === 2));
check('2.5.9 未被并进去', legacyValid.some((a) => a.title === 'C'));

// ---- 4. 布局容器拦截 ----
console.log('\n[4] 落点是布局容器是否退回全局');
const elements = [
  { tag: 'div', text: '投流数据 消耗 转化', own: '', kids: 6, area: 120000, section: '2.5', page: '模版广场', selector: '#card', selectors: ['#card'] },
  { tag: 'section', text: '投流数据卡片', own: '', kids: 2, area: 30000, section: '2.5', page: '模版广场', selector: '#cards', selectors: ['#cards'] }
];
const containerCase = [anno({ selector: '#card', selectors: ['#card'], title: '卡片组成', rule: '卡片由封面、标签、数据面板组成', keywords: ['卡片'] })];
const containerRes = bindEngine.bindBySkill(containerCase, elements, skill);
check('绑到容器的被退回全局', containerRes.annos[0].level === 'global', '实际 ' + containerRes.annos[0].level);
check('退回原因写明布局容器', String(containerRes.annos[0].reason).indexOf('布局容器') >= 0);

// ---- 5. 语义自证 ----
console.log('\n[5] reason 引用元素文字，是否保住语义绑定');
const semanticCase = [
  anno({ selector: '#cards', selectors: ['#cards'], title: '标签避让', rule: '做同款按钮出现时，标签自动避让', keywords: ['做同款'], reason: '绑『投流数据』区域，讲标签避让' })
];
const semRes = bindEngine.bindBySkill(semanticCase, elements, skill);
check('关键词不重合但自证通过 → 仍是元素级', semRes.annos[0].level === 'element', '实际 ' + semRes.annos[0].level);
check('标记为低置信语义绑定', semRes.annos[0].bindTier === 'semantic' && semRes.annos[0].weakBind === true);

console.log('\n' + (fail === 0 ? '全部通过' : '有失败项') + '：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail === 0 ? 0 : 1);
