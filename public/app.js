'use strict';

const ANNO_TYPES = {
  field: { label: '字段规则', color: '#E86A80' },
  interaction: { label: '交互行为', color: '#8B7FD4' },
  state: { label: '异常态/状态', color: '#3E9B88' },
  metric: { label: '数据口径', color: '#F2A65A' },
  permission: { label: '权限可见', color: '#D4526A' },
  version: { label: '版本关联', color: '#9A90A6' },
  table: { label: '表格规则', color: '#3E9B88' }
};

let currentId = null;
let annotations = [];
let currentType = 'field';
let editingId = null;
let pendingSel = null;
let currentFilter = '';
let pageMap = {};
let listSeg = 'elem';
let pendingBindIds = [];   // 改绑目标：单条或整组，可能多个 id
let pickArmed = false;     // 准星是否已开（false = 浏览态，可以随便点页面）
let pickOn = false;

let currentModel = 'flash';
let splitItems = [];
let scannedElements = [];
let alignMatches = [];

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) =>
    ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
}
const $ = (id) => document.getElementById(id);
const frame = $('proto-frame');

async function api(path, opts = {}) {
  const r = await fetch(path, opts);
  if (r.status >= 400) {
    const body = await r.json().catch(() => ({}));
    throw new Error(body.error || ('HTTP ' + r.status));
  }
  return r;
}
let pendingFrameMsgs = [];
function postToFrame(d) {
  // iframe 还在加载 / 被换成 about:blank 时消息会静默丢失。
  // 丢了就表现为「点了改绑，右下角工具条不出来」，所以先排队，load 后补发。
  if (!frame.contentWindow || frame.classList.contains('blank')) {
    pendingFrameMsgs.push(d);
    return;
  }
  frame.contentWindow.postMessage(d, '*');
}

/* ---------- 项目 ---------- */
async function loadProjects() {
  const list = await (await api('/api/projects')).json();
  const box = $('project-list');
  box.innerHTML = '';
  list.forEach((m) => {
    const div = document.createElement('div');
    div.className = 'project-item' + (m.id === currentId ? ' active' : '');
    div.innerHTML =
      '<div class="p-name"></div>' +
      '<button class="p-rename" type="button" title="重命名" aria-label="重命名项目">' +
      '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M11.2 2.3l2.5 2.5L5 13.5l-3.3.8.8-3.3z"/><path d="M9.9 3.6l2.5 2.5"/></svg>' +
      '</button>' +
      '<button class="p-del" type="button" title="删除项目" aria-label="删除项目">' +
      '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M2.8 4.2h10.4M6.2 4.2V2.8h3.6v1.4M4.2 4.2l.7 9h6.2l.7-9"/><path d="M6.6 6.8v4M9.4 6.8v4"/></svg>' +
      '</button>' +
      '<div class="p-meta"></div>';
    div.querySelector('.p-name').textContent = m.name;
    const flags = [];
    if (m.hasPrototype) flags.push('原型');
    if (m.hasPrd) flags.push('PRD');
    div.querySelector('.p-meta').textContent =
      (flags.length ? flags.join(' · ') : '空项目') +
      ' · ' + new Date(m.updatedAt).toLocaleString('zh-CN');

    const btn = div.querySelector('.p-rename');
    btn.onclick = (e) => { e.stopPropagation(); startRename(div, m); };

    const delBtn = div.querySelector('.p-del');
    delBtn.onclick = (e) => { e.stopPropagation(); deleteProject(m); };

    div.onclick = () => { if (!div.classList.contains('renaming')) selectProject(m.id); };
    div.ondblclick = (e) => { e.preventDefault(); startRename(div, m); };
    box.appendChild(div);
  });
}


// 删除项目：先确认，再删服务端目录，最后清理视图并切到剩余项目
async function deleteProject(m) {
  if (!confirm('删除项目「' + m.name + '」？\n\n原型、PRD、批注和拆条记录都会一起删除，不可恢复。')) return;
  if (groupCtx) closeModal();
  try {
    await api('/api/projects/' + m.id, { method: 'DELETE' });
  } catch (err) {
    alert('删除失败：' + err.message);
    return;
  }
  const wasCurrent = m.id === currentId;
  await loadProjects();
  if (wasCurrent) clearProjectView();
  if (!currentId) {
    const list = await (await api('/api/projects')).json();
    if (list.length) await selectProject(list[0].id);
  }
}

// 清空所有 tab，回到「未选择项目」状态
function clearProjectView() {
  currentId = null;
  annotations = [];
  splitItems = []; scannedElements = []; alignMatches = [];
  currentFilter = '';
  document.querySelectorAll('.filter-btn').forEach((x) => {
    x.classList.toggle('active', x.dataset.type === '');
  });
  setPicking(false);
  $('project-title').textContent = '未选择项目';
  $('btn-add-anno').disabled = true;
  $('btn-ai-align').disabled = true;
  $('ai-status').textContent = '请先保存 PRD，再拆条';
  $('gen-status').textContent = '就绪';
  $('gen-steps').innerHTML = '';
  $('ai-queue').innerHTML = '<div class="empty-hint">拆条后点「扫描元素 + AI 对齐」，结果在这里逐条确认</div>';
  $('prd-editor').value = '';
  $('feishu-url').value = '';
  $('proto-hint').textContent = '尚未上传原型';
  frame.src = 'about:blank';
  frame.classList.add('blank');
  $('proto-empty').classList.add('on');
  renderList();
  loadProjects();
}

/* 就地重命名：Enter 保存 / Esc 取消 / 失焦保存 */
function startRename(div, m) {
  if (div.classList.contains('renaming')) return;
  div.classList.add('renaming');

  const nameEl = div.querySelector('.p-name');
  const input = document.createElement('input');
  input.className = 'rename-input';
  input.type = 'text';
  input.maxLength = 80;
  input.value = m.name;
  nameEl.replaceWith(input);
  input.focus();
  input.select();

  let settled = false;
  const finish = async (save) => {
    if (settled) return;
    settled = true;
    const val = input.value.replace(/\s+/g, ' ').trim();
    if (save && val && val !== m.name) {
      try {
        await api('/api/projects/' + m.id, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: val })
        });
        if (m.id === currentId) $('project-title').textContent = val;
      } catch (err) {
        alert('重命名失败：' + err.message);
      }
    }
    await loadProjects();
  };

  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  };
  input.onclick = (e) => e.stopPropagation();
  input.ondblclick = (e) => e.stopPropagation();
  input.onblur = () => finish(true);
  input.onpaste = (e) => e.stopPropagation();
}
async function selectProject(id) {
  if (groupCtx) closeModal();
  currentId = id;
  annotations = [];
  splitItems = []; scannedElements = []; alignMatches = [];

  // 清空所有 tab 的视图残留，切到新项目时不能看到上一个项目的内容
  currentFilter = '';
  document.querySelectorAll('.filter-btn').forEach((x) => {
    x.classList.toggle('active', x.dataset.type === '');
  });
  setPicking(false);
  $('btn-ai-align').disabled = true;
  $('ai-status').textContent = '请先保存 PRD，再拆条';
  $('gen-status').textContent = '就绪';
  $('gen-steps').innerHTML = '';
  $('ai-queue').innerHTML = '<div class="empty-hint">拆条后点「扫描元素 + AI 对齐」，结果在这里逐条确认</div>';
  $('feishu-url').value = '';

  const d = await (await api('/api/projects/' + id)).json();
  annotations = d.annotations || [];
  $('project-title').textContent = d.meta.name;
  $('btn-add-anno').disabled = !d.meta.hasPrototype;
  $('proto-hint').textContent = d.meta.hasPrototype ? '原型已加载' : '尚未上传原型';
  await loadProjects();
  await loadProtoFrame();
  await loadPrd();
  // 恢复已落盘的拆条结果：刷新/重进项目后不必重新拆、也不浪费 AI 调用
  try {
    const r = await api('/api/projects/' + id + '/ai/items');
    const d = await r.json();
    if (d.items && d.items.length) {
      splitItems = d.items;
      alignMatches = [];
      $('btn-ai-align').disabled = false;
      $('ai-status').textContent = '已恢复 ' + splitItems.length + ' 条拆条，可扫描对齐';
      renderAlignQueue();
    }
  } catch (e) { /* 无缓存时静默 */ }
  renderList();
  switchTab('proto');
}

