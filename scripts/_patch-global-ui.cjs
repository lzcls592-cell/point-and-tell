const fs = require('fs');
const p = '/Users/syls/WorkSpace/测试空间/annokit/public/app.js';
let s = fs.readFileSync(p, 'utf8');
function rep(old, neo, label) {
  if (!s.includes(old)) { console.error('未找到: ' + label); process.exit(1); }
  s = s.replace(old, neo);
}

// 1) 全局状态
rep('let currentFilter = \'\';', 'let currentFilter = \'\';\nlet pageMap = {};\nlet listSeg = \'elem\';\nlet pendingBindId = null;', '全局状态');

// 2) loadConfig 保存 pageMap
rep('    if (!c.hasKey) $(\'gen-status\').textContent = \'未配置 DeepSeek API key，AI 功能不可用\';',
    '    pageMap = c.pageMap || {};\n    if (!c.hasKey) $(\'gen-status\').textContent = \'未配置 DeepSeek API key，AI 功能不可用\';', 'pageMap');

// 3) renderList：元素视图只渲染 element，并刷新分段数字
rep('  const placed = annotations.filter((a) => !a.mergedInto && a.level !== \'global\' && a.selector);\n  const loose = annotations.filter((a) => !a.mergedInto && (a.level === \'global\' || !a.selector));',
    '  const placed = annotations.filter((a) => !a.mergedInto && a.level === \'element\' && a.selector);\n  const loose = annotations.filter((a) => !a.mergedInto && a.level === \'element\' && !a.selector);', 'renderList 过滤');

rep('  const visible = annotations.filter((a) => !a.mergedInto);\n  if (stat) stat.textContent = groups.length + \' 个控件 · \' + visible.length + \' 条规则\';',
    '  const visible = annotations.filter((a) => !a.mergedInto && a.level === \'element\');\n  if (stat) stat.textContent = groups.length + \' 个控件 · \' + visible.length + \' 条规则\';\n  updateSegCounts();', 'renderList 统计');