async function loadProtoFrame() {
  if (!currentId) return;
  // api() 对 >=400 会抛异常，不能用 r.status===404 判断。
  // 这里直接吞掉 404 当作"没有原型"，否则整个 selectProject 会中断，
  // 导致空状态不显示、PRD/清单/tab 全部不刷新。
  let r;
  try {
    r = await api('/api/projects/' + currentId + '/prototype');
  } catch (e) {
    if (!/404|尚未上传原型/.test(e.message)) throw e;
    r = null;
  }
  if (!r) {
    // removeAttribute('src') 不会清掉 iframe 里已加载的文档，必须换成 about:blank
    // 否则新项目会继续显示上一个项目的原型画面
    frame.src = 'about:blank';
    frame.classList.add('blank');
    $('proto-empty').classList.add('on');
    $('proto-hint').textContent = '尚未上传原型';
    $('btn-add-anno').disabled = true;
    return;
  }
  frame.classList.remove('blank');
  $('proto-empty').classList.remove('on');
  // 用 http URL 加载而非 srcdoc：srcdoc 文档 origin 是 about:srcdoc，
  // Vue Router 的 history.replaceState 会抛 SecurityError，导致路由渲染失败、
  // 元素扫描只能扫到骨架。frame 端点由服务端注入批注引擎（最后一个 </body> 前）。
  const url = '/api/projects/' + currentId + '/prototype/frame?t=' + Date.now();
  if (frame.getAttribute('src') !== url) frame.src = url;
  $('btn-add-anno').disabled = false;
  setPicking(false);   // 重新加载后 iframe 状态已重置，按钮跟着复位
}
frame.addEventListener('load', () => {
  if (currentId) postToFrame({ type: 'anno:load', annotations });
  // 加载前排队的指令（选元素等）在这里补发
  if (pendingFrameMsgs.length) {
    const q = pendingFrameMsgs.slice();
    pendingFrameMsgs = [];
    q.forEach((m) => { try { frame.contentWindow.postMessage(m, '*'); } catch (e) {} });
  }
});

/* ---------- PRD ---------- */
async function loadPrd() {
  if (!currentId) return;
  let r;
  try {
    r = await api('/api/projects/' + currentId + '/prd');
  } catch (e) {
    if (!/404/.test(e.message)) throw e;
    r = null;
  }
  if (!r) {
    $('prd-editor').value = '';
    $('feishu-url').value = '';
    return;
  }
  const d = await r.json();
  $('prd-editor').value = d.content || '';
  // 无链接时也要清空，避免切项目后残留上一个项目的飞书地址
  $('feishu-url').value = (d.meta && d.meta.feishuUrl) || '';
}

/* ---------- 批注 ---------- */
function postFrameLoad() { postToFrame({ type: 'anno:load', annotations }); }
async function saveAnnotations() {
  await api('/api/projects/' + currentId + '/annotations', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ annotations })
  });
  renderList();
  postFrameLoad();
}
function renderTypeGrid() {
  const grid = $('type-grid');
  grid.innerHTML = '';
  Object.keys(ANNO_TYPES).forEach((k) => {
    const d = document.createElement('div');
    d.className = 'type-opt' + (k === currentType ? ' active' : '');
    d.textContent = ANNO_TYPES[k].label;
    d.onclick = () => {
      currentType = k;
      renderTypeGrid();
    };
    grid.appendChild(d);
  });
}
/* ---------- 弹窗：单条 / 聚合双栏 ---------- */
let groupCtx = null;   // { gno, ids:[], cur, filter }
let groupOpen = {};    // 列表页组折叠状态，key = page|selector
let saveTimer = null;

function annoNo(id) {
  const i = annotations.findIndex((x) => x.id === id);
  return i < 0 ? '' : 'B-' + String(i + 1).padStart(3, '0');
}
// 分组函数须与 annotator.js / server.js 的实现保持一致（三处无法共享代码）
function buildGroups(list) {
  const order = [];
  const map = {};
  list.forEach((a) => {
    const key = (a.page || '') + '|' + (a.selector || '');
    if (!map[key]) {
      map[key] = { key, page: a.page || '', selector: a.selector || '', items: [] };
      order.push(map[key]);
    }
    map[key].items.push(a);
  });
  order.forEach((g, i) => {
    g.gno = String(i + 1).padStart(2, '0');
    g.count = g.items.length;
  });
  return order;
}

function currentAnno() {
  if (!groupCtx) return null;
  return annotations.find((x) => x.id === groupCtx.cur) || null;
}

/* ---------- 规则：Markdown 编辑 + 实时预览 ---------- */
const MD = window.AnnoMD || { render: (x) => '<p>' + escHtml(x) + '</p>', hasTable: () => false, fromTable: () => '', fromClipboard: () => '' };

function renderRulePreview() {
  const box = $('rule-preview');
  if (!box) return;
  const raw = $('ann-rule').value || '';
  if (!raw.trim()) { box.innerHTML = ''; box.style.display = 'none'; return; }
  box.style.display = '';
  box.innerHTML = MD.render(raw);
}

// 旧的表格型批注（存的是结构化 a.table）在打开时一次性搬进规则里，
// 之后就没有「表格栏」这回事了，表格只是规则里的 md 文本
function migrateTableToRule(a) {
  if (!a || !a.table) return false;
  const mdTable = MD.fromTable(a.table);
  const base = String(a.rule || '').trim();
  a.rule = (base && !MD.hasTable(base)) ? (base + '\n\n' + mdTable) : (base || mdTable);
  a.updatedAt = Date.now();
  delete a.table;
  scheduleSave();
  return true;
}

function fillEditor(a) {
  if (!a) return;
  currentType = a.type || 'field';
  $('ann-title').value = a.title || '';
  $('ann-rule').value = a.rule || a.content || '';
  $('ann-review').value = a.review || '';
  $('ann-prdref').value = a.prdRef || '';
  migrateTableToRule(a);      // 老表格批注在这里转成 md，之后只认规则文本
  renderRulePreview();
  renderTypeGrid();
}

function readEditor() {
  const v = {
    type: currentType,
    title: $('ann-title').value.trim(),
    rule: $('ann-rule').value.trim(),
    review: $('ann-review').value.trim(),
    prdRef: $('ann-prdref').value.trim()
  };
  return v;
}

function scheduleSave(immediate) {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (immediate) return saveAnnotations();
  saveTimer = setTimeout(() => { saveTimer = null; saveAnnotations(); }, 400);
}

// 把编辑区内容写回当前条；返回是否有改动
function flushCurrent() {
  if (!groupCtx) return false;
  const a = currentAnno();
  if (!a) return false;
  const v = readEditor();
  const same = a.type === v.type && (a.title || '') === v.title &&
    (a.rule || a.content || '') === v.rule && (a.review || '') === v.review &&
    (a.prdRef || '') === v.prdRef;
  if (same) return false;
  a.type = v.type;
  a.title = v.title;
  a.rule = v.rule;
  a.review = v.review;
  a.prdRef = v.prdRef;
  a.updatedAt = Date.now();
  scheduleSave();
  renderGroupList();
  $('modal-title').textContent = a.title || '（无标题）';
  return true;
}

function updateSaveLabel() {
  const btn = $('btn-anno-save');
  if (!groupCtx) { btn.textContent = '保存'; return; }
  const i = groupCtx.ids.indexOf(groupCtx.cur);
  btn.textContent = i < groupCtx.ids.length - 1 ? '保存并下一条' : '保存并关闭';
}

function renderGroupList() {
  if (!groupCtx) return;
  const items = groupCtx.ids.map((id) => annotations.find((x) => x.id === id)).filter(Boolean);

  const chips = $('g-chips');
  chips.innerHTML = '';
  const counts = {};
  items.forEach((a) => { counts[a.type || ''] = (counts[a.type || ''] || 0) + 1; });
  const mkChip = (key, label, n) => {
    const c = document.createElement('button');
    c.className = 'g-chip' + ((groupCtx.filter || '') === key ? ' active' : '');
    c.textContent = label + ' ' + n;
    c.onclick = () => { groupCtx.filter = key; renderGroupList(); };
    chips.appendChild(c);
  };
  mkChip('', '全部', items.length);
  Object.keys(counts).forEach((k) => {
    const t = ANNO_TYPES[k] || { label: k || '未分类' };
    mkChip(k, t.label.replace('异常态/状态', '异常'), counts[k]);
  });

  const box = $('g-items');
  box.innerHTML = '';
  const shown = items.filter((a) => !groupCtx.filter || (a.type || '') === groupCtx.filter);
  if (!shown.length) box.innerHTML = '<div class="g-empty">该类型下暂无</div>';
  shown.forEach((a) => {
    const d = document.createElement('div');
    d.className = 'g-item' + (a.id === groupCtx.cur ? ' active' : '');
    d.dataset.type = a.type || '';
    d.innerHTML = '<span class="g-no"></span><span class="g-dot"></span><div class="g-title"></div>';
    d.querySelector('.g-no').textContent = annoNo(a.id);
    d.querySelector('.g-title').textContent = a.title || '（无标题）';
    d.onclick = () => selectGroupItem(a.id);
    box.appendChild(d);
  });
}

// 改绑按钮必须跟着当前选中项走：打开弹窗、切换批注、新增一条后都要刷新
function updateRebindButton(a) {
  const rb = $('btn-anno-rebind');
  if (!rb) return;
  const cur = a || (groupCtx ? currentAnno() : annotations.find((x) => x.id === editingId));
  if (!cur || cur.selector === undefined) { rb.style.display = 'none'; return; }
  rb.style.display = '';
  const no = annoNo(cur.id);
  rb.textContent = groupCtx ? ('改绑 ' + (no || '此条')) : '改绑此条';
}

function selectGroupItem(id) {
  if (!groupCtx || groupCtx.cur === id) return;
  flushCurrent();
  groupCtx.cur = id;
  editingId = id;
  const a = currentAnno();
  fillEditor(a);
  $('modal-title').textContent = (a && a.title) || '（无标题）';
  renderGroupList();
  updateRebindButton(a);
  updateSaveLabel();
}

function openSingle(a) {
  groupCtx = null;
  $('modal').classList.remove('group-mode');
  $('modal-gno').textContent = '';
  $('modal-meta').textContent = '';
  $('g-chips').innerHTML = '';
  $('g-items').innerHTML = '';
  editingId = a ? a.id : null;
  $('btn-anno-del').style.display = a ? '' : 'none';
  $('btn-anno-add-here').style.display = 'none';
  // 只在编辑既有批注时给改绑入口：新加的还没落库，改绑会 404
  updateRebindButton(a);
  if (!a) {
    currentType = 'field';
    $('modal-title').textContent = '添加批注';
    ['ann-title', 'ann-rule', 'ann-review', 'ann-prdref']
      .forEach((k) => { $(k).value = ''; });
    renderRulePreview();
  } else {
    $('modal-title').textContent = '编辑批注';
    fillEditor(a);
  }
  renderTypeGrid();
  updateSaveLabel();
  $('modal-mask').style.display = 'flex';
  $('modal-mask').classList.add('show');
}

function openGroup(gno, ids, focusId) {
  const items = (ids || []).map((id) => annotations.find((x) => x.id === id)).filter(Boolean);
  if (!items.length) return;
  if (items.length === 1) { openSingle(items[0]); return; }
  groupCtx = {
    gno: gno || '',
    ids: items.map((x) => x.id),
    cur: (focusId && items.some((x) => x.id === focusId)) ? focusId : items[0].id,
    filter: ''
  };
  editingId = groupCtx.cur;
  const first = items[0];
  $('modal').classList.add('group-mode');
  $('modal-gno').textContent = groupCtx.gno + '·' + items.length;
  $('modal-meta').textContent = first.page || '';
  $('modal-meta').title = first.selector || '';
  $('modal-title').textContent = first.title || '（无标题）';
  $('btn-anno-del').style.display = '';
  $('btn-anno-add-here').style.display = '';
  updateRebindButton(currentAnno());
  fillEditor(currentAnno());
  renderGroupList();
  updateSaveLabel();
  $('modal-mask').style.display = 'flex';
  $('modal-mask').classList.add('show');
}

function openModal(mode, a) {
  openSingle(mode === 'edit' && a ? a : null);
}

function closeModal() {
  const dirty = groupCtx ? flushCurrent() : false;
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (dirty) saveAnnotations();
  $('modal-mask').style.display = 'none';
  $('modal-mask').classList.remove('show');
  $('modal').classList.remove('group-mode');
  editingId = null;
  pendingSel = null;
  groupCtx = null;
  renderList();
}

// 改绑：把当前正在编辑的这条（聚合模式下是整组）挪到另一个元素上
function rebindCurrent() {
  // 只改绑当前选中的那条。聚合弹窗里左边选了 B-166 就只动 B-166，
  // 不再整组一起挪——整组误伤过一次，这个按钮必须按用户选中的那条走。
  const cur = groupCtx ? currentAnno() : annotations.find((x) => x.id === editingId);
  if (!cur) return;
  const id = cur.id;
  closeModal();          // 先把编辑器里的改动落库，再出去选元素
  startBindMany([id]);
}

// 在本组同一个控件下新增一条
function addAnnotationHere() {
  if (!groupCtx) return;
  const first = currentAnno() || annotations.find((x) => x.id === groupCtx.ids[0]);
  if (!first) return;
  const na = {
    id: 'a' + Math.random().toString(36).slice(2, 9),
    level: 'element',
    selector: first.selector,
    selectors: first.selectors,
    page: first.page,
    type: 'field', title: '', rule: '', review: '', prdRef: '',
    createdAt: Date.now(), updatedAt: Date.now()
  };
  annotations.push(na);
  groupCtx.ids.push(na.id);
  groupCtx.cur = na.id;
  groupCtx.filter = '';
  editingId = na.id;
  updateRebindButton(na);
  $('modal-gno').textContent = groupCtx.gno + '·' + groupCtx.ids.length;
  fillEditor(na);
  renderGroupList();
  updateSaveLabel();
  $('ann-title').focus();
  scheduleSave();
}

async function saveAnnotation() {
  if (groupCtx) {
    flushCurrent();
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    await saveAnnotations();
    const i = groupCtx.ids.indexOf(groupCtx.cur);
    if (i >= 0 && i < groupCtx.ids.length - 1) selectGroupItem(groupCtx.ids[i + 1]);
    else closeModal();
    return;
  }
  const v = readEditor();
  if (!v.title && !v.rule) { alert('标题和规则至少填一项'); return; }
  if (editingId) {
    const a = annotations.find((x) => x.id === editingId);
    if (a) {
      a.type = v.type; a.title = v.title;
      a.rule = v.rule; a.review = v.review;
      a.prdRef = v.prdRef;
      a.updatedAt = Date.now();
    }
  } else {
    if (!pendingSel) { alert('尚未选择原型元素，请点「＋ 添加批注」后在原型上点选'); return; }
    annotations.push({
      id: 'a' + Math.random().toString(36).slice(2, 9),
      level: 'element',
      selector: pendingSel.selector,
      selectors: pendingSel.selectors,
      page: pendingSel.page || '',
      type: v.type, title: v.title, rule: v.rule,
      review: v.review, prdRef: v.prdRef,
      createdAt: Date.now(), updatedAt: Date.now()
    });
  }
  await saveAnnotations();
  closeModal();
  if (window.annoSparkle) window.annoSparkle($('btn-add-anno'), 3);
}