// 4) 在 renderList 之前插入分段与全局管理
const block = [
  '/* ---------- 清单分段 + 全局批注管理 ---------- */',
  'function updateSegCounts() {',
  '  const el = annotations.filter((a) => !a.mergedInto && a.level === \'element\').length;',
  '  const gl = annotations.filter((a) => !a.mergedInto && a.level === \'global\').length;',
  '  if ($(\'seg-elem-n\')) $(\'seg-elem-n\').textContent = el;',
  '  if ($(\'seg-global-n\')) $(\'seg-global-n\').textContent = gl;',
  '}',
  '',
  'function switchListSeg(name) {',
  '  listSeg = name;',
  '  document.querySelectorAll(\'.list-seg-btn\').forEach((b) => {',
  '    b.classList.toggle(\'active\', b.dataset.seg === name);',
  '  });',
  '  $(\'elem-view\').style.display = name === \'elem\' ? \'\' : \'none\';',
  '  $(\'global-view\').style.display = name === \'global\' ? \'\' : \'none\';',
  '  if (name === \'global\') renderGlobalList();',
  '}',
  '',
  'function renderGlobalList() {',
  '  updateSegCounts();',
  '  const box = $(\'global-list\');',
  '  if (!box) return;',
  '  const kw = ($(\'global-search\').value || \'\').trim();',
  '  const all = annotations.filter((a) => !a.mergedInto && a.level === \'global\');',
  '  const list = all.filter((a) => !kw ||',
  '    ((a.title || \'\') + (a.rule || \'\') + (a.prdRef || \'\')).indexOf(kw) >= 0);',
  '  $(\'global-stat\').textContent = kw',
  '    ? (\'筛选出 \' + list.length + \' 条 / 共 \' + all.length + \' 条\')',
  '    : (\'共 \' + all.length + \' 条，可逐条绑定到原型元素\');',
  '  if (!list.length) {',
  '    box.innerHTML = \'<div class="empty-hint">\' + (all.length ? \'没有匹配的全局批注\' : \'暂无全局批注\') + \'</div>\';',
  '    return;',
  '  }',
  '  box.innerHTML = \'\';',
  '  list.forEach((a) => box.appendChild(globalCard(a)));',
  '}',
  '',
  'function globalCard(a) {',
  '  const t = ANNO_TYPES[a.type] || { label: a.type || \'未分类\', color: \'#888780\' };',
  '  const card = document.createElement(\'div\');',
  '  card.className = \'g-card\';',
  '  card.innerHTML =',
  '    \'<div class="g-head"><span class="ann-tag"></span><span class="g-title"></span><span class="g-ref"></span></div>\' +',
  '    \'<div class="g-rule"></div>\' +',
  '    (a.downgraded ? \'<div class="g-flag">匹配度 \' + (a.downgradeScore || 0) + \'%，已从元素转全局</div>\' : \'\') +',
  '    \'<div class="g-actions">\' +',
  '    \'<button class="g-bind primary" type="button">绑定到元素</button>\' +',
  '    \'<button class="g-edit ghost" type="button">编辑</button>\' +',
  '    \'<button class="g-del ghost" type="button">删除</button>\' +',
  '    \'</div>\';',
  '  const tag = card.querySelector(\'.ann-tag\');',
  '  tag.textContent = t.label;',
  '  tag.dataset.type = a.type || \'\';',
  '  card.querySelector(\'.g-title\').textContent = a.title || \'（无标题）\';',
  '  card.querySelector(\'.g-ref\').textContent = a.prdRef ? (\'PRD \' + a.prdRef) : \'\';',
  '  card.querySelector(\'.g-rule\').textContent = a.rule || \'\';',
  '  card.querySelector(\'.g-bind\').onclick = () => startBind(a.id);',
  '  card.querySelector(\'.g-edit\').onclick = () => openModal(\'edit\', a);',
  '  card.querySelector(\'.g-del\').onclick = async () => {',
  '    if (!confirm(\'删除这条全局批注？\' + (a.title ? \'\\n\' + a.title : \'\'))) return;',
  '    annotations = annotations.filter((x) => x.id !== a.id);',
  '    await saveAnnotations();',
  '    renderGlobalList();',
  '  };',
  '  return card;',
  '}',
  '',
  '// 进入点选模式，把选中的元素绑给这条全局批注',
  'function startBind(annoId) {',
  '  const a = annotations.find((x) => x.id === annoId);',
  '  if (!a) return;',
  '  pendingBindId = annoId;',
  '  switchTab(\'proto\');',
  '  setPicking(true);',
  '  const bar = $(\'pick-bar\');',
  '  const txt = bar.querySelector(\'.pick-text\');',
  '  if (txt) txt.textContent = \'点选「\' + (a.title || \'这条批注\') + \'」要挂的元素（Esc 取消）\';',
  '}',
  '',
  'async function bindAnnoToElement(id, selector, selectors, page) {',
  '  try {',
  '    const r = await api(\'/api/projects/\' + currentId + \'/annotations/\' + id, {',
  '      method: \'PATCH\',',
  '      headers: { \'Content-Type\': \'application/json\' },',
  '      body: JSON.stringify({ level: \'element\', selector: selector, selectors: selectors, page: page })',
  '    });',
  '    const d = await r.json();',
  '    const i = annotations.findIndex((x) => x.id === id);',
  '    if (i >= 0 && d.annotation) annotations[i] = d.annotation;',
  '    renderList();',
  '    renderGlobalList();',
  '    switchTab(\'list\');',
  '    switchListSeg(\'global\');',
  '    const tip = $(\'global-tip\');',
  '    if (tip) {',
  '      tip.textContent = \'已绑定「\' + (d.annotation.title || \'\') + \'」到元素，可在元素批注里查看\';',
  '      tip.classList.add(\'ok\');',
  '      setTimeout(() => { tip.classList.remove(\'ok\'); }, 3000);',
  '    }',
  '  } catch (e) {',
  '    alert(\'绑定失败：\' + e.message);',
  '  }',
  '}',
  '',
  ''
].join('\n');

rep('function renderList() {', block + 'function renderList() {', '插入全局管理');

// 5) picked 处理：绑定优先
rep('''  if (d.type === 'anno:picked') {
    setPicking(false);
    pendingSel = { selector: d.selector, selectors: d.selectors };
    openModal('add');
    $('ann-title').value = d.text || '';
  }''',
'''  if (d.type === 'anno:picked') {
    setPicking(false);
    if (pendingBindId) {
      const bindId = pendingBindId;
      pendingBindId = null;
      const pg = (pageMap && pageMap[d.hash]) || '';
      bindAnnoToElement(bindId, d.selector, d.selectors, pg);
      return;
    }
    pendingSel = { selector: d.selector, selectors: d.selectors };
    openModal('add');
    $('ann-title').value = d.text || '';
  }''', 'picked 处理');

// 6) 取消点选时清掉待绑定
rep('''function cancelPick() {
  if (!pickOn) return;''',
'''function cancelPick() {
  if (pendingBindId) {
    pendingBindId = null;
    const txt = $('pick-bar').querySelector('.pick-text');
    if (txt) txt.textContent = '在原型上点选要批注的元素';
  }
  if (!pickOn) return;''', 'cancelPick 清理');

// 7) 事件绑定（放在文件末尾其它绑定附近）
rep('$(\'btn-table-addrow\').onclick = () => {',
'''document.querySelectorAll('.list-seg-btn').forEach((b) => {
  b.onclick = () => switchListSeg(b.dataset.seg);
});
$('global-search').oninput = () => renderGlobalList();

$('btn-table-addrow').onclick = () => {''', '事件绑定');

fs.writeFileSync(p, s);
console.log('patched app.js');