async function deleteCurrentAnnotation() {
  const id = groupCtx ? groupCtx.cur : editingId;
  if (!id) return;
  const a = annotations.find((x) => x.id === id);
  if (!confirm('删除这条批注？' + (a && a.title ? '\n' + a.title : ''))) return;
  const ctx = groupCtx;
  const idx = ctx ? ctx.ids.indexOf(id) : -1;
  annotations = annotations.filter((x) => x.id !== id);
  if (!ctx) {
    await saveAnnotations();
    closeModal();
    return;
  }
  ctx.ids = ctx.ids.filter((x) => x !== id);
  if (!ctx.ids.length) { await saveAnnotations(); closeModal(); return; }
  if (ctx.ids.length === 1) {
    const last = annotations.find((x) => x.id === ctx.ids[0]);
    await saveAnnotations();
    closeModal();
    if (last) openSingle(last);
    return;
  }
  ctx.cur = ctx.ids[Math.min(idx, ctx.ids.length - 1)];
  editingId = ctx.cur;
  $('modal-gno').textContent = ctx.gno + '·' + ctx.ids.length;
  fillEditor(currentAnno());
  renderGroupList();
  updateSaveLabel();
  await saveAnnotations();
}
function annCard(a, gno) {
  const t = ANNO_TYPES[a.type] || { label: a.type || '未分类', color: '#888780' };
  const card = document.createElement('div');
  card.className = 'ann-card';
  card.innerHTML =
    '<div class="ann-head">' +
    '<span class="ann-gno"></span>' +
    '<span class="ann-no"></span>' +
    '<span class="ann-tag"></span>' +
    '<span class="ann-title"></span>' +
    '</div>' +
    '<div class="ann-body"></div>' +
    '<div class="ann-ref"></div>' +
    '<div class="ann-actions">' +
    '<button class="a-locate">定位</button>' +
    '<button class="a-rebind ghost">改绑</button>' +
    '<button class="a-edit">编辑</button>' +
    '<button class="a-del">删除</button>' +
    '</div>';
  const gnoEl = card.querySelector('.ann-gno');
  if (gno) gnoEl.textContent = gno; else gnoEl.remove();
  card.querySelector('.ann-no').textContent = annoNo(a.id);
  const tag = card.querySelector('.ann-tag');
  tag.textContent = t.label;
  tag.dataset.type = a.type || '';
  card.querySelector('.ann-title').textContent = a.title || '（无标题）';
  const body = card.querySelector('.ann-body');
  body.textContent = '';
  const segs = [
    ['规则', a.rule || a.content || ''],
    ['评审意见', a.review || '']
  ];
  segs.forEach(([label, val]) => {
    if (!val) return;
    const line = document.createElement('div');
    if (label === '规则') {
      // 规则里可能是 Markdown（表格最常见），渲染出来才看得懂
      line.innerHTML = '<b>规则：</b>';
      const wrap = document.createElement('div');
      wrap.className = 'md-body';
      wrap.innerHTML = MD.render(val);
      line.appendChild(wrap);
    } else {
      line.innerHTML = '<b>' + label + '：</b>';
      line.appendChild(document.createTextNode(val));
    }
    body.appendChild(line);
  });
  card.querySelector('.ann-ref').textContent = a.prdRef ? ('来源：' + a.prdRef) : '';
  card.querySelector('.a-locate').onclick = () => { switchTab('proto'); postToFrame({ type: 'anno:highlight', id: a.id }); };
  card.querySelector('.a-rebind').onclick = () => startBindMany([a.id]);
  card.querySelector('.a-edit').onclick = () => openModal('edit', a);
  card.querySelector('.a-del').onclick = async () => {
    if (!confirm('删除这条批注？' + (a.title ? '\n' + a.title : ''))) return;
    annotations = annotations.filter((x) => x.id !== a.id);
    await saveAnnotations();
  };
  return card;
}

// 同一控件有多条时：组头 + 紧凑行，点行进入双栏弹窗
function groupBlock(g, items) {
  const open = groupOpen[g.key] !== undefined ? groupOpen[g.key] : g.count <= 3;
  const el = document.createElement('div');
  el.className = 'g-block';
  const head = document.createElement('div');
  head.className = 'g-block-head';
  head.innerHTML = '<span class="g-gno"></span><span class="g-count"></span>' +
    '<span class="g-page"></span><button class="g-rebind ghost" type="button">改绑整组</button><span class="g-toggle"></span>';
  head.querySelector('.g-gno').textContent = g.gno;
  head.querySelector('.g-count').textContent = items.length + ' 条';
  head.querySelector('.g-page').textContent = g.page || '';
  head.querySelector('.g-toggle').textContent = open ? '收起' : '展开';
  head.onclick = () => { groupOpen[g.key] = !open; renderList(); };
  const grb = head.querySelector('.g-rebind');
  if (grb) grb.onclick = (ev) => { ev.stopPropagation(); startBindMany(items.map((x) => x.id)); };
  el.appendChild(head);
  if (!open) return el;
  const rows = document.createElement('div');
  rows.className = 'g-rows';
  items.forEach((a) => {
    const r = document.createElement('div');
    r.className = 'g-row';
    r.dataset.type = a.type || '';
    r.innerHTML = '<span class="ann-no"></span><span class="g-dot"></span><span class="ann-title"></span>';
    r.querySelector('.ann-no').textContent = annoNo(a.id);
    r.querySelector('.ann-title').textContent = a.title || '（无标题）';
    r.title = (ANNO_TYPES[a.type] ? ANNO_TYPES[a.type].label + ' · ' : '') +
      (a.title || '') + (a.prdRef ? '\nPRD ' + a.prdRef : '');
    r.onclick = () => openGroup(g.gno, g.items.map((x) => x.id), a.id);
    rows.appendChild(r);
  });
  el.appendChild(rows);
  return el;
}

/* ---------- 清单分段 + 全局批注管理 ---------- */
function updateSegCounts() {
  const el = annotations.filter((a) => !a.mergedInto && (a.level === 'element' || a.level === 'zone')).length;
  const gl = annotations.filter((a) => !a.mergedInto && a.level === 'global').length;
  if ($('seg-elem-n')) $('seg-elem-n').textContent = el;
  if ($('seg-global-n')) $('seg-global-n').textContent = gl;
}

function switchListSeg(name) {
  listSeg = name;
  document.querySelectorAll('.list-seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.seg === name);
  });
  $('elem-view').style.display = name === 'elem' ? '' : 'none';
  $('global-view').style.display = name === 'global' ? '' : 'none';
  if (name === 'global') renderGlobalList();
}

function renderGlobalList() {
  updateSegCounts();
  const box = $('global-list');
  if (!box) return;
  const kw = ($('global-search').value || '').trim();
  const all = annotations.filter((a) => !a.mergedInto && a.level === 'global');
  const list = all.filter((a) => !kw ||
    ((a.title || '') + (a.rule || '') + (a.prdRef || '')).indexOf(kw) >= 0);
  $('global-stat').textContent = kw
    ? ('筛选出 ' + list.length + ' 条 / 共 ' + all.length + ' 条')
    : ('共 ' + all.length + ' 条，可逐条绑定到原型元素');
  if (!list.length) {
    box.innerHTML = '<div class="empty-hint">' + (all.length ? '没有匹配的全局批注' : '暂无全局批注') + '</div>';
    return;
  }
  box.innerHTML = '';
  list.forEach((a) => box.appendChild(globalCard(a)));
}

function flagText(a) {
  if (a.downgradeWhy) {
    const s = a.downgradeScore ? ('匹配度 ' + a.downgradeScore + '%，') : '';
    return s + a.downgradeWhy;
  }
  return (a.downgradeScore ? '匹配度 ' + a.downgradeScore + '%，' : '') + '已从元素转全局';
}

function globalCard(a) {
  const t = ANNO_TYPES[a.type] || { label: a.type || '未分类', color: '#888780' };
  const card = document.createElement('div');
  card.className = 'g-card';
  card.innerHTML =
    '<div class="g-head"><span class="ann-tag"></span><span class="g-title"></span><span class="g-ref"></span></div>' +
    '<div class="g-rule"></div>' +
    (a.downgraded ? '<div class="g-flag">' + flagText(a) + '</div>' : '') +
    '<div class="g-actions">' +
    '<button class="g-bind primary" type="button">绑定到元素</button>' +
    '<button class="g-edit ghost" type="button">编辑</button>' +
    '<button class="g-del ghost" type="button">删除</button>' +
    '</div>';
  const tag = card.querySelector('.ann-tag');
  tag.textContent = t.label;
  tag.dataset.type = a.type || '';
  card.querySelector('.g-title').textContent = a.title || '（无标题）';
  card.querySelector('.g-ref').textContent = a.prdRef ? ('PRD ' + a.prdRef) : '';
  card.querySelector('.g-rule').textContent = a.rule || '';
  card.querySelector('.g-bind').onclick = () => startBind(a.id);
  card.querySelector('.g-edit').onclick = () => openModal('edit', a);
  card.querySelector('.g-del').onclick = async () => {
    if (!confirm('删除这条全局批注？' + (a.title ? '\n' + a.title : ''))) return;
    annotations = annotations.filter((x) => x.id !== a.id);
    await saveAnnotations();
    renderGlobalList();
  };
  return card;
}

// 进入点选模式，把选中的元素绑给这条（或这一组）批注
function startBind(annoId) {
  startBindMany(Array.isArray(annoId) ? annoId : [annoId]);
}

function startBindMany(ids) {
  const list = (ids || []).map((id) => annotations.find((x) => x.id === id)).filter(Boolean);
  const a = list[0];
  if (!currentId || !a) { alert('找不到要改绑的批注，刷新一下再试'); return; }
  // 没有原型时无法点选，直接提示，不要只亮一根提示条让人干等
  if (!frame.getAttribute('src') || frame.classList.contains('blank')) {
    const tip = $('global-tip');
    if (tip) {
      tip.textContent = '这个项目还没有原型，无法绑定到元素';
      tip.classList.remove('ok');
    }
    return;
  }
  pendingBindIds = list.map((x) => x.id);
  switchTab('proto');
  setPicking(true);
  // 关键：必须通知 iframe 进入拾取模式，只改父页面状态是点不中的
  postToFrame({ type: 'anno:pick' });
  renderPickBar();   // 文案由 renderPickBar 依据 pendingBindIds 生成
}

// 一次改绑多条（聚合弹窗里整组改绑）
async function bindAnnosToElement(ids, selector, selectors, page) {
  if (ids.length <= 1) return bindAnnoToElement(ids[0], selector, selectors, page);
  let ok = 0;
  for (const id of ids) {
    try {
      const r = await api('/api/projects/' + currentId + '/annotations/' + id, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ level: 'element', selector: selector, selectors: selectors, page: page })
      });
      const d = await r.json();
      const i = annotations.findIndex((x) => x.id === id);
      if (i >= 0 && d.annotation) annotations[i] = d.annotation;
      ok++;
    } catch (e) { /* 单条失败不影响其他 */ }
  }
  renderList();
  postFrameLoad();
  switchTab('list');
  switchListSeg('elem');
  const tip = $('global-tip');
  if (tip) {
    tip.textContent = ok + ' 条批注已改绑到这个元素';
    tip.classList.add('ok');
    setTimeout(() => { tip.classList.remove('ok'); }, 3000);
  }
}

async function bindAnnoToElement(id, selector, selectors, page) {
  try {
    const r = await api('/api/projects/' + currentId + '/annotations/' + id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'element', selector: selector, selectors: selectors, page: page })
    });
    const d = await r.json();
    const i = annotations.findIndex((x) => x.id === id);
    if (i >= 0 && d.annotation) annotations[i] = d.annotation;
    renderList();
    // 让 iframe 重新渲染浮标，否则回到原型页看不到刚绑上的这一条
    postFrameLoad();
    switchTab('list');
    switchListSeg('elem');   // 绑到元素了，就该在元素段里看到它
    const tip = $('global-tip');
    if (tip) {
      tip.textContent = '已绑定「' + ((d.annotation && d.annotation.title) || '') + '」到元素';
      tip.classList.add('ok');
      setTimeout(() => { tip.classList.remove('ok'); }, 3000);
    }
  } catch (e) {
    alert('绑定失败：' + e.message);
  }
}

function renderList() {
  const box = $('list-container');
  const stat = $('list-stat');
  if (!annotations.some((a) => !a.mergedInto)) {
    if (stat) stat.textContent = '';
    box.innerHTML = '<div class="empty-hint">暂无批注</div>';
    return;
  }
  const placed = annotations.filter((a) => !a.mergedInto && (a.level === 'element' || a.level === 'zone') && a.selector);
  const loose = annotations.filter((a) => !a.mergedInto && a.level === 'element' && !a.selector);
  const groups = buildGroups(placed);
  const hit = (a) => !currentFilter || a.type === currentFilter;
  const visible = annotations.filter((a) => !a.mergedInto && (a.level === 'element' || a.level === 'zone'));
  if (stat) stat.textContent = groups.length + ' 个控件 · ' + visible.length + ' 条规则';
  updateSegCounts();
  box.innerHTML = '';
  let shown = 0;
  groups.forEach((g) => {
    const items = g.items.filter(hit);
    if (!items.length) return;
    shown += items.length;
    box.appendChild(g.count === 1 ? annCard(items[0], g.gno) : groupBlock(g, items));
  });
  loose.filter(hit).forEach((a) => { shown++; box.appendChild(annCard(a)); });
  if (!shown) box.innerHTML = '<div class="empty-hint">当前筛选无结果</div>';
}

/* ---------- AI 工作流 ---------- */
async function loadConfig() {
  try {
    const c = await (await api('/api/config')).json();
    currentModel = c.defaultModel || 'flash';
    const sel = $('model-select');
    sel.innerHTML = '';
    c.models.forEach((m) => {
      const o = document.createElement('option');
      o.value = m.key;
      o.textContent = m.label;
      sel.appendChild(o);
    });
    sel.value = currentModel;
    if (!c.hasKey) $('btn-gen-all').disabled = true;
    pageMap = c.pageMap || {};
    if (!c.hasKey) $('gen-status').textContent = '未配置 DeepSeek API key，AI 功能不可用';
  } catch (e) {
    console.error('加载配置失败', e);
  }
}

async function fetchPrd() {
  if (!currentId) { alert('先选择一个项目'); return; }
  const url = $('feishu-url').value.trim();
  if (!url) { alert('先粘贴飞书链接'); return; }
  const btn = $('btn-fetch-prd');
  btn.disabled = true; btn.textContent = '拉取中…';
  try {
    const r = await api('/api/projects/' + currentId + '/prd/fetch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url })
    });
    const d = await r.json();
    await loadPrd();
    splitItems = []; scannedElements = []; alignMatches = [];
    $('btn-ai-align').disabled = true;
    $('ai-status').textContent = 'PRD 已拉取（' + d.length + ' 字符），可拆条';
    await loadProjects();
    alert('PRD 拉取成功，正文 + 嵌入表格已合并');
  } catch (e) {
    alert('飞书拉取失败：' + e.message);
  } finally {
    btn.disabled = false; btn.textContent = '从飞书拉取';
  }
}

async function aiSplit() {
  if (!currentId) { alert('先选择一个项目'); return; }
  const btn = $('btn-ai-split');
  btn.disabled = true;
  $('ai-status').textContent = '拆条中…（' + currentModel + '）';
  try {
    const r = await api('/api/projects/' + currentId + '/ai/split', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: currentModel })
    });
    const d = await r.json();
    splitItems = d.items || [];
    scannedElements = []; alignMatches = [];
    $('ai-status').textContent = '已拆 ' + splitItems.length + ' 条，可扫描对齐';
    $('btn-ai-align').disabled = false;
    renderAlignQueue();
  } catch (e) {
    $('ai-status').textContent = '拆条失败：' + e.message;
    alert('拆条失败：' + e.message);
  } finally {
    btn.disabled = false;
  }
}

let scanTimer = null;
let scanRetry = 0;
function aiScanAlign() {
  if (!splitItems.length) { alert('先拆条'); return; }
  if (!currentId) { alert('先选择一个项目'); return; }
  switchTab('proto');
  $('ai-status').textContent = '扫描原型元素中…';
  scanRetry = 0;
  // 延迟 1.5s 再扫，给 Vue 等动态框架渲染时间；太早扫只能拿到骨架
  setTimeout(() => postToFrame({ type: 'anno:scan' }), 1500);
  // 超时兜底：12 秒内 iframe 没回消息，说明脚本没就绪，明确提示而非无限转圈
  clearTimeout(scanTimer);
  scanTimer = setTimeout(() => {
    if ($('ai-status').textContent.includes('扫描原型元素中')) {
      $('ai-status').textContent = '扫描超时：原型脚本未就绪，请点原型页「刷新原型」后重试';
    }
  }, 12000);
}

async function doAlign(elements) {
  // 元素太少说明 Vue 还没渲染完，自动延迟重试一次
  if (elements.length < 5 && scanRetry < 1) {
    scanRetry++;
    $('ai-status').textContent = '元素偏少，等待原型渲染后重试扫描…';
    setTimeout(() => postToFrame({ type: 'anno:scan' }), 2000);
    return;
  }
  clearTimeout(scanTimer);
  scannedElements = elements;
  $('ai-status').textContent = '已扫 ' + elements.length + ' 个元素，AI 对齐中…';
  try {
    const r = await api('/api/projects/' + currentId + '/ai/align', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: splitItems, elements, model: currentModel })
    });
    const d = await r.json();
    alignMatches = (d.matches || []).map((m) => ({ ...m, confirmed: false, ignored: false }));
    $('ai-status').textContent = '对齐完成：' + alignMatches.length + ' 条建议，请逐条确认';
    switchTab('ai');
    renderAlignQueue();
  } catch (e) {
    $('ai-status').textContent = '对齐失败：' + e.message;
    alert('对齐失败：' + e.message);
  }
}

function renderAlignQueue() {
  const box = $('ai-queue');
  const active = alignMatches.filter((m) => !m.confirmed && !m.ignored);
  if (!active.length) {
    const remain = alignMatches.filter((m) => m.confirmed).length;
    if (alignMatches.length) {
      box.innerHTML = '<div class="empty-hint">已确认 ' + remain + ' 条' + (remain ? '' : '') + '，全部处理完毕。可在「批注清单」查看</div>';
    } else if (splitItems.length) {
      box.innerHTML = '<div class="empty-hint">已拆 ' + splitItems.length + ' 条，点「② 扫描元素 + AI 对齐」开始</div>';
    } else {
      box.innerHTML = '<div class="empty-hint">拆条后点「② 扫描元素 + AI 对齐」，结果在这里逐条确认</div>';
    }
    return;
  }
  box.innerHTML = '';
  alignMatches.forEach((m, i) => {
    if (m.confirmed || m.ignored) return;
    const item = splitItems[m.itemIndex];
    const el = scannedElements[m.elementIndex];
    if (!item || !el) return;
    const t = ANNO_TYPES[item.type] || { label: item.type || '未分类', color: '#888780' };
    const key = (item.ref || '') + '|' + (item.type || 'field');
    const exists = annotations.some((a) => ((a.prdRef || '') + '|' + (a.type || '')) === key);
    const card = document.createElement('div');
    card.className = 'align-card';
    card.innerHTML =
      '<div class="align-head">' +
      '<span class="align-tag"></span>' +
      '<span class="align-title"></span>' +
      '<span class="align-bound"></span>' +
      '<span class="align-conf"></span>' +
      '</div>' +
      '<div class="align-content"></div>' +
      '<div class="align-target"><b></b><span class="align-elem"></span></div>' +
      '<div class="align-reason"></div>' +
      '<div class="align-actions">' +
      '<button class="align-ok"></button>' +
      '<button class="align-skip">忽略</button>' +
      '</div>';
    const tag = card.querySelector('.align-tag');
    tag.textContent = t.label;
    tag.dataset.type = item.type || '';
    card.querySelector('.align-title').textContent = item.title || '（无标题）';
    if (exists) {
      const b = card.querySelector('.align-bound');
      b.textContent = '已绑定·确认将覆盖';
      card.querySelector('.align-ok').textContent = '确认覆盖';
    } else {
      card.querySelector('.align-ok').textContent = '确认绑定';
    }
    card.querySelector('.align-conf').textContent = Math.round((m.confidence || 0) * 100) + '%';
    card.querySelector('.align-content').textContent = item.content || '';
    card.querySelector('.align-target b').textContent = '<' + el.tag + '>';
    card.querySelector('.align-elem').textContent = (el.text || el.placeholder || '').slice(0, 40);
    card.querySelector('.align-reason').textContent = '匹配依据：' + (m.reason || '');
    card.querySelector('.align-ok').onclick = () => confirmMatch(i);
    card.querySelector('.align-skip').onclick = () => { alignMatches[i].ignored = true; renderAlignQueue(); };
    box.appendChild(card);
  });
}

async function confirmMatch(i) {
  const m = alignMatches[i];
  const item = splitItems[m.itemIndex];
  const el = scannedElements[m.elementIndex];
  if (!item || !el) return;
  // 稳定 key：prdRef + type，用于增量更新去重
  const key = (item.ref || '') + '|' + (item.type || 'field');
  const existing = annotations.find((a) => ((a.prdRef || '') + '|' + (a.type || '')) === key);
  if (existing) {
    existing.selector = el.selector;
    existing.selectors = el.selectors || [el.selector];
    if (item.title) existing.title = item.title;
    if (item.content) existing.content = item.content;
    existing.updatedAt = Date.now();
  } else {
    annotations.push({
      id: 'a' + Math.random().toString(36).slice(2, 9),
      selector: el.selector,
      selectors: el.selectors || [el.selector],
      type: item.type || 'field',
      title: item.title || '',
      content: item.content || '',
      prdRef: item.ref || '',
      createdAt: Date.now(), updatedAt: Date.now()
    });
  }
  alignMatches[i].confirmed = true;
  await saveAnnotations();
  renderAlignQueue();
}

/* ---------- 一键生成批注稿 ---------- */
let genScanResolver = null;

function genStatus(text, step) {
  $('gen-status').textContent = text;
  if (step) {
    const box = $('gen-steps');
    const div = document.createElement('div');
    div.className = 'gen-step';
    div.textContent = text;
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
  }
}

// 等 iframe 扫描结果（带延迟 + 元素太少重试，应对 Vue 动态渲染）
function genScanElements() {
  return new Promise((resolve, reject) => {
    let retry = 0;
    let timer = null;
    let tick = null;
    const clear = () => { clearTimeout(timer); clearInterval(tick); timer = null; tick = null; };
    const attempt = () => {
      genScanResolver = (elements) => {
        clear();
        if (elements.length < 5 && retry < 1) {
          retry++;
          genStatus('元素偏少，等待原型渲染后重试扫描…', true);
          setTimeout(attempt, 2000);
          return;
        }
        genScanResolver = null;
        resolve(elements);
      };
      postToFrame({ type: 'anno:scan-all' });
      // 多页扫描：7 个页面 × 每页几十个弹窗/下钻触发，还有阶段探索，
      // 30 秒根本不够。放宽到 4 分钟，期间显示进度避免看起来卡死。
      const started = Date.now();
      tick = setInterval(() => {
        if (!genScanResolver) return;
        const sec = Math.round((Date.now() - started) / 1000);
        genStatus('正在扫描原型页面与弹窗… ' + sec + 's（多页扫描较慢，请稍候）');
      }, 5000);
      timer = setTimeout(() => {
        clear();
        if (genScanResolver) {
          genScanResolver = null;
          reject(new Error('扫描超时：原型未就绪，请点原型页「刷新原型」'));
        }
      }, 240000);
    };
    switchTab('proto');
    setTimeout(attempt, 1500);
  });
}

async function generateAll() {
  const btn = $('btn-gen-all');
  if (btn.disabled) return;
  if (!currentId) { alert('先选择项目'); return; }
  btn.disabled = true;
  $('gen-steps').innerHTML = '';
  try {
    genStatus('第 1/4 步：拆条 PRD（三段式）…', true);
    const sr = await api('/api/projects/' + currentId + '/ai/split', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: currentModel, force: true })
    });
    const sd = await sr.json();
    const items = sd.items || [];
    if (!items.length) throw new Error('拆条结果为空');
    genStatus('拆出 ' + items.length + ' 条规则', true);

    genStatus('第 2/4 步：扫描原型元素…', true);
    const elements = await genScanElements();
    genStatus('扫到 ' + elements.length + ' 个可交互元素', true);

    genStatus('第 3/4 步：全量归位（绑元素 / 归全局规则）…', true);
    const ar = await api('/api/projects/' + currentId + '/ai/align-all', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items, elements, model: currentModel })
    });
    const ad = await ar.json();
    genStatus('归位完成：' + ad.element + ' 条元素批注 + ' + ad.global + ' 条全局规则', true);

    genStatus('第 4/4 步：生成单文件批注稿…', true);
    annotations = ad.annotations || annotations;
    await download('/export/annotated', '原型批注稿.html');
    genStatus('已生成 原型批注稿.html（下载完成）', true);
    if (window.annoSparkle) window.annoSparkle(btn, 5);
    if (window.annoPop) window.annoPop($('gen-status'));
    await loadProjects();
    renderList();
  } catch (e) {
    genStatus('失败：' + e.message, true);
    alert('生成失败：' + e.message);
  } finally {
    btn.disabled = false;
  }
}

/* ---------- 导出 ---------- */
async function download(path, filename) {
  const r = await api('/api/projects/' + currentId + path);
  const blob = await r.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}

/* ---------- tab ---------- */
function switchTab(name) {
  if (name !== 'proto' && pickOn) cancelPick();
  document.querySelectorAll('#tabs .tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.tab === name);
  });
  document.querySelectorAll('.tab-pane').forEach((p) => {
    p.classList.remove('active');
  });
  $('pane-' + name).classList.add('active');
}

/* ---------- 主题 ---------- */
const THEME_KEY = 'annokit-theme';
const THEME_MODES = ['system', 'light', 'dark'];
const THEME_LABEL = { system: '跟随系统', light: '浅色', dark: '深色' };
const THEME_ICON = {
  system: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.8" stroke="currentColor" stroke-width="1.2"/><path d="M8 2.2a5.8 5.8 0 0 1 0 11.6z" fill="currentColor"/></svg>',
  light: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="3.1" stroke="currentColor" stroke-width="1.2"/><path d="M8 1.2v1.6M8 13.2v1.6M1.2 8h1.6M13.2 8h1.6M3.2 3.2l1.15 1.15M11.65 11.65l1.15 1.15M12.8 3.2l-1.15 1.15M4.35 11.65L3.2 12.8" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
  dark: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13.4 9.6A5.7 5.7 0 0 1 6.4 2.6a5.8 5.8 0 1 0 7 7z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>'
};
function getThemeMode() {
  try { return localStorage.getItem(THEME_KEY) || 'system'; } catch (e) { return 'system'; }
}
function systemPrefersDark() {
  return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}
function resolveTheme(mode) {
  return (mode === 'dark' || (mode === 'system' && systemPrefersDark())) ? 'dark' : 'light';
}
function applyTheme(mode) {
  const root = document.documentElement;
  root.dataset.theme = resolveTheme(mode);
  root.dataset.themeMode = mode;
  const btn = $('btn-theme');
  if (btn) {
    btn.innerHTML = THEME_ICON[mode] || THEME_ICON.system;
    btn.title = '主题：' + (THEME_LABEL[mode] || '跟随系统') + '（点击切换）';
  }
}
function cycleTheme() {
  const cur = getThemeMode();
  const next = THEME_MODES[(THEME_MODES.indexOf(cur) + 1) % THEME_MODES.length];
  try { localStorage.setItem(THEME_KEY, next); } catch (e) {}
  applyTheme(next);
}
if (window.matchMedia) {
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const onSysChange = () => { if (getThemeMode() === 'system') applyTheme('system'); };
  if (mq.addEventListener) mq.addEventListener('change', onSysChange);
  else if (mq.addListener) mq.addListener(onSysChange);
}

/* ---------- 事件绑定 ---------- */
window.addEventListener('message', (ev) => {
  const d = ev.data;
  if (!d || !d.type) return;
  if (d.type === 'anno:picked') {
    setPicking(false);
    if (pendingBindIds.length) {
      const ids = pendingBindIds.slice();
      pendingBindIds = [];
      const h = d.hash || '';
      const pg = (pageMap && (pageMap[h] || pageMap[h.split('/')[0]])) || '';
      bindAnnosToElement(ids, d.selector, d.selectors, pg);
      return;
    }
    // 必须记下页面：否则新批注 page 为空，pageMatch 会放行全部页面，
    // 同一选择器的浮标在所有页面标题上都冒出来
    const h0 = d.hash || '';
    const pg0 = (pageMap && (pageMap[h0] || pageMap[h0.split('/')[0]])) || '';
    pendingSel = { selector: d.selector, selectors: d.selectors, page: pg0 };
    openModal('add');
    $('ann-title').value = d.text || '';
  } else if (d.type === 'anno:cancel') {
    setPicking(false);
  } else if (d.type === 'anno:verify-result') {
    const miss = d.missing || [];
    if (miss.length) {
      $('proto-hint').textContent = '原型已加载 · ' + miss.length + ' 条批注落点需检查';
      alert('原型已更新，批注全部保留。\n但有 ' + miss.length + ' 条批注在新原型里找不到对应元素：\n' +
        miss.slice(0, 8).join('\n') + (miss.length > 8 ? '\n…' : '') +
        '\n\n这些浮标可能不显示，去「批注清单」用「改绑」重新指一下即可。');
    } else {
      $('proto-hint').textContent = '原型已加载 · 批注落点全部正常';
    }
  } else if (d.type === 'anno:locate-failed') {
    $('proto-hint').textContent = '定位失败 · 该批注元素在当前原型里找不到，可能需重新改绑';
  } else if (d.type === 'anno:disarm') {
    pickArmed = false;
    renderPickBar();
  } else if (d.type === 'anno:open-group') {
    openGroup(d.gno, d.ids || []);
  } else if (d.type === 'anno:open') {
    const a = annotations.find((x) => x.id === d.id);
    if (a) { switchTab('proto'); openModal('edit', a); }
  } else if (d.type === 'anno:scanned') {
    if (genScanResolver) { genScanResolver(d.elements || []); return; }
    doAlign(d.elements || []);
  } else if (d.type === 'anno:scanned-all') {
    if (genScanResolver) { genScanResolver(d.elements || []); return; }
  }
});

$('new-project').onclick = async () => {
  const name = prompt('项目名称：');
  if (!name) return;
  const meta = await (await api('/api/projects', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name })
  })).json();
  await selectProject(meta.id);
};

$('btn-upload-proto').onclick = () => $('proto-file').click();
$('proto-file').onchange = async (e) => {
  const f = e.target.files[0];
  if (!f || !currentId) return;
  const content = await f.text();
  await api('/api/projects/' + currentId + '/prototype', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, filename: f.name })
  });
  $('proto-hint').textContent = '原型已加载，正在核对批注落点…';
  await loadProtoFrame();
  e.target.value = '';
  // 上传只覆盖原型文件，批注数据不动。但原型 DOM 变了可能让选择器失效，
  // 等 iframe 就绪后核对一次，把失效数量明确告诉用户。
  setTimeout(() => {
    try {
      frame.contentWindow.postMessage({ type: 'anno:verify' }, '*');
    } catch (err) {}
  }, 1500);
};

/* ---------- 点选元素：进入后随时可取消 ---------- */
function setPicking(on) {
  pickOn = on;
  pickArmed = false;
  const btn = $('btn-add-anno');
  btn.classList.toggle('primary', !on);
  btn.classList.toggle('ghost', on);
  btn.textContent = on ? '取消添加' : '＋ 添加批注';
  $('pick-bar').classList.toggle('on', on);
  renderPickBar();
}

// 选元素的控制面板放在 iframe 外面：原型的弹窗走 dialog.showModal()，
// 在浏览器 top layer 上，iframe 内部任何浮层都会被它的遮罩压住点不到。
function renderPickBar() {
  const arm = $('btn-pick-arm');
  if (!arm) return;
  arm.style.display = pickOn ? '' : 'none';
  arm.textContent = pickArmed ? '返回浏览' : '开始选择元素';
  arm.classList.toggle('active-arm', pickArmed);
  $('pick-bar').classList.toggle('armed', pickArmed);
  const txt = $('pick-bar').querySelector('.pick-text');
  if (txt) {
    let prefix = '';
    if (pendingBindIds.length) {
      const one = annotations.find((x) => x.id === pendingBindIds[0]) || {};
      prefix = (pendingBindIds.length > 1
        ? '把这 ' + pendingBindIds.length + ' 条'
        : '把「' + (one.title || '这条批注') + '」') + ' 绑到元素 · ';
    }
    txt.textContent = prefix + (pickArmed
      ? '准星已开：点原型上任意元素完成绑定，弹窗里的元素也能点（Esc 退回浏览）'
      : '先切页面或开弹窗，找到位置后点「开始选择元素」');
  }
}

function toggleArm() {
  if (!pickOn) return;
  pickArmed = !pickArmed;
  postToFrame({ type: pickArmed ? 'anno:arm' : 'anno:disarm' });
  renderPickBar();
}
function cancelPick() {
  if (pendingBindIds.length) pendingBindIds = [];
  if (!pickOn) return;
  setPicking(false);
  postToFrame({ type: 'anno:cancel' });
}

const rebindBtn = $('btn-anno-rebind');
if (rebindBtn) rebindBtn.onclick = rebindCurrent;
$('btn-add-anno').onclick = () => {
  if (pickOn) { cancelPick(); return; }
  switchTab('proto');
  postToFrame({ type: 'anno:pick' });
  setPicking(true);
};
const armBtn = $('btn-pick-arm');
if (armBtn) armBtn.onclick = toggleArm;
$('btn-pick-cancel').onclick = cancelPick;
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !pickOn) return;
  // 两段式：准星开着先退回浏览，没开才真取消
  if (pickArmed) toggleArm();
  else cancelPick();
});
$('btn-refresh').onclick = () => loadProtoFrame();

// 项目栏抽屉：收起后主区域铺满，边缘留一颗按钮随时展开
function setSidebar(collapsed) {
  document.body.classList.toggle('sidebar-collapsed', collapsed);
  try { localStorage.setItem('annokit-sidebar-collapsed', collapsed ? '1' : '0'); } catch (e) {}
  // iframe 自己监听 resize 重排浮标，不用重载（重载会丢掉当前页和滚动位置）
}
try {
  if (localStorage.getItem('annokit-sidebar-collapsed') === '1') {
    document.body.classList.add('sidebar-collapsed');
  }
} catch (e) {}
$('btn-sidebar-toggle').onclick = () => setSidebar(true);
$('btn-sidebar-open').onclick = () => setSidebar(false);

// 本地改完批注 → 推到云端，同事刷新分享页即见最新
$('btn-sync').onclick = async () => {
  if (!currentId) { alert('先选一个项目'); return; }
  if (!confirm('把当前项目的批注和原型同步到云端？云端现有内容会被本地这份覆盖。')) return;
  const btn = $('btn-sync'); const old = btn.textContent;
  btn.textContent = '同步中…'; btn.disabled = true;
  try {
    const r = await api('/api/projects/' + currentId + '/push-cloud', { method: 'POST' });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || '同步失败');
    alert('已同步 ' + d.count + ' 条批注' + (d.protoSynced ? ' + 原型' : '') + '到云端。同事刷新分享页即可看到最新。');
  } catch (e) {
    alert('同步失败：' + e.message);
  } finally {
    btn.textContent = old; btn.disabled = false;
  }
};

// 分享：生成一个只读在线地址，同事打开即看，刷新即拿最新批注
$('btn-share').onclick = async () => {
  if (!currentId) { alert('先选一个项目'); return; }
  const btn = $('btn-share');
  const old = btn.textContent;
  btn.disabled = true;
  try {
    // 先把本地批注推到云端，同事打开/刷新才是最新，不会看到旧内容
    btn.textContent = '同步中…';
    let pushed = 0, syncNote = '', pd = null;
    try {
      const pr = await api('/api/projects/' + currentId + '/push-cloud', { method: 'POST' });
      pd = await pr.json();
      if (pr.ok) pushed = pd.count || 0;
      else syncNote = '\n（批注未同步：' + (pd.error || '云端不可达') + '）';
    } catch (e) {
      syncNote = '\n（批注未同步：' + e.message + '）';
    }

    btn.textContent = '生成中…';
    const r = await api('/api/projects/' + currentId + '/share', { method: 'POST' });
    const d = await r.json();
    const link = (d.cloud || (d.urls || [])[0] || '').trim();
    if (!link) throw new Error('没拿到分享地址');
    try { await navigator.clipboard.writeText(link); } catch (e) {}
    alert('分享链接已复制到剪贴板：\n\n' + link +
      '\n\n· 同事直接打开，只读，不用登录\n' +
      (pushed ? '· 已同步 ' + pushed + ' 条批注' + (pd && pd.protoSynced ? ' + 原型' : '') + '到云端，他们刷新就是最新的\n' : '') +
      syncNote);
  } catch (e) {
    alert('生成失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
};

document.querySelectorAll('#tabs .tab').forEach((t) => {
  t.onclick = () => switchTab(t.dataset.tab);
});

document.querySelectorAll('.src-btn').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('.src-btn').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    const s = b.dataset.src;
    $('prd-feishu').style.display = s === 'feishu' ? 'block' : 'none';
    $('prd-editor').style.display = s === 'feishu' ? 'none' : 'block';
    if (s === 'markdown') $('prd-md-file').click();
  };
});
$('prd-md-file').onchange = async (e) => {
  const f = e.target.files[0];
  if (f) $('prd-editor').value = await f.text();
  e.target.value = '';
};
$('btn-save-prd').onclick = async () => {
  if (!currentId) { alert('先选择一个项目'); return; }
  const activeSrc = document.querySelector('.src-btn.active').dataset.src;
  const feishuUrl = activeSrc === 'feishu' ? $('feishu-url').value.trim() : '';
  const content = activeSrc === 'feishu' ? $('prd-editor').value : $('prd-editor').value;
  await api('/api/projects/' + currentId + '/prd', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, sourceType: activeSrc, feishuUrl })
  });
  splitItems = []; alignMatches = []; $('btn-ai-align').disabled = true;
  await loadProjects();
  if (window.annoSparkle) window.annoSparkle($('btn-save-prd'), 3);
  if (window.annoPop) window.annoPop($('btn-save-prd'));
};

$('btn-fetch-prd').onclick = fetchPrd;
$('model-select').onchange = (e) => { currentModel = e.target.value; };
$('btn-theme').onclick = cycleTheme;
$('btn-ai-split').onclick = aiSplit;
$('btn-ai-align').onclick = aiScanAlign;
$('btn-gen-all').onclick = generateAll;

document.querySelectorAll('.filter-btn').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('.filter-btn').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    currentFilter = b.dataset.type;
    renderList();
  };
});

$('btn-anno-save').onclick = saveAnnotation;
$('ann-rule').addEventListener('input', renderRulePreview);
$('ann-rule').addEventListener('paste', (e) => {
  // 从 Excel / 飞书 / 网页复制表格，粘进来是 HTML 或 TSV，直接转成 md 表格
  const cd = e.clipboardData;
  if (!cd) return;
  const html = cd.getData('text/html');
  const text = cd.getData('text/plain');
  const mdTable = MD.fromClipboard(html || text);
  if (!mdTable) return;
  e.preventDefault();
  const ta = e.target;
  const s0 = ta.selectionStart, s1 = ta.selectionEnd;
  const val = ta.value;
  const before = val.slice(0, s0);
  const after = val.slice(s1);
  const pad = before && !/\n\s*$/.test(before) ? '\n\n' : '';
  ta.value = before + pad + mdTable + (after && !/^\s*\n/.test(after) ? '\n\n' : '') + after;
  ta.selectionStart = ta.selectionEnd = (before + pad + mdTable).length;
  renderRulePreview();
  if (groupCtx) { flushCurrent(); } else { scheduleSave(); }
});
$('btn-anno-cancel').onclick = closeModal;
$('btn-anno-del').onclick = deleteCurrentAnnotation;
$('btn-anno-add-here').onclick = addAnnotationHere;
document.querySelectorAll('.list-seg-btn').forEach((b) => {
  b.onclick = () => switchListSeg(b.dataset.seg);
});
$('global-search').oninput = () => renderGlobalList();

$('modal-mask').onclick = (e) => { if (e.target === $('modal-mask')) closeModal(); };
// 切页/关页面前兜底落盘，避免自动保存的改动丢失
window.addEventListener('beforeunload', () => {
  if (groupCtx) { flushCurrent(); if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; saveAnnotations(); } }
});

$('btn-export-html').onclick = () => download('/export/annotated', 'prototype-annotated.html');
$('btn-export-print').onclick = () => { if (currentId) window.open('/api/projects/' + currentId + '/export/print', '_blank'); };
$('btn-export-md').onclick = () => download('/export/list?format=md', 'annotations.md');
$('btn-export-csv').onclick = () => download('/export/list?format=csv', 'annotations.csv');

/* ---------- 启动 ---------- */
applyTheme(getThemeMode());
(async () => {
  await loadConfig();
  await loadProjects();
  const list = await (await api('/api/projects')).json();
  if (list.length) await selectProject(list[0].id);
})();
