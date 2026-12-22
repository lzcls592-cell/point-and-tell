const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { execFile } = require('child_process');
// 绑定规则的唯一执行器：阈值、层级、兜底、合并全部来自 prompts/bind.md
const bindEngine = require('./bind-engine');
const mdRender = require('./public/md.js');
const { extractHintElements } = require('./proto-hints');
const protoMaper = require('./proto-map');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const PROJECTS_DIR = path.join(DATA_DIR, 'projects');
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = parseInt(process.env.PORT || '8787', 10);

// 云端同步配置（.env 里，不上云）：本地改完批注，点「同步到云端」推过去
let CLOUD_BASE = '', CLOUD_CODE = '';
try {
  const envText = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
  const env = {};
  envText.split(/\r?\n/).forEach(function (line) {
    const m = String(line).match(/^\s*([\w-]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2];
  });
  CLOUD_BASE = env.ANNO_CLOUD_BASE || '';
  CLOUD_CODE = env.ANNO_CLOUD_CODE || '';
} catch (e) {}

// ---- .env 解析（手写，保持零 npm 依赖） ----
function loadEnv() {
  const env = {};
  const p = path.join(ROOT, '.env');
  if (!fs.existsSync(p)) return env;
  const lines = fs.readFileSync(p, 'utf8').split('\n');
  lines.forEach((line) => {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  });
  return env;
}
const ENV = loadEnv();
const DEEPSEEK_API_KEY = ENV.DEEPSEEK_API_KEY || '';
const DEEPSEEK_BASE = (ENV.DEEPSEEK_BASE || 'https://api.deepseek.com').replace(/\/$/, '');

// 模型映射：前端选 pro/flash → API model 名
const MODEL_OPTIONS = {
  pro: { label: 'DeepSeek Pro', model: 'deepseek-v4-pro' },
  flash: { label: 'DeepSeek V4.1 Flash', model: 'deepseek-flash' }
};
const DEFAULT_MODEL_KEY = (ENV.DEEPSEEK_MODEL === 'deepseek-v4-pro') ? 'pro' : 'flash';

// ---- DeepSeek 调用（OpenAI ChatCompletions 兼容，原生 https） ----
function callDeepSeek(modelKey, messages, opts = {}) {
  return new Promise((resolve, reject) => {
    const model = (MODEL_OPTIONS[modelKey] || MODEL_OPTIONS.flash).model;
    const payload = {
      model,
      messages,
      temperature: opts.temperature != null ? opts.temperature : 0.1,
      max_tokens: opts.max_tokens != null ? opts.max_tokens : 16384,
      stream: false
    };
    // 拆条/对齐是结构化抽取任务，禁用思考模式直接输出（否则 token 被思考耗尽，content 为空）
    if (opts.thinking) payload.thinking = { type: 'enabled' };
    else payload.thinking = { type: 'disabled' };
    if (opts.json) payload.response_format = { type: 'json_object' };
    const body = JSON.stringify(payload);
    const req = https.request(DEEPSEEK_BASE + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + DEEPSEEK_API_KEY,
        'Content-Length': Buffer.byteLength(body)
      }
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          if (j.error) return reject(new Error(j.error.message || 'DeepSeek 调用失败'));
          const content = j.choices && j.choices[0] && j.choices[0].message ? j.choices[0].message.content : '';
          resolve(content);
        } catch (e) { reject(new Error('DeepSeek 响应解析失败: ' + data.slice(0, 300))); }
      });
    });
    req.on('error', reject);
    req.setTimeout(180000, () => { req.destroy(new Error('DeepSeek 请求超时')); });
    req.write(body);
    req.end();
  });
}

// ---- 从 AI 返回文本中稳健提取 JSON ----
function extractJson(text) {
  if (!text) return null;
  const s = String(text).trim();
  try { return JSON.parse(s); } catch (e) {}
  const m = s.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
  if (m) {
    try { return JSON.parse(m[0]); } catch (e) {}
  }
  return null;
}

// ---- 执行 lark-cli 并返回 JSON ----
function runLark(args) {
  return new Promise((resolve, reject) => {
    execFile('lark-cli', args, { maxBuffer: 64 * 1024 * 1024, timeout: 120000 }, (err, stdout) => {
      if (err) return reject(new Error('lark-cli 执行失败: ' + (err.message || '')));
      resolve(stdout);
    });
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.woff2': 'font/woff2',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}
ensureDir(PROJECTS_DIR);

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { return fallback; }
}
function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}
function uid() { return crypto.randomBytes(4).toString('hex'); }

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function sendText(res, code, text, type) {
  res.writeHead(code, { 'Content-Type': type || 'text/plain; charset=utf-8' });
  res.end(text);
}
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}
async function readJsonBody(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); }
  catch (e) { return {}; }
}

function projectDir(id) { return path.join(PROJECTS_DIR, id); }
function projectMeta(id) { return readJson(path.join(projectDir(id), 'meta.json'), null); }
function loadAnnotations(id) { return readJson(path.join(projectDir(id), 'annotations.json'), []); }

function listProjects() {
  const out = [];
  if (!fs.existsSync(PROJECTS_DIR)) return out;
  for (const name of fs.readdirSync(PROJECTS_DIR)) {
    const meta = projectMeta(name);
    if (meta) out.push(meta);
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

function saveMeta(id, meta) { writeJson(path.join(projectDir(id), 'meta.json'), meta); }

// 分享链接 → 项目 id
function findProjectByShareToken(token) {
  if (!token) return '';
  for (const m of listProjects()) {
    const meta = projectMeta(m.id);
    if (meta && meta.shareToken && meta.shareToken === token) return m.id;
  }
  return '';
}



// 批注绑定（打分、层级、兜底、合并）已全部迁到 bind-engine.js，改规则只改 prompts/bind.md

// 长 PRD 分批：按二级标题切，单节过大再按三级标题细分，最后合并到 maxChars
function splitPrdBatches(text, maxChars) {
  const lines = String(text || '').split('\n');
  const secs = [];
  let title = '', buf = [];
  const flush = () => { if (buf.length) secs.push({ title: title, text: buf.join('\n') }); };
  lines.forEach((ln) => {
    if (/^##\s+/.test(ln)) { flush(); title = ln.replace(/^##\s+/, '').trim(); buf = [ln]; }
    else buf.push(ln);
  });
  flush();

  const pieces = [];
  secs.forEach((sec) => {
    if (sec.text.length <= maxChars) { pieces.push(sec); return; }
    let sub = [], st = sec.title;
    const flushSub = () => { if (sub.length) pieces.push({ title: st, text: sub.join('\n') }); };
    sec.text.split('\n').forEach((ln) => {
      if (/^###\s+/.test(ln)) { flushSub(); st = ln.replace(/^###\s+/, '').trim(); sub = [ln]; }
      else sub.push(ln);
    });
    flushSub();
  });

  const batches = [];
  let cur = { titles: [], text: '' };
  pieces.forEach((pc) => {
    if (cur.text && cur.text.length + pc.text.length > maxChars) {
      batches.push(cur); cur = { titles: [], text: '' };
    }
    cur.titles.push(pc.title);
    cur.text += (cur.text ? '\n\n' : '') + pc.text;
  });
  if (cur.text) batches.push(cur);
  return batches;
}

// ---- 表格归属：从 PRD 的 Markdown 解析表格，把行级批注重组成表格批注 ----
// 不依赖 R-/AC- 编号（原始 PRD 没有），用「章节号 + 文本相似度」匹配。
function buildTableIndex(prdText) {
  const lines = String(prdText || '').split('\n');
  const tables = [];
  let cur = '';
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();
    if (t.startsWith('#')) cur = t.replace(/^#+\s*/, '').trim();
    if (!t.startsWith('|')) continue;
    const hdr = t.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    let j = i + 1;
    while (j < lines.length && !lines[j].trim().startsWith('|')) j++;
    if (j >= lines.length) continue;
    if (!/^\|[\s:|-]+\|$/.test(lines[j].trim())) continue;
    const rows = [];
    let k = j + 1;
    while (k < lines.length && lines[k].trim().startsWith('|')) {
      const cells = lines[k].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      rows.push(cells);
      k++;
    }
    if (!rows.length) { i = k - 1; continue; }
    const noMatch = cur.match(/^(\d+(?:\.\d+)*)/);
    tables.push({
      id: 'T' + String(tables.length + 1).padStart(2, '0'),
      section: cur,
      no: noMatch ? noMatch[1] : '',
      columns: hdr,
      rows: rows
    });
    i = k - 1;
  }
  return tables;
}

// 中文 2-gram，仅用于 PRD 表格行匹配（忽略数字）；元素绑定走 bind-engine 的实现
function bigramSet(str) {
  const clean = String(str || '').replace(/[\s*\|`>#_—、，。；：（）()\-\d]/g, '');
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2));
  return set;
}
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  a.forEach((x) => { if (b.has(x)) inter++; });
  return inter / (a.size + b.size - inter);
}

// 给一条批注找最匹配的表格行；返回 {table, rowIndex, score} 或 null
function matchAnnoToTable(anno, tables) {
  const ref = String(anno.prdRef || '').trim();
  let cands = tables.filter((t) => t.no && (ref === t.no || ref.indexOf(t.no) >= 0));
  if (!cands.length) {
    // 出处可能是章节名，退化为全表文本匹配
    cands = tables;
  }
  const target = bigramSet((anno.rule || anno.content || '') + ' ' + (anno.title || ''));
  let best = null;
  cands.forEach((t) => {
    t.rows.forEach((cells, ri) => {
      const sc = jaccard(target, bigramSet(cells.join(' ')));
      if (!best || sc > best.score) best = { table: t, rowIndex: ri, score: sc };
    });
  });
  return best && best.score >= 0.18 ? best : null;
}

// 按 (表格, 落点) 重组批注。返回新数组：原条目保留并标 mergedInto，新增 table 批注。
function regroupTableAnnotations(annos, tables) {
  if (!tables || !tables.length) return annos;
  const groups = new Map();
  annos.forEach((a) => {
    if (a.type === 'table' || a.mergedInto) return;
    const m = matchAnnoToTable(a, tables);
    if (!m) return;
    const landing = a.level === 'element'
      ? 'E|' + (a.page || '') + '|' + (a.selector || '')
      : 'G';
    const key = m.table.id + '||' + landing;
    if (!groups.has(key)) {
      groups.set(key, {
        table: m.table, level: a.level, page: a.page || '',
        selector: a.selector || '', selectors: a.selectors || [], items: []
      });
    }
    groups.get(key).items.push({ anno: a, rowIndex: m.rowIndex });
  });

  const created = [];
  const now = Date.now();
  groups.forEach((g) => {
    if (g.items.length < 2) return;   // 单行不成表，保持原样
    g.items.sort((x, y) => x.rowIndex - y.rowIndex);
    const rows = g.items.map((x) => ({
      cells: (g.table.rows[x.rowIndex] || []).slice(),
      prdRef: x.anno.prdRef || '',
      note: ''
    }));
    const first = g.items[0].rowIndex + 1;
    const last = g.items[g.items.length - 1].rowIndex + 1;
    const rowRange = first === last ? ('第' + first + '行') : ('第' + first + '-' + last + '行');
    const id = 'tb' + crypto.createHash('md5')
      .update(g.table.id + '|' + g.items.map((x) => x.anno.id).join(','))
      .digest('hex').slice(0, 9);
    // 表格直接长成 Markdown 写在规则里：编辑页不再有单独的表格栏，
    // 卡片、详情、导出稿都按同一段文本渲染，改一处即可
    const mdTable = mdRender.fromGrid(g.table.columns || [], rows);
    const tableAnno = {
      id,
      level: g.level,
      page: g.page,
      selector: g.selector,
      selectors: g.selectors,
      type: 'table',
      title: g.table.section + (g.level === 'global' ? '（全局）' : ''),
      rule: g.table.section + '：' + g.items.length + ' 条规则，原表 ' + rowRange + '。\n\n' + mdTable,
      review: '',
      prdRef: g.table.section,
      tableMeta: {
        tableId: g.table.id,
        section: g.table.section,
        rowRange: rowRange,
        rows: g.items.length
      },
      keywords: [],
      reason: '表格合并：' + g.table.id + ' · ' + rowRange + ' · ' + g.items.length + ' 行',
      createdAt: now,
      updatedAt: now,
      mergedCount: g.items.length
    };
    created.push(tableAnno);
    g.items.forEach((x) => { x.anno.mergedInto = id; });
  });

  return annos.concat(created);
}

function buildAnnotatedHtml(id) {
  const dir = projectDir(id);
  const protoPath = path.join(dir, 'prototype.html');
  if (!fs.existsSync(protoPath)) return null;
  const protoHtml = fs.readFileSync(protoPath, 'utf8');
  const meta = projectMeta(id);
  const annotations = loadAnnotations(id);

  // 元素级批注按顺序编号，全局级不占号
  const visibleAnnos = annotations.filter((a) => !a.mergedInto);
  const elemAnnos = visibleAnnos.filter((a) => a.level !== 'global' && a.selector);
  const globalAnnos = visibleAnnos.filter((a) => a.level === 'global');
  const numbered = elemAnnos.map((a, i) => ({ ...a, _no: i + 1 }));
  // 按 page+selector 聚合（与 public/app.js 的 buildGroups 保持一致）
  const groupMap = new Map();
  numbered.forEach((a) => {
    const key = (a.page || '') + '|' + (a.selector || '');
    if (!groupMap.has(key)) {
      groupMap.set(key, { page: a.page || '', selector: a.selector || '', nos: [], title: a.title || '' });
    }
    groupMap.get(key).nos.push(a._no);
  });
  const groups = [...groupMap.values()].map((g, i) => ({
    gno: String(i + 1).padStart(2, '0'),
    count: g.nos.length,
    nos: g.nos,
    page: g.page,
    selector: g.selector,
    title: g.title
  }));
  // 规则里现在是 Markdown（表格很常见）。在服务端渲染成 HTML 一起带进导出稿，
  // 前端就不用再内联一份 md 解析器，导出体积也不涨。
  const withRuleHtml = (a) => Object.assign({}, a, { ruleHtml: mdRender.render(a.rule || a.content || '') });
  const annoData = JSON.stringify({
    numbered: numbered.map(withRuleHtml),
    groups,
    global: globalAnnos.map(withRuleHtml),
    types: ANNO_TYPES,
    pageMap: PAGE_MAP
  });

  // history shim 必须注入到所有原型脚本【之前】：file:// 下 srcdoc iframe origin 为 null，
  // Vue Router 初始化时调 replaceState 会抛 SecurityError 导致整个应用不渲染。
  const historyShim =
    '<script>(function(){' +
    'var rp=history.replaceState,ps=history.pushState;' +
    'history.replaceState=function(){try{return rp.apply(history,arguments)}catch(e){}};' +
    'history.pushState=function(){try{return ps.apply(history,arguments)}catch(e){}};' +
    '})();<\/script>\n';

  // 编号浮标样式+脚本注入到最后一个 </body> 前（避开 JS 字符串里的伪 </body>）
  const protoInject =
    '<style>' + BADGE_CSS + '<\/style>\n' +
    '<script>(function(){\n' +
    'var DATA=' + annoData + ';\n' +
    BADGE_SCRIPT +
    '})();<\/script>\n';

  var protoWithBadges = protoHtml;
  // shim 插到 <head> 之后（原型第一个真实 head 标签）
  var headInject = historyShim + popupShimTag();
  var headPos = protoWithBadges.indexOf('<head>');
  if (headPos !== -1) {
    var afterHead = headPos + '<head>'.length;
    protoWithBadges = protoWithBadges.slice(0, afterHead) + headInject + protoWithBadges.slice(afterHead);
  } else {
    protoWithBadges = headInject + protoWithBadges;
  }
  // 浮标插到最后一个 </body> 前
  var bodyPos = protoWithBadges.lastIndexOf('</body>');
  protoWithBadges = bodyPos !== -1
    ? protoWithBadges.slice(0, bodyPos) + protoInject + protoWithBadges.slice(bodyPos)
    : protoWithBadges + protoInject;

  // srcdoc 属性转义：原型 HTML 里的 & " < > 转成实体，避免破坏外层属性
  const srcdoc = protoWithBadges
    .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const title = (meta && meta.name) || '原型批注稿';
  const total = (numbered.length + globalAnnos.length);
  // 说清楚「条数」和「浮标个数」不是一回事：同一个控件上多条批注共用一枚浮标
  const stat = '共 ' + total + ' 条：' + numbered.length + ' 元素批注（落在 ' + groups.length + ' 个位置）· ' + globalAnnos.length + ' 全局规则';

  // 字体内嵌：单文件导出用 file:// 打开，不能外链，把 woff2 转 base64 内联
  let fontFace = '';
  try {
    const f500 = path.join(PUBLIC_DIR, 'fonts', 'jetbrains-mono-latin-500.woff2');
    const f700 = path.join(PUBLIC_DIR, 'fonts', 'jetbrains-mono-latin-700.woff2');
    if (fs.existsSync(f500) && fs.existsSync(f700)) {
      const b500 = fs.readFileSync(f500).toString('base64');
      const b700 = fs.readFileSync(f700).toString('base64');
      fontFace =
        '@font-face{font-family:"JetBrains Mono Local";src:url(data:font/woff2;base64,' + b500 + ') format("woff2");font-weight:500;font-display:swap}' +
        '@font-face{font-family:"JetBrains Mono Local";src:url(data:font/woff2;base64,' + b700 + ') format("woff2");font-weight:700 800;font-display:swap}';
    }
  } catch (e) { /* 字体文件缺失时退回系统字体栈 */ }

  // logo 同样内嵌为 base64（单文件导出）
  let logoBase64 = '';
  try {
    const logoPath = path.join(PUBLIC_DIR, 'logo.png');
    if (fs.existsSync(logoPath)) logoBase64 = fs.readFileSync(logoPath).toString('base64');
  } catch (e) { /* logo 缺失时留空 */ }

  return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<title>指指点点 · ' + escHtml(title) + ' · 原型批注稿</title>' +
    '<style>' + fontFace + REVIEW_SHELL_CSS + '<\/style></head><body>' +
    '<div id="shell">' +
      '<div id="global-dock"><button id="gd-toggle" type="button">全局批注 <span class="gd-n">' + globalAnnos.length + '</span> 条</button><div id="gd-body"></div></div>' +
      '<div id="left">' +
        '<iframe id="proto" title="原型" srcdoc="' + srcdoc + '"><\/iframe></div>' +
      '<div id="right">' +
        '<div class="rv-head"><img class="rv-logo" src="data:image/png;base64,' + logoBase64 + '" alt="指指点点">' +
        '<h1>' + escHtml(title) + '</h1><div class="rv-stat">' + stat + '</div>' +
        '<div class="rv-page" id="rv-page">当前页面：全部</div></div>' +
        '<div class="rv-tabs"><button class="rv-tab active" data-tab="elem">元素批注 ' + numbered.length + '</button>' +
        '<button class="rv-tab" data-tab="global">全局规则 ' + globalAnnos.length + '</button></div>' +
        '<div id="rv-list"></div>' +
      '</div>' +
    '</div>' +
    '<script>window.__ANNO_DATA__=' + annoData + ';<\/script>' +
    '<script>' + REVIEW_SHELL_SCRIPT + '<\/script>' +
    '<script>' + GLOBAL_DOCK_SCRIPT + '<\/script>' +
    '</body></html>';
}

function escHtml(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// 编号浮标样式（注入原型 iframe）——与管理界面同一套黄色浮标
const BADGE_CSS = `
/* 规则里的 Markdown：导出稿的浮层/抽屉要能直接把表格渲染出来 */
.md-body p{margin:5px 0}
.md-body p:first-child{margin-top:0}
.md-body ul,.md-body ol{margin:5px 0;padding-left:18px}
.md-body code{background:rgba(139,127,212,.14);padding:1px 4px;border-radius:4px;font-size:.92em}
.md-body table.md-table{width:100%;min-width:400px;border-collapse:collapse;margin:6px 0;font-size:11px;line-height:1.45;background:#fff;border:1px solid rgba(139,127,212,.25)}
.md-body table.md-table th{background:#F3E6F7;color:#5C4FA8;text-align:left;padding:5px 7px;font-weight:800;border-right:1px solid rgba(139,127,212,.28);border-bottom:1px solid rgba(139,127,212,.25)}
.md-body table.md-table td{border-right:1px solid rgba(139,127,212,.18);border-bottom:1px solid rgba(139,127,212,.18);padding:5px 7px;vertical-align:top;word-break:break-word}
.md-body table.md-table th:last-child,.md-body table.md-table td:last-child{border-right:0}
.md-body table.md-table tbody tr:nth-child(even) td{background:rgba(139,127,212,.04)}
.md-body table.md-table tbody tr:last-child td{border-bottom:0}
.md-body table.md-table th:first-child,.md-body table.md-table td:first-child{min-width:70px}
.gd-rule{overflow-x:auto}
/* 与管理端 public/annotator.css 逐项一致：定位方式、尺寸、字号任何一项不同，
   浮标的落点就会和管理端编辑时看到的位置错开。改这里必须同步改那边。 */
.annokit-badge{position:fixed;z-index:2147483000;width:auto;min-width:22px;height:22px;padding:0 5px;
border-radius:11px;background:#F8C73F;color:#1A1815;
font:500 11px/22px ui-monospace,"Heiti SC","PingFang SC",-apple-system,sans-serif;
font-variant-numeric:tabular-nums;letter-spacing:0;text-align:center;white-space:nowrap;cursor:pointer;
box-shadow:0 0 0 2px #fff,0 1px 4px rgba(60,35,20,.22);user-select:none;box-sizing:border-box}
.annokit-badge.pill{font-size:10px;letter-spacing:.2px;padding:0 7px}
.annokit-badge:hover{transform:scale(1.22);z-index:2147483001}
.annokit-badge:hover{transform:scale(1.22) translateY(-2px);z-index:2147483001;
  box-shadow:0 0 0 2px #fff,0 6px 18px rgba(60,35,20,.3)}
.annokit-badge.active{background:#8B7FD4;color:#fff;outline:2px solid #fff;outline-offset:2px;
  transform:scale(1.15);box-shadow:0 0 0 4px rgba(139,127,212,.35),0 4px 14px rgba(60,35,20,.25)}
@media (prefers-reduced-motion:reduce){.annokit-badge{transition:none}.annokit-badge:hover,.annokit-badge.active{transform:none}}
`;

// 新窗口拦截脚本：管理端 iframe 与导出稿 srcdoc 共用同一份
function popupShimTag() {
  const p = path.join(PUBLIC_DIR, 'popup-shim.js');
  const code = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  return '<script>' + code + '<\/script>\n';
}

// 页面 hash → 中文名映射（与 annotator.js 的 PAGES 保持一致）
const PAGE_MAP = {
  '#ideas': '创作中心/模版广场', '#ideas/mine': '我的模版', '#ideas/burst': '爆款模版',
  '#create': '新建创作', '#reuse': '新建创作（做同款）', '#hook': '新建创作（只用开场）',
  '#history': '创作记录', '#tools': '工具库', '#effects': '美摄特效配置', '#plaza': '模版广场',
  '#imports': '导入记录', '#result': '成片结果', '#edit': '编辑成片', '#pack': '视频包装', '#busy': '生成中'
};

// 编号浮标脚本（在原型 iframe 内运行）：按当前页面显示对应浮标
const BADGE_SCRIPT = `
var badges=[];
var PAGEMAP=DATA.pageMap||{};
function currentPage(){var h=location.hash||'#ideas';
  if(PAGEMAP[h])return PAGEMAP[h];
  var i=h.indexOf('/');if(i>0&&PAGEMAP[h.slice(0,i)])return PAGEMAP[h.slice(0,i)];
  return '';}
function pageMatch(a){
  var cur=currentPage();
  var ap=a.page||'';
  // 没记页面的批注：按精确选择器在当前页能否唯一定位判断，别无条件放行全部页面
  if(!ap){
    var precise=(a.selectors||[]).filter(function(s){return selScore(s)>=12});
    for(var q=0;q<precise.length;q++){
      try{var f=document.querySelectorAll(precise[q]);
        if(f.length===1)return true;
        if(f.length>1)return false;
      }catch(e){}
    }
    return !cur;
  }
  if(!cur)return true;
  // 当前页名与批注 page 做双向包含匹配；"创作中心/模版广场" 与 "模版广场" 算同页
  if(ap.indexOf(cur)>=0||cur.indexOf(ap)>=0)return true;
  var parts=ap.split(/[\\/·]/).map(function(x){return x.trim()}).filter(Boolean);
  return parts.some(function(p){return p.indexOf(cur)>=0||cur.indexOf(p)>=0});
}
function selScore(x){var q=String(x||''),n=0;
  n+=(q.match(/#[A-Za-z0-9_-]+/g)||[]).length*8;
  n+=(q.match(/\[[^\]]+\]/g)||[]).length*6;
  n+=(q.match(/[.:][A-Za-z0-9_-]+/g)||[]).length*3;
  n+=(q.match(/>/g)||[]).length*2;
  n+=Math.min(6,(q.match(/ /g)||[]).length);
  return n;}
function locate(el){
  var sels=(el.selectors&&el.selectors.length)?el.selectors.slice():[el.selector];
  // 精确路径优先，泛选择器（#main h1）殿后，避免不同页面标题共用同一浮标
  sels.sort(function(a,b){return selScore(b)-selScore(a)});
  for(var i=0;i<sels.length;i++){try{var e=document.querySelector(sels[i]);if(e)return e}catch(err){}}return null;}
function visBox(el){
  var r=el.getBoundingClientRect();
  if(r.width===0&&r.height===0)return null;
  var vw=document.documentElement.clientWidth||window.innerWidth;
  var vh=document.documentElement.clientHeight||window.innerHeight;
  var l=Math.max(0,r.left),t=Math.max(0,r.top),rt=Math.min(vw,r.right),bt=Math.min(vh,r.bottom);
  if(rt-l<4||bt-t<4)return null;
  return {left:l,top:t,right:rt,bottom:bt,w:rt-l,h:bt-t,rect:r};
}
function ownHit(el,hit){if(!hit)return false;if(hit===el||el.contains(hit)||hit.contains(el))return true;
  if(hit.className&&String(hit.className).indexOf('annokit-badge')>=0)return true;return false;}
function occlTop(el,box){
  if(!document.elementFromPoint)return 0;
  var xs=[box.left+2,(box.left+box.right)/2,box.right-2];
  var lim=Math.min(16,Math.max(2,box.h-1));
  for(var d=0;d<=lim;d+=2){var blocked=0;
    for(var i=0;i<xs.length;i++){if(!ownHit(el,document.elementFromPoint(xs[i],box.top+d)))blocked++;}
    if(blocked<xs.length)return d;}
  return lim+2;
}
function covRatio(el,box){
  if(!document.elementFromPoint)return 0;
  var hit=0,total=0;
  for(var gy=0;gy<3;gy++){for(var gx=0;gx<3;gx++){total++;
    if(!ownHit(el,document.elementFromPoint(box.left+box.w*(gx+0.5)/3,box.top+box.h*(gy+0.5)/3)))hit++;}}
  return hit/total;
}
function pointOwned(el,x,y){if(!document.elementFromPoint)return true;return ownHit(el,document.elementFromPoint(x,y));}
function hideB(b){b.dom.style.display='none';}
function place(){
  var placed=[];
  var vw=document.documentElement.clientWidth||window.innerWidth;
  var vh=document.documentElement.clientHeight||window.innerHeight;
  badges.forEach(function(b){b.dom.style.pointerEvents='none';});
  badges.forEach(function(b){
    var el=b.el&&b.el.isConnected?b.el:locate(b.anno);
    if(!el){hideB(b);return;}
    b.el=el;
    if(!pageMatch(b.anno)){hideB(b);return;}
    var cs=getComputedStyle(el);
    if(cs.display==='none'||cs.visibility==='hidden'){hideB(b);return;}
    var r=el.getBoundingClientRect();
    b._r=r;
    if(r.width<1||r.height<1){hideB(b);return;}
    var box=visBox(el);
    if(!box){hideB(b);return;}
    var oc=occlTop(el,box);
    if(oc>8){hideB(b);return;}
    if(covRatio(el,box)>0.6){hideB(b);return;}
    b.dom.style.display='';
    var w=b.dom.offsetWidth||22,h=b.dom.offsetHeight||22;
    var x=Math.min(Math.max(0,box.right-w+2),Math.max(0,vw-w));
    var y=box.top+oc-h+2;
    if(y<0){if(box.rect.top<-6){hideB(b);return;}y=box.top+oc+2;}
    if(y>vh-h){hideB(b);return;}
    if(!pointOwned(el,x+w/2,y+h/2)){
      var yin=box.top+oc+2;
      if(yin+h<=vh&&pointOwned(el,x+w/2,yin+h/2)){y=yin;}else{hideB(b);return;}}
    var tries=0;
    while(tries<3&&placed.some(function(p){return Math.abs(p.x-x)<w*0.7&&Math.abs(p.y-y)<20;})){y+=h+2;tries++;}
    if(y>vh-h){hideB(b);return;}
    placed.push({x:x,y:y});
    b.dom.style.left=x+'px';
    b.dom.style.top=y+'px';});
  badges.forEach(function(b){b.dom.style.pointerEvents='';});
}
var _warmUntil=0,_warmRaf=0;
function _warmLoop(){_warmRaf=0;if(Date.now()>_warmUntil)return;place();_warmRaf=requestAnimationFrame(_warmLoop);}
function warm(ms){_warmUntil=Math.max(_warmUntil,Date.now()+(ms||600));if(!_warmRaf)_warmRaf=requestAnimationFrame(_warmLoop);}
var _lastPage='',_reconN=0,_rebuildAt=0;
// 对账兜底：当前页有落点的批注缺浮标就重建。事件驱动覆盖不了所有切页方式
function reconcile(){
  var cur=currentPage();
  if(cur!==_lastPage){_lastPage=cur;return true;}
  var list=(DATA.numbered||[]).filter(function(a){return a.level!=='global'&&a.selector&&pageMatch(a)});
  for(var i=0;i<list.length;i++){
    var a=list[i],el=locate(a);
    if(!el)continue;
    var r=el.getBoundingClientRect();
    if(r.width<1||r.height<1)continue;
    var covered=false;
    for(var j=0;j<badges.length;j++){
      var nos=badges[j].nos||[];
      if(nos.indexOf(a._no)>=0){covered=true;break;}
    }
    if(!covered)return true;
  }
  return false;
}
function watchTick(){
  if(document.hidden)return;
  // 弹窗内切 tab 会重建 DOM，挂在 dialog 里的浮标被删；浮标掉线就重建
  for(var j=0;j<badges.length;j++){if(!badges[j].dom.isConnected){render();return;}}
  if((++_reconN%3)===0&&reconcile()&&Date.now()-_rebuildAt>800){
    _rebuildAt=Date.now();render();return;
  }
  if(!badges.length)return;
  for(var i=0;i<badges.length;i++){var b=badges[i];
    // 元素可能被原型重渲染换掉，必须重新定位，不能只看缓存的 b.el：
    // 缓存失效时若直接 continue，位移检测就永远不触发，浮标会定在原地
    var el=b.el&&b.el.isConnected?b.el:locate(b.anno);
    if(!el)continue;
    b.el=el;
    var r=el.getBoundingClientRect(),p=b._r;
    if(!p||Math.abs(p.left-r.left)>0.5||Math.abs(p.top-r.top)>0.5||Math.abs(p.width-r.width)>0.5||Math.abs(p.height-r.height)>0.5){place();warm(700);return;}}
}
function startTrack(){
  setInterval(watchTick,150);
  document.addEventListener('scroll',function(){place();warm(300);},{passive:true,capture:true});
  window.addEventListener('resize',function(){place();warm(300);});
  if(window.ResizeObserver){var ro=new ResizeObserver(function(){place();warm(300);});
    try{ro.observe(document.documentElement);if(document.body)ro.observe(document.body);}catch(e){}}
  if(window.MutationObserver&&document.body){var mo=new MutationObserver(function(){place();});
    try{mo.observe(document.body,{childList:true,subtree:true});}catch(e){}}
}
function render(){
  // 切页重渲染前先清掉上一页的浮标，否则只增不减、越切越多
  badges.forEach(function(b){try{b.dom.remove();}catch(e){}});
  badges=[];
  var byNo={};DATA.numbered.forEach(function(a){byNo[a._no]=a;});
  function clusterAnchor(el){
    var cur=el;
    for(var d=0;d<6&&cur&&cur!==document.body;d++){
      var r=cur.getBoundingClientRect();
      var cv=cur.className;
      var cls=String(cv&&cv.baseVal!=null?cv.baseVal:(cv||''));
      var tag=(cur.tagName||'').toLowerCase();
      var cardish=/card|tile|item|box|panel|product|plaza|idea|stat|ad-|list-row/i.test(cls)||tag==='article'||tag==='li';
      if(cardish&&r.width>=80&&r.width<=700&&r.height>=36&&r.height<=420)return cur;
      cur=cur.parentElement;
    }
    return el;
  }
  // 同一张卡片/同一区域只出一个浮标，条数合并
  var merged=[],byEl=[];
  (DATA.groups||[]).forEach(function(g){
    var anchor=null,first=null;
    for(var i=0;i<g.nos.length;i++){
      var a=byNo[g.nos[i]];if(!a)continue;
      var el=locate(a);
      if(el){anchor=clusterAnchor(el);first=a;break;}
    }
    if(!anchor)return;
    var hit=null;
    for(var k=0;k<byEl.length;k++){if(byEl[k].el===anchor){hit=byEl[k];break;}}
    if(hit){hit.count+=g.count;hit.nos=hit.nos.concat(g.nos);hit.gnos.push(g.gno);}
    else{
      var rec={el:anchor,gno:g.gno,gnos:[g.gno],count:g.count,nos:g.nos.slice(),page:g.page,title:g.title,anno:first};
      byEl.push(rec);merged.push(rec);
    }
  });
  merged.forEach(function(g){
    var d=document.createElement('div');
    d.className='annokit-badge'+(g.count>1?' pill':'');
    // 文字必须和管理端一模一样：管理端显示 gno，多条时 gno·count。
    // 用组合号（33-35）会变宽，浮标整体左移，落点就和管理端对不上。
    d.textContent = g.count>1 ? (g.gno+'·'+g.count) : g.gno;
    d.title=(g.page?('['+g.page+'] '):'')+
      (g.gnos&&g.gnos.length>1?('含 '+g.gnos.join('、')+' 组 · '):'')+
      (g.count>1?(g.count+' 条规则 · '+(g.title||'')):(g.title||g.gno));
    d.onclick=function(ev){
      ev.stopPropagation();
      var first=(g.gnos&&g.gnos.length)?g.gnos[0]:g.gno;
      hlGno(first);
      try{parent.postMessage({type:'anno:gselect',gno:first},'*');}catch(e){}
    };
    // 弹窗里的浮标挂进 dialog，跟着它进 top layer；挂 body 会被 dialog 遮罩盖住
    var host=g.el&&g.el.closest?g.el.closest('dialog'):null;
    (host||document.body).appendChild(d);
    badges.push({el:g.el,dom:d,gno:g.gno,gnos:g.gnos,nos:g.nos,anno:g.anno});
  });
  place();
}
// 07,08,09 → 07-09；07,09 → 07、09
function compactGnos(list){
  var arr=(list||[]).filter(Boolean).slice().sort();
  if(arr.length<=1)return arr[0]||'';
  var nums=arr.map(function(x){return parseInt(x,10)});
  var seq=nums.every(function(n,i){return i===0||n===nums[i-1]+1;});
  if(seq&&arr.length<=4)return arr[0]+'-'+arr[arr.length-1];
  return arr.join('、');
}
function hlGno(gno){
  badges.forEach(function(b){
    var on=b.gno===gno||(b.gnos&&b.gnos.indexOf(gno)>=0);
    b.dom.classList.toggle('active',on);
    if(on){try{b.el.scrollIntoView({behavior:'smooth',block:'center'})}catch(e){}}});
}
function hl(no){
  (DATA.groups||[]).forEach(function(g){if(g.nos.indexOf(no)>=0)hlGno(g.gno);});
}
function notifyPage(){parent.postMessage({type:'anno:page',hash:location.hash||'#ideas',page:currentPage()},'*');setTimeout(place,120);}
window.addEventListener('hashchange',function(){notifyPage();render();setTimeout(place,80);});
if(window.MutationObserver){try{var lastOpen=false;var dmo=new MutationObserver(function(){
  var now=!!document.querySelector('dialog[open]');
  if(now!==lastOpen){lastOpen=now;if(now)render();      // 弹窗打开时补建之前定位不到的浮标
  }else{setTimeout(place,60)}
  });
  dmo.observe(document.documentElement,{attributes:true,attributeFilter:['open'],subtree:true});}catch(e){}}
window.addEventListener('message',function(ev){var d=ev.data;if(!d)return;
  if(d.type==='anno:hl'){if(d.gno)hlGno(d.gno);else if(d.no)hl(d.no);}
  if(d.type==='anno:page-init')notifyPage();
});
// 点页面元素也定位批注：评审习惯直接点控件，而不是找那枚小浮标。
// 只发消息不拦截默认行为，原型该开弹窗还开弹窗。
document.addEventListener('click',function(ev){
  var el=ev.target;
  if(!el||el.nodeType!==1)return;
  if(el.closest&&el.closest('.annokit-badge'))return;      // 浮标自己有处理
  // 从点击处往上找：点到的可能是控件里的 span，浮标锚在父节点上
  var node=el,hit=null;
  while(node&&node!==document.body&&!hit){
    for(var i=0;i<badges.length;i++){
      var b=badges[i];
      if(b.el===node){hit=b;break;}
    }
    node=node.parentElement;
  }
  var gno = hit ? hit.gno : null;
  // 兜底：浮标没渲染出来（例如区块级批注当前视图不存在）时，按选择器直接认
  if(!gno && DATA.numbered){
    for(var k=0;k<DATA.numbered.length;k++){
      var a=DATA.numbered[k];
      if(!a.selector)continue;
      try{ if(!el.matches(a.selector)) continue; }catch(e){ continue; }
      var gs=(DATA.groups||[]);
      for(var t=0;t<gs.length;t++){ if(gs[t].nos.indexOf(a._no)>=0){ gno=gs[t].gno; break; } }
      if(gno)break;
    }
  }
  if(!gno)return;
  hlGno(gno);
  try{parent.postMessage({type:'anno:gselect',gno:gno},'*');}catch(e){}
},true);
startTrack();
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',function(){setTimeout(function(){render();notifyPage()},300)});
else setTimeout(function(){render();notifyPage()},300);
setTimeout(place,1500);setTimeout(place,3000);
`;

// 左右分栏外壳样式 —— 与管理界面同一套 Playful 撞色风（单文件零依赖）
const REVIEW_SHELL_CSS = `
*{box-sizing:border-box}
html,body{margin:0;padding:0;height:100%;
  font-family:"JetBrains Mono Local","JetBrains Mono","Heiti SC","PingFang SC","Microsoft YaHei",sans-serif;color:#2B2836;
  -webkit-font-smoothing:antialiased}
#shell{display:flex;height:100vh;overflow:hidden}
#left{flex:1;min-width:0;position:relative;background:#F3E6F7}
#proto{width:100%;height:100%;border:0;background:#fff;margin-top:0}
#right{width:400px;flex-shrink:0;background:#F3E6F7;display:flex;flex-direction:column;overflow:hidden;
  background:linear-gradient(160deg,#F3E6F7 0%,#F3E6F7 74%,#FCE9D6 74%,#FCE9D6 100%)}
.rv-head{padding:20px 20px 16px}
.rv-logo{display:block;width:150px;height:auto;margin-bottom:8px}
.rv-head h1{margin:0 0 4px;font-size:22px;font-weight:800;letter-spacing:-.8px;line-height:1.25}
.rv-stat{font-size:12px;font-weight:700;color:#6B6478}
.rv-page{display:inline-block;margin-top:10px;padding:6px 12px;background:#fff;color:#8B7FD4;
  border-radius:10px;font-size:12px;font-weight:800;box-shadow:0 2px 8px rgba(80,50,90,.08)}
.rv-tabs{display:flex;gap:8px;padding:0 16px 12px}
.rv-tab{background:#fff;border:0;border-radius:12px;padding:9px 14px;font-size:12px;font-weight:800;
  color:#6B6478;cursor:pointer;position:relative;overflow:hidden;
  transition:transform .22s cubic-bezier(.34,1.4,.64,1),background .18s,color .18s,box-shadow .18s}
.rv-tab:hover{transform:translateY(-2px);color:#2B2836;box-shadow:0 4px 12px rgba(80,50,90,.1)}
.rv-tab.active{background:#3E9B88;color:#fff;box-shadow:0 4px 0 rgba(30,110,95,.28)}
.rv-tab .ripple-ink{position:absolute;border-radius:50%;transform:scale(0);opacity:.5;background:currentColor;
  pointer-events:none;animation:rvRipple .55s ease-out forwards}
@keyframes rvRipple{to{transform:scale(1);opacity:0}}
#rv-list{flex:1;overflow-y:auto;padding:4px 16px 28px}
.rv-card{background:#fff;border:0;border-radius:20px;margin-bottom:12px;padding:16px 18px;cursor:pointer;
  box-shadow:0 2px 10px rgba(80,50,90,.06);
  transition:transform .24s cubic-bezier(.34,1.4,.64,1),box-shadow .24s ease,background .18s}
.rv-card:hover{transform:translateY(-3px);box-shadow:0 8px 22px rgba(80,50,90,.14)}
.rv-card.active{background:#FFF4D6;box-shadow:0 6px 18px rgba(200,150,40,.18)}
.rv-card .rv-no{display:inline-flex;align-items:center;justify-content:center;min-width:22px;height:22px;padding:0 6px;
  border-radius:11px;background:#E86A80;color:#fff;font-size:11px;font-weight:800;
  font-variant-numeric:tabular-nums;margin-right:8px;vertical-align:middle}
.rv-card .rv-title{font-size:14px;font-weight:800;display:inline;line-height:1.5}
.rv-card .rv-ref{float:right;font-size:10px;font-weight:700;color:#9A90A6;margin-left:8px}
.rv-table-wrap{margin-top:10px;border:1px solid rgba(139,127,212,.25);border-radius:12px;overflow:hidden}
.rv-table-cap{background:#8B7FD4;color:#fff;padding:6px 10px;font-size:11px;font-weight:800}
.rv-table-scroll{max-height:320px;overflow:auto}
.rv-table{width:100%;border-collapse:collapse;font-size:11px;line-height:1.45}
.rv-table th{position:sticky;top:0;background:#F3E6F7;color:#5C4FA8;text-align:left;padding:6px 7px;font-weight:800;white-space:nowrap}
.rv-table td{border-top:1px solid rgba(139,127,212,.14);padding:6px 7px;vertical-align:top;word-break:break-word}
.rv-table tbody tr:nth-child(even){background:rgba(139,127,212,.05)}
.rv-group{margin-bottom:14px;border-radius:20px;transition:box-shadow .3s}
.rv-group.active{box-shadow:0 0 0 3px rgba(139,127,212,.45)}
.rv-group-head{display:flex;align-items:center;gap:8px;padding:12px 14px;background:#fff;
  border-radius:18px 18px 0 0;cursor:pointer;transition:background .18s}
.rv-group-head:hover{background:#F4EEF7}
.rv-gno{display:inline-flex;align-items:center;height:24px;padding:0 11px;border-radius:10px;
  background:#8B7FD4;color:#fff;font-size:12px;font-weight:800;flex-shrink:0;
  font-variant-numeric:tabular-nums;box-shadow:0 3px 0 rgba(90,75,160,.25)}
.rv-gtitle{flex:1;min-width:0;font-size:13px;font-weight:800;color:#2B2836;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rv-gcount{font-size:11px;font-weight:800;color:#6B6478;flex-shrink:0}
.rv-gtoggle{margin-left:4px;font-size:11px;font-weight:800;color:#9A90A6;flex-shrink:0}
.rv-group-head:hover .rv-gtoggle{color:#E86A80}
.rv-group-body{padding:8px 0 0}
.rv-group-body .rv-card{margin:0 8px 8px;background:#fff}
.rv-sec{margin-top:12px}
.rv-sec .lb{font-size:10px;font-weight:800;color:#9A90A6;margin-bottom:4px;letter-spacing:.8px}
.rv-sec .tx{font-size:12px;line-height:1.7;color:#4A4553;white-space:pre-wrap;font-weight:600}
.rv-sec .tx.md-body{white-space:normal;overflow-x:auto}
.md-body p{margin:6px 0}
.md-body p:first-child{margin-top:0}
.md-body ul,.md-body ol{margin:6px 0;padding-left:20px}
.md-body code{background:#F3E6F7;padding:1px 5px;border-radius:5px;font-size:.92em}
.md-body table.md-table{width:100%;min-width:440px;border-collapse:collapse;font-size:11.5px;line-height:1.5;margin:8px 0;background:#fff;border:1px solid rgba(139,127,212,.25)}
.md-body table.md-table th{background:#F3E6F7;color:#5C4FA8;text-align:left;padding:6px 8px;font-weight:800;border-right:1px solid rgba(139,127,212,.28);border-bottom:1px solid rgba(139,127,212,.25)}
.md-body table.md-table td{border-right:1px solid rgba(139,127,212,.18);border-bottom:1px solid rgba(139,127,212,.18);padding:6px 8px;vertical-align:top;word-break:break-word}
.md-body table.md-table th:last-child,.md-body table.md-table td:last-child{border-right:0}
.md-body table.md-table tbody tr:nth-child(even) td{background:rgba(139,127,212,.04)}
.md-body table.md-table tbody tr:last-child td{border-bottom:0}
.md-body table.md-table th:first-child,.md-body table.md-table td:first-child{min-width:80px}
.rv-sec.rule .lb{color:#E86A80}.rv-sec.exc .lb{color:#F2A65A}.rv-sec.acc .lb{color:#3E9B88}
.rv-empty{color:#9A90A6;font-size:13px;font-weight:700;padding:40px 12px;text-align:center}
.rv-pop{animation:rvPop .38s cubic-bezier(.34,1.4,.64,1)}
@keyframes rvPop{0%{transform:scale(1)}45%{transform:scale(1.1)}100%{transform:scale(1)}}
.rv-spark{position:fixed;pointer-events:none;z-index:3000;color:#F8C73F;font-size:16px;font-weight:800;
  animation:rvSpark .7s cubic-bezier(.34,1.4,.64,1) forwards}
@keyframes rvSpark{from{opacity:1;transform:translate(0,0) scale(.6) rotate(0)}
  to{opacity:0;transform:translate(var(--sx,12px),var(--sy,-42px)) scale(1.2) rotate(90deg)}}
@media print{#left{display:none}#right{width:100%}#shell{display:block}}
@media (prefers-reduced-motion:reduce){
  *,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}
  .rv-card:hover,.rv-tab:hover{transform:none}
}

/* 全局批注常驻抽屉：在 iframe 之外，不随页面/元素 tab 切换消失 */
#global-dock{position:fixed;left:18px;bottom:18px;z-index:60;width:340px;max-width:calc(100vw - 440px);
  background:#fff;border:2px solid #8B7FD4;border-radius:16px;box-shadow:0 8px 28px rgba(60,40,80,.18);
  display:flex;flex-direction:column;overflow:hidden}
#gd-toggle{appearance:none;border:0;background:#8B7FD4;color:#fff;font-family:inherit;font-size:13px;font-weight:800;
  padding:11px 16px;text-align:left;cursor:pointer;display:flex;justify-content:space-between;align-items:center;width:100%}
#gd-toggle:after{content:'展开';font-size:11px;opacity:.85}
#global-dock.open #gd-toggle:after{content:'收起'}
.gd-n{display:inline-block;min-width:22px;padding:1px 6px;border-radius:8px;background:#F8C73F;color:#2B2836;
  text-align:center;margin:0 3px;font-weight:800}
#gd-body{display:none;max-height:52vh;overflow:auto;padding:8px 12px 12px}
#global-dock.open #gd-body{display:block}
.gd-item{padding:9px 10px;margin-bottom:6px;background:#F7F4FB;border-radius:10px;font-size:12px;line-height:1.55}
.gd-item b{display:block;color:#5C4FA8;font-weight:800;margin-bottom:2px}
.gd-item .gd-k{color:#8B7FD4;font-size:11px;margin-top:3px;word-break:break-all}

`;

// 左右分栏交互脚本：右侧批注跟随左侧当前页面
const GLOBAL_DOCK_SCRIPT = `
// 全局批注抽屉：首次展开时才渲染，避免 300+ 条拖慢首屏
(function(){
  var dock=document.getElementById('global-dock');
  if(!dock)return;
  var btn=document.getElementById('gd-toggle');
  var body=document.getElementById('gd-body');
  var gs=(window.__ANNO_DATA__&&window.__ANNO_DATA__.global)||[];
  var rendered=false;
  function render(){
    gs.forEach(function(a,i){
      var d=document.createElement('div');d.className='gd-item';
      var t=document.createElement('b');t.textContent=(i+1)+'. '+(a.title||a.type||'全局规则');d.appendChild(t);
      var r=document.createElement('div');r.className='gd-rule md-body';
      if(a.ruleHtml){r.innerHTML=a.ruleHtml;}else{r.textContent=a.rule||a.content||'';}
      d.appendChild(r);
      if(a.reason){var k=document.createElement('div');k.className='gd-k';k.textContent=a.reason;d.appendChild(k);}
      body.appendChild(d);
    });
  }
  btn.addEventListener('click',function(){
    dock.classList.toggle('open');
    if(dock.classList.contains('open')&&!rendered){rendered=true;render();}
  });
})();
`;

const REVIEW_SHELL_SCRIPT = `
(function(){
  var D=window.__ANNO_DATA__;
  var PAGEMAP=D.pageMap||{};
  var list=document.getElementById('rv-list');
  var frame=document.getElementById('proto');
  var pageLabel=document.getElementById('rv-page');
  var curTab='elem';
  var curPage='';
  function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
  var reduce=window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  function sparkle(el,n){
    if(reduce||!el)return;
    var r=el.getBoundingClientRect();
    for(var i=0;i<(n||3);i++){
      var s=document.createElement('span');s.className='rv-spark';s.textContent=i%2?'✦':'✧';
      s.style.left=(r.left+r.width*(0.3+i*0.2))+'px';s.style.top=(r.top+r.height*0.4)+'px';
      s.style.setProperty('--sx',((i-1)*18)+'px');s.style.setProperty('--sy',(-38-i*8)+'px');
      s.style.animationDelay=(i*45)+'ms';document.body.appendChild(s);
      (function(node){setTimeout(function(){if(node.parentNode)node.parentNode.removeChild(node)},900)})(s);
    }
  }
  function popOnce(el){if(reduce||!el)return;el.classList.remove('rv-pop');void el.offsetWidth;el.classList.add('rv-pop');
    setTimeout(function(){el.classList.remove('rv-pop')},420)}
  document.addEventListener('pointerdown',function(e){
    if(reduce)return;
    var el=e.target.closest&&e.target.closest('.rv-tab,.rv-group-head');
    if(!el)return;
    var r=el.getBoundingClientRect(),size=Math.max(r.width,r.height)*2.2;
    var ink=document.createElement('span');ink.className='ripple-ink';
    ink.style.cssText='width:'+size+'px;height:'+size+'px;left:'+(e.clientX-r.left-size/2)+'px;top:'+(e.clientY-r.top-size/2)+'px';
    el.appendChild(ink);setTimeout(function(){if(ink.parentNode)ink.parentNode.removeChild(ink)},580);
  },{passive:true});
  function sec(label,text,cls,html){
    if(!text)return '';
    var body = (cls==='rule') ? (html || esc(text)) : esc(text);
    return '<div class="rv-sec '+cls+'"><div class="lb">'+label+'</div><div class="tx'+(cls==='rule'?' md-body':'')+'">'+body+'</div></div>';
  }
  function pageMatch(a){
    if(!curPage||!a.page)return true;
    if(a.page.indexOf(curPage)>=0||curPage.indexOf(a.page)>=0)return true;
    var parts=a.page.split(/[\\/·]/).map(function(x){return x.trim()}).filter(Boolean);
    return parts.some(function(p){return p.indexOf(curPage)>=0||curPage.indexOf(p)>=0});
  }
  function tableHtml(t){
    if(!t)return '';
    var cols=(t.columns||[]).map(function(c){return '<th>'+esc(c)+'</th>'}).join('');
    var body=(t.rows||[]).map(function(r){
      var cells=(r.cells||[]).map(function(c){return '<td>'+esc(c)+'</td>'}).join('');
      return '<tr>'+cells+'</tr>';
    }).join('');
    return '<div class="rv-table-wrap"><div class="rv-table-cap">表格 '+esc(t.tableId||'')+' · '+((t.rows||[]).length)+' 行 · '+esc(t.rowRange||'')+'</div>'+
      '<div class="rv-table-scroll"><table class="rv-table"><thead><tr>'+cols+'</tr></thead><tbody>'+body+'</tbody></table></div></div>';
  }
  function cardHtml(a,withNo){
    var no=withNo?'<span class="rv-no">'+a._no+'</span>':'';
    return '<div class="rv-card'+(a.table?' rv-table-card':'')+'" data-no="'+(a._no||'')+'" data-id="'+esc(a.id)+'">'+
      '<div><span class="rv-ref">'+(a.prdRef?'PRD '+esc(a.prdRef):'')+'</span>'+no+'<span class="rv-title">'+esc(a.title||'（无标题）')+'</span></div>'+
      sec('规则',a.rule,'rule',a.ruleHtml)+sec('评审意见',a.review,'rev')+
      tableHtml(a.table)+
      (a.reason?'<div class="rv-sec"><div class="lb">归位依据</div><div class="tx">'+esc(a.reason)+'</div></div>':'')+
      '</div>';
  }
  function cardEl(a,withNo){
    var d=document.createElement('div');d.innerHTML=cardHtml(a,withNo);
    var card=d.firstChild;
    card.onclick=function(){
      document.querySelectorAll('.rv-card').forEach(function(c){c.classList.remove('active')});
      card.classList.add('active');
      if(curTab==='elem'&&frame.contentWindow){
        var g=(D.groups||[]).filter(function(x){return x.nos.indexOf(a._no)>=0})[0];
        frame.contentWindow.postMessage({type:'anno:hl',no:a._no,gno:g?g.gno:''},'*');
      }
    };
    return card;
  }
  function groupItems(){
    var arr=D.numbered.filter(pageMatch),map={},order=[];
    arr.forEach(function(a){
      var k=(a.page||'')+'|'+(a.selector||'');
      if(!map[k]){map[k]={key:k,page:a.page||'',items:[]};order.push(map[k]);}
      map[k].items.push(a);
    });
    var byKey={};(D.groups||[]).forEach(function(g){byKey[(g.page||'')+'|'+(g.selector||'')]=g.gno});
    order.forEach(function(g){g.gno=byKey[g.key]||'';});
    return order;
  }
  function render(){
    try{ renderInner(); }catch(e){
      list.innerHTML='<div class="rv-empty">批注渲染出错：'+(e&&e.message?e.message:e)+'</div>';
    }
  }
  function renderInner(){
    pageLabel.textContent=curPage?('当前页面：'+curPage):'当前页面：全部';
    list.innerHTML='';
    var scope=curPage?('「'+curPage+'」'):'';
    if(curTab==='global'){
      if(!D.global.length){list.innerHTML='<div class="rv-empty">全局暂无规则</div>';return;}
      D.global.forEach(function(a){list.appendChild(cardEl(a,false))});
      return;
    }
    var gs=groupItems();
    if(!gs.length&&curPage){
      // 页面名对不上时（下钻页、弹窗、阶段页），本页过滤会把所有批注都排掉，
      // 表现为「右边什么都没有」。这条路走不通就退回全部，并说清楚原因。
      var onlyPage=curPage;
      curPage='';
      gs=groupItems();
      if(gs.length){
        pageLabel.textContent='当前页面：全部（「'+onlyPage+'」没有对应批注）';
      }else{
        curPage=onlyPage;
        list.innerHTML='<div class="rv-empty">'+scope+'暂无批注</div>';
        return;
      }
    }
    if(!gs.length){list.innerHTML='<div class="rv-empty">'+scope+'暂无批注</div>';return;}
    gs.forEach(function(g){
      if(g.items.length===1){list.appendChild(cardEl(g.items[0],true));return;}
      var block=document.createElement('div');block.className='rv-group';
      var head=document.createElement('div');head.className='rv-group-head';head.dataset.gno=g.gno;
      head.innerHTML='<span class="rv-gno">'+g.gno+'</span>'+
        '<span class="rv-gtitle">'+esc(g.items[0].title||'（无标题）')+'</span>'+
        '<span class="rv-gcount">'+g.items.length+' 条</span>'+
        '<span class="rv-gtoggle"></span>';
      var body=document.createElement('div');body.className='rv-group-body';
      g.items.forEach(function(a){body.appendChild(cardEl(a,true))});
      var open=g.items.length<=3;
      if(!open)body.style.display='none';
      head.querySelector('.rv-gtoggle').textContent=open?'收起':'展开';
      head.onclick=function(){
        var on=body.style.display!=='none';
        body.style.display=on?'none':'';
        head.querySelector('.rv-gtoggle').textContent=on?'展开':'收起';
        if(!on)sparkle(head.querySelector('.rv-gno'),2);
      };
      block.appendChild(head);block.appendChild(body);list.appendChild(block);
    });
  }
  // 定位并高亮某个编号分组；返回是否找到
  function pulseGno(gno){
    var head=document.querySelector('.rv-group-head[data-gno="'+gno+'"]');
    if(head){
      var block=head.parentNode;
      var body=block.querySelector('.rv-group-body');
      if(body&&body.style.display==='none'){body.style.display='';head.querySelector('.rv-gtoggle').textContent='收起';}
      block.scrollIntoView({behavior:'smooth',block:'start'});
      block.classList.add('active');
      sparkle(head.querySelector('.rv-gno'),3);
      popOnce(head.querySelector('.rv-gno'));
      setTimeout(function(){block.classList.remove('active')},1500);
      return true;
    }
    var g=(D.groups||[]).filter(function(x){return x.gno===gno})[0];
    if(g&&g.nos&&g.nos.length){
      var card=list.querySelector('.rv-card[data-no="'+g.nos[0]+'"]');
      if(card){
        card.scrollIntoView({behavior:'smooth',block:'center'});
        card.classList.add('active');
        sparkle(card.querySelector('.rv-no'),3);
        return true;
      }
    }
    return false;
  }
  document.querySelectorAll('.rv-tab').forEach(function(t){t.onclick=function(){
    document.querySelectorAll('.rv-tab').forEach(function(x){x.classList.remove('active')});
    t.classList.add('active');curTab=t.dataset.tab;render();
  };});
  window.addEventListener('message',function(ev){var d=ev.data;if(!d)return;
    if(d.type==='anno:page'){curPage=d.page||'';render();}
    if(d.type==='anno:gselect'){
      if(curTab!=='elem'){var tb=document.querySelector('.rv-tab[data-tab="elem"]');if(tb)tb.click();}
      // 先在当前页范围内找；找不到（页面名对不上、或这条批注属于别的页）就把页面过滤放开重试。
      // 不放开的话，左边浮标能点、右边一片「暂无批注」，等于没法评审。
      if(!pulseGno(d.gno)){
        var keep=curPage;
        curPage='';
        render();
        if(!pulseGno(d.gno)){
          curPage=keep; render();
          var g=(D.groups||[]).filter(function(x){return x.gno===d.gno})[0];
          var t=g&&g.nos&&g.nos.length?g.nos[0]:'';
          pageLabel.textContent='这条批注不属于当前页'+(t?('（编号 '+t+'）'):'')+'，切换页面后可见';
        }
      }
    }
    if(d.type==='anno:select'){
      curTab='elem';
      document.querySelector('.rv-tab[data-tab="elem"]').click();
      var card=document.querySelector('.rv-card[data-no="'+d.no+'"]');
      if(card){card.scrollIntoView({behavior:'smooth',block:'center'});card.classList.add('active');
        document.querySelectorAll('.rv-card').forEach(function(c){if(c!==card)c.classList.remove('active')});}
    }
  });
  render();
  // iframe 加载后主动问一次当前页
  frame.addEventListener('load',function(){setTimeout(function(){frame.contentWindow&&frame.contentWindow.postMessage({type:'anno:page-init'},'*')},600)});
})();
`;

const ANNO_TYPES = {
  field: { label: '字段规则', color: '#E86A80' },
  interaction: { label: '交互行为', color: '#8B7FD4' },
  state: { label: '异常态/状态', color: '#3E9B88' },
  metric: { label: '数据口径', color: '#F2A65A' },
  permission: { label: '权限可见', color: '#D4526A' },
  version: { label: '版本关联', color: '#9A90A6' }
};

function buildListMarkdown(id, meta) {
  const annotations = loadAnnotations(id);
  const lines = [];
  lines.push('# 批注清单 — ' + (meta.name || id));
  lines.push('');
  lines.push('> 原型批注稿，共 ' + annotations.length + ' 条批注。编号对应原型上的气泡数字。');
  lines.push('');
  lines.push('| 编号 | 类型 | 标题 | 内容 | PRD 出处 |');
  lines.push('|---|---|---|---|---|');
  annotations.forEach((a, i) => {
    const t = ANNO_TYPES[a.type] || { label: a.type || '未分类' };
    const esc = (s) => String(s || '').replace(/\|/g, '\\|').replace(/\n/g, '<br>');
    lines.push('| B-' + String(i + 1).padStart(3, '0') + ' | ' + t.label + ' | ' + esc(a.title) + ' | ' + esc(a.rule || a.content) + ' | ' + esc(a.prdRef) + ' |');
  });
  lines.push('');
  return lines.join('\n');
}

function buildListCsv(id, meta) {
  const annotations = loadAnnotations(id);
  const esc = (s) => '"' + String(s || '').replace(/"/g, '""').replace(/\n/g, ' ') + '"';
  const rows = [['编号', '类型', '标题', '内容', 'PRD出处'].map(esc).join(',')];
  annotations.forEach((a, i) => {
    const t = ANNO_TYPES[a.type] || { label: a.type || '未分类' };
    rows.push(['B-' + String(i + 1).padStart(3, '0'), t.label, a.title, a.content, a.prdRef].map(esc).join(','));
  });
  return '\uFEFF' + rows.join('\n');
}

// ---- 打印友好评审稿 ----
function buildPrintHtml(id, meta) {
  const annotations = loadAnnotations(id);
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const items = annotations.map((a, i) => {
    const t = ANNO_TYPES[a.type] || { label: a.type || '未分类', color: '#888780' };
    const no = 'B-' + String(i + 1).padStart(3, '0');
    return (
      '<div class="anno">' +
      '<div class="anno-head"><span class="no">' + no + '</span>' +
      '<span class="tag" style="border-color:' + t.color + ';color:' + t.color + '">' + t.label + '</span>' +
      '<span class="title">' + esc(a.title || '（无标题）') + '</span></div>' +
      '<div class="body md-body">' + mdRender.render(a.rule || a.content || '') + '</div>' +
      (a.prdRef ? '<div class="ref">来源：' + esc(a.prdRef) + '</div>' : '') +
      '</div>'
    );
  }).join('\n');
  const byType = {};
  annotations.forEach((a) => {
    const t = ANNO_TYPES[a.type] || { label: a.type || '未分类' };
    byType[t.label] = (byType[t.label] || 0) + 1;
  });
  const typeSummary = Object.keys(byType).map((k) => k + ' ' + byType[k] + ' 条').join('　');
  const now = new Date().toLocaleString('zh-CN', { hour12: false });
  const css = `
    * { box-sizing: border-box; }
    body { font: 13px/1.7 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; color: #1f2329; margin: 0; }
    .page { max-width: 820px; margin: 0 auto; padding: 32px 40px; }
    h1 { font-size: 20px; margin: 0 0 4px; }
    .meta { color: #8a919c; font-size: 12px; margin-bottom: 20px; }
    .meta b { color: #555; }
    .anno { border: 1px solid #e3e5e9; border-radius: 8px; padding: 12px 14px; margin-bottom: 10px; page-break-inside: avoid; }
    .anno-head { display: flex; align-items: center; gap: 8px; }
    .no { font-weight: 600; color: #8a919c; font-size: 12px; }
    .tag { font-size: 11px; border: 1px solid; border-radius: 10px; padding: 1px 8px; }
    .title { font-weight: 600; }
    .body { color: #333; margin: 6px 0; }
    .ref { font-size: 12px; color: #8a919c; }
    @media print {
      body { color: #000; }
      .anno { border-color: #bbb; page-break-inside: avoid; }
      .tag { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      @page { margin: 18mm 16mm; }
    }
  `;
  return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">' +
    '<title>指指点点 · 批注评审稿 — ' + esc(meta.name || id) + '</title><style>' + css + '</style></head><body>' +
    '<div class="page"><h1>' + esc(meta.name || id) + ' · 批注评审稿</h1>' +
    '<div class="meta">共 <b>' + annotations.length + '</b> 条批注　·　' + typeSummary +
    '　·　生成于 ' + now + '</div>' +
    (items || '<div class="meta">暂无批注</div>') +
    '</div></body></html>';
}

// ---- 飞书单元格取值 ----
function cellText(cell) {
  if (!cell) return '';
  const v = cell.value;
  if (v == null) return '';
  if (typeof v === 'string' || typeof v === 'number') return String(v);
  if (Array.isArray(v)) {
    return v.map((x) => (typeof x === 'string' ? x : (x && x.text != null ? String(x.text) : ''))).join('');
  }
  return String(v);
}
function cellsToMarkdown(cells) {
  if (!cells || !cells.length) return '';
  const rows = cells.map((row) => row.map((c) => cellText(c).replace(/\|/g, '\\|').replace(/\n/g, '<br>')));
  if (!rows.length || !rows[0].length) return '';
  const header = rows[0];
  const lines = [];
  lines.push('| ' + header.join(' | ') + ' |');
  lines.push('| ' + header.map(() => '---').join(' | ') + ' |');
  rows.slice(1).forEach((r) => lines.push('| ' + r.join(' | ') + ' |'));
  return '\n' + lines.join('\n') + '\n';
}

// ---- 从飞书链接拉取 PRD（正文 + 嵌入表格合并） ----
async function fetchFeishuPrd(url) {
  const out = await runLark(['docs', '+fetch', '--doc', url, '--doc-format', 'markdown']);
  let content = '';
  try {
    const j = JSON.parse(out);
    content = (j && j.data && j.data.document && j.data.document.content) || '';
  } catch (e) { content = out; }
  if (!content) throw new Error('未从飞书文档读取到内容');

  // 解析嵌入的电子表格 <sheet sheet-id=".." token="..">
  const sheetRe = /<sheet\s+sheet-id="([^"]+)"\s+token="([^"]+)"\s*\/?>/g;
  const sheets = [];
  let m;
  while ((m = sheetRe.exec(content)) !== null) {
    sheets.push({ sheetId: m[1], token: m[2] });
  }
  for (const s of sheets) {
    const placeholder = /<sheet\s+sheet-id="[^"]+"\s+token="[^"]+"\s*\/?>/;
    try {
      const cellsOut = await runLark([
        'sheets', '+cells-get', '--spreadsheet-token', s.token,
        '--sheet-id', s.sheetId, '--range', 'A1:Z300', '--format', 'json'
      ]);
      const cj = JSON.parse(cellsOut);
      const ranges = (cj && cj.data && cj.data.ranges) || [];
      const cells = ranges.length ? ranges[0].cells : null;
      const mdTable = cellsToMarkdown(cells) || '> （嵌入表格为空）';
      content = content.replace(placeholder, mdTable);
    } catch (e) {
      content = content.replace(placeholder, '> （嵌入表格读取失败：' + (e.message || '') + '）');
    }
  }
  // 清理残留的 </sheet> 闭标签
  content = content.replace(/<\/sheet>/g, '');
  // 把 <cite> 引用转成可读文本
  content = content.replace(/<cite\s+doc-id="[^"]*"[^>]*title="([^"]*)"[^>]*\/?>/g, '> 📎 引用文档：$1');
  content = content.replace(/<cite\s+[^>]*\/?>/g, '> 📎 引用文档');
  return content;
}

// ---- 提示词：外部规则文件（prompts/*.md，支持项目级覆盖 + mtime 热更新） ----
const PROMPTS_DIR = path.join(ROOT, 'prompts');
const promptCache = {};   // file -> { mtime, text }

// 读取顺序：prompts/projects/<id>/<name>.md  →  prompts/<name>.md
function loadPrompt(name, projectId, vars) {
  const candidates = [];
  if (projectId) candidates.push(path.join(PROMPTS_DIR, 'projects', projectId, name + '.md'));
  candidates.push(path.join(PROMPTS_DIR, name + '.md'));
  for (let i = 0; i < candidates.length; i++) {
    const file = candidates[i];
    if (!fs.existsSync(file)) continue;
    const mtime = fs.statSync(file).mtimeMs;
    if (!promptCache[file] || promptCache[file].mtime !== mtime) {
      promptCache[file] = { mtime, text: fs.readFileSync(file, 'utf8') };
    }
    let text = promptCache[file].text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
    const v = vars || {};
    Object.keys(v).forEach(function (k) {
      text = text.split('{{' + k + '}}').join(String(v[k] == null ? '' : v[k]));
    });
    return text.trim();
  }
  throw new Error('提示词文件缺失：prompts/' + name + '.md');
}

// 提示词指纹：改规则即让拆条缓存失效，避免用旧结果
function promptHash(name, projectId) {
  return crypto.createHash('md5').update(loadPrompt(name, projectId)).digest('hex').slice(0, 10);
}

// 把实际扫到的页面名注入归位提示词，避免写死某个项目的页面清单
function pagesFromElements(elements) {
  const seen = {};
  const out = [];
  (elements || []).forEach(function (el) {
    const p = (el && el.page) || '';
    if (!p || seen[p]) return;
    seen[p] = true; out.push(p);
  });
  return out.length ? out.join(' / ') : '（扫描结果未标注页面，请只依据 section 判断）';
}

async function handleApi(req, res, pathname, query) {
  const seg = pathname.split('/').filter(Boolean); // ['api', ...]

  // 模型配置
  if (pathname === '/api/config' && req.method === 'GET') {
    return sendJson(res, 200, {
      hasKey: !!DEEPSEEK_API_KEY,
      defaultModel: DEFAULT_MODEL_KEY,
      pageMap: PAGE_MAP,
      models: Object.keys(MODEL_OPTIONS).map((k) => ({ key: k, label: MODEL_OPTIONS[k].label, model: MODEL_OPTIONS[k].model }))
    });
  }

  // 项目列表 / 创建
  if (pathname === '/api/projects' && req.method === 'GET') {
    return sendJson(res, 200, listProjects());
  }
  if (pathname === '/api/projects' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const id = uid();
    const now = Date.now();
    const meta = {
      id,
      name: body.name || ('未命名项目 ' + new Date(now).toLocaleString('zh-CN')),
      createdAt: now,
      updatedAt: now,
      hasPrototype: false,
      hasPrd: false
    };
    ensureDir(projectDir(id));
    saveMeta(id, meta);
    writeJson(path.join(projectDir(id), 'annotations.json'), []);
    return sendJson(res, 200, meta);
  }

  const id = seg[2];
  if (!id || !projectMeta(id)) {
    return sendJson(res, 404, { error: '项目不存在' });
  }

  // 项目详情
  if (pathname === '/api/projects/' + id && req.method === 'GET') {
    const meta = projectMeta(id);
    const annotations = loadAnnotations(id);
    const prd = readJson(path.join(projectDir(id), 'prd.meta.json'), null);
    return sendJson(res, 200, { meta, annotations, prd });
  }
  if (pathname === '/api/projects/' + id && req.method === 'DELETE') {
    fs.rmSync(projectDir(id), { recursive: true, force: true });
    return sendJson(res, 200, { ok: true });
  }
  // 重命名（只改 meta.name，不动 updatedAt，避免列表顺序跳动）
  if (pathname === '/api/projects/' + id && (req.method === 'PATCH' || req.method === 'PUT')) {
    const body = await readJsonBody(req);
    const name = String(body.name == null ? '' : body.name).replace(/\s+/g, ' ').trim();
    if (!name) return sendJson(res, 400, { error: '项目名称不能为空' });
    if (name.length > 80) return sendJson(res, 400, { error: '项目名称最多 80 个字符' });
    const meta = projectMeta(id);
    meta.name = name;
    saveMeta(id, meta);
    return sendJson(res, 200, meta);
  }

  // 上传原型 HTML（JSON 文本传输）
  if (pathname === '/api/projects/' + id + '/prototype' && req.method === 'POST') {
    const body = await readJsonBody(req);
    if (!body.content) return sendJson(res, 400, { error: '缺少原型内容' });
    fs.writeFileSync(path.join(projectDir(id), 'prototype.html'), body.content, 'utf8');
    const meta = projectMeta(id);
    meta.hasPrototype = true;
    meta.prototypeName = body.filename || 'prototype.html';
    meta.updatedAt = Date.now();
    saveMeta(id, meta);
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/projects/' + id + '/prototype' && req.method === 'GET') {
    const p = path.join(projectDir(id), 'prototype.html');
    if (!fs.existsSync(p)) return sendJson(res, 404, { error: '尚未上传原型' });
    return sendText(res, 200, fs.readFileSync(p, 'utf8'), 'text/html; charset=utf-8');
  }
  // iframe 专用：注入 edit 模式批注引擎，通过 http URL 加载（不能用 srcdoc——
  // srcdoc 文档 origin 是 about:srcdoc，Vue Router 的 history.replaceState 会
  // 抛 SecurityError 导致应用路由渲染失败，元素扫描只能扫到骨架）。
  if (pathname === '/api/projects/' + id + '/prototype/frame' && req.method === 'GET') {
    const p = path.join(projectDir(id), 'prototype.html');
    if (!fs.existsSync(p)) return sendJson(res, 404, { error: '尚未上传原型' });
    const protoHtml = fs.readFileSync(p, 'utf8');
    // 带 mtime 做版本号：改了批注脚本/样式，浏览器不会拿旧缓存
    let assetV = '';
    try {
      assetV = '?v=' + fs.statSync(path.join(__dirname, 'public/annotator.js')).mtimeMs;
    } catch (e) {}
    const inject =
      '<link rel="stylesheet" href="/annotator.css' + assetV + '">' +
      '<script src="/annotator.js' + assetV + '"><' + '/script>';
    let out = protoHtml;
    // 新窗口拦截脚本必须在原型自己的 click 监听之前注册
    const hPos = out.indexOf('<head>');
    out = hPos !== -1
      ? out.slice(0, hPos + 6) + popupShimTag() + out.slice(hPos + 6)
      : popupShimTag() + out;
    const bodyPos = out.lastIndexOf('</body>');
    out = bodyPos !== -1
      ? out.slice(0, bodyPos) + inject + out.slice(bodyPos)
      : out + inject;
    return sendText(res, 200, out, 'text/html; charset=utf-8');
  }

  // 保存 / 读取 PRD
  if (pathname === '/api/projects/' + id + '/prd' && req.method === 'POST') {
    const body = await readJsonBody(req);
    fs.writeFileSync(path.join(projectDir(id), 'prd.md'), body.content || '', 'utf8');
    writeJson(path.join(projectDir(id), 'prd.meta.json'), {
      sourceType: body.sourceType || 'text',
      feishuUrl: body.feishuUrl || '',
      updatedAt: Date.now()
    });
    const meta = projectMeta(id);
    meta.hasPrd = !!body.content;
    meta.updatedAt = Date.now();
    saveMeta(id, meta);
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/projects/' + id + '/prd' && req.method === 'GET') {
    const p = path.join(projectDir(id), 'prd.md');
    const meta = readJson(path.join(projectDir(id), 'prd.meta.json'), null);
    return sendJson(res, 200, { content: fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '', meta: meta || null });
  }

  // 从飞书链接拉取 PRD（正文 + 嵌入表格）
  if (pathname === '/api/projects/' + id + '/prd/fetch' && req.method === 'POST') {
    const body = await readJsonBody(req);
    if (!body.url) return sendJson(res, 400, { error: '缺少飞书链接' });
    try {
      const content = await fetchFeishuPrd(body.url);
      fs.writeFileSync(path.join(projectDir(id), 'prd.md'), content, 'utf8');
      writeJson(path.join(projectDir(id), 'prd.meta.json'), {
        sourceType: 'feishu', feishuUrl: body.url, updatedAt: Date.now()
      });
      const meta = projectMeta(id);
      meta.hasPrd = !!content;
      meta.updatedAt = Date.now();
      saveMeta(id, meta);
      return sendJson(res, 200, { ok: true, length: content.length });
    } catch (e) {
      return sendJson(res, 500, { error: e.message });
    }
  }

  // 读取已落盘的拆条结果（页面刷新后恢复用）
  if (pathname === '/api/projects/' + id + '/ai/items' && req.method === 'GET') {
    const p = path.join(projectDir(id), 'prd.items.json');
    if (!fs.existsSync(p)) return sendJson(res, 200, { items: [] });
    return sendJson(res, 200, { items: readJson(p, []) });
  }

  // AI 拆条：PRD → 条目
  if (pathname === '/api/projects/' + id + '/ai/split' && req.method === 'POST') {
    if (!DEEPSEEK_API_KEY) return sendJson(res, 400, { error: '未配置 DeepSeek API key（.env）' });
    const prdPath = path.join(projectDir(id), 'prd.md');
    if (!fs.existsSync(prdPath)) return sendJson(res, 400, { error: '尚未保存 PRD，请先拉取或粘贴' });
    const prdText = fs.readFileSync(prdPath, 'utf8');
    const body = await readJsonBody(req);
    const modelKey = body.model || DEFAULT_MODEL_KEY;
    // 复用缓存：已有「新格式」拆条结果（含 rule 字段）且未强制重拆时直接返回
    const cachePath = path.join(projectDir(id), 'prd.items.json');
    const cacheMetaPath = path.join(projectDir(id), 'prd.items.meta.json');
    let pHash = '';
    try { pHash = promptHash('split', id); } catch (e) { return sendJson(res, 500, { error: e.message }); }
    if (!body.force && fs.existsSync(cachePath)) {
      const cached = readJson(cachePath, []);
      const cmeta = readJson(cacheMetaPath, {});
      if (Array.isArray(cached) && cached.length && cached[0].rule !== undefined && cmeta.promptHash === pHash) {
        return sendJson(res, 200, { items: cached, cached: true, promptHash: pHash });
      }
    }
    try {
      const systemPrompt = loadPrompt('split', id);
      const batches = splitPrdBatches(prdText, 6000);
      let items = [];
      if (batches.length <= 1) {
        const raw = await callDeepSeek(modelKey, [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: prdText.slice(0, 60000) }
        ], { json: true, max_tokens: 32768 });
        const parsed = extractJson(raw);
        if (!parsed || !Array.isArray(parsed.items)) {
          return sendJson(res, 500, { error: '拆条结果解析失败', raw: String(raw).slice(0, 500) });
        }
        items = parsed.items;
      } else {
        // 长 PRD 逐批拆条：单批 6000 字，避免输出被 max_tokens 截断
        for (let i = 0; i < batches.length; i++) {
          const b = batches[i];
          const raw = await callDeepSeek(modelKey, [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: '下面是这份 PRD 的第 ' + (i + 1) + '/' + batches.length +
              ' 批（章节：' + b.titles.join('、') + '）。按 system 提示词拆条，只输出 JSON，不要解释。\n\n---\n\n' + b.text }
          ], { json: true, max_tokens: 16384 });
          const parsed = extractJson(raw);
          if (!parsed || !Array.isArray(parsed.items)) {
            return sendJson(res, 500, { error: '第 ' + (i + 1) + '/' + batches.length + ' 批拆条解析失败' });
          }
          items = items.concat(parsed.items);
        }
        items.forEach((x) => { delete x.exception; delete x.acceptance; });
      }
      writeJson(cachePath, items);
      writeJson(cacheMetaPath, { promptHash: pHash, model: modelKey, count: items.length, at: Date.now(), batches: batches.length });
      return sendJson(res, 200, { items: items, promptHash: pHash, batches: batches.length });
    } catch (e) {
      return sendJson(res, 500, { error: e.message });
    }
  }

  // AI 对齐：条目 × 元素 → 映射建议
  if (pathname === '/api/projects/' + id + '/ai/align' && req.method === 'POST') {
    if (!DEEPSEEK_API_KEY) return sendJson(res, 400, { error: '未配置 DeepSeek API key（.env）' });
    const body = await readJsonBody(req);
    const items = body.items || [];
    const elements = body.elements || [];
    const modelKey = body.model || DEFAULT_MODEL_KEY;
    if (!items.length) return sendJson(res, 400, { error: '缺少 PRD 条目，请先拆条' });
    if (!elements.length) return sendJson(res, 400, { error: '缺少原型元素，请先扫描原型' });
    const itemsInput = items.map((it, i) => ({
      index: i, type: it.type, title: it.title, content: it.content, keywords: it.keywords || []
    }));
    const elementsInput = elements.map((el, i) => ({
      index: i, tag: el.tag, text: el.text, own: el.own || '',
      kids: el.kids == null ? 0 : el.kids, area: el.area == null ? 0 : el.area,
      placeholder: el.placeholder, section: el.section || '', page: el.page || '',
      dialog: el.dialog || '', action: el.action || '', near: el.near || ''
    }));
    try {
      const raw = await callDeepSeek(modelKey, [
        { role: 'system', content: loadPrompt('align', id) },
        { role: 'user', content: JSON.stringify({ items: itemsInput, elements: elementsInput }) }
      ], { json: true, max_tokens: 8192 });
      const parsed = extractJson(raw);
      if (!parsed || !Array.isArray(parsed.matches)) {
        return sendJson(res, 500, { error: '对齐结果解析失败', raw: String(raw).slice(0, 500) });
      }
      return sendJson(res, 200, { matches: parsed.matches });
    } catch (e) {
      return sendJson(res, 500, { error: e.message });
    }
  }

  // 全量对齐归位：所有条目一条不漏 → element 绑控件 / global 归全局规则 → 直接落库
  if (pathname === '/api/projects/' + id + '/ai/align-all' && req.method === 'POST') {
    if (!DEEPSEEK_API_KEY) return sendJson(res, 400, { error: '未配置 DeepSeek API key（.env）' });
    const body = await readJsonBody(req);
    const items = body.items || [];
    const modelKey = body.model || DEFAULT_MODEL_KEY;
    if (!items.length) return sendJson(res, 400, { error: '缺少 PRD 条目，请先拆条' });
    // 逐页扫描会重复扫到同一元素（弹窗打开时整页都被扫），按选择器+文本去重，
    // 保留首次出现的页面标注，避免 AI 被重复元素干扰、也省 token
    const seenEl = {};
    const elements = [];
    (body.elements || []).forEach((el) => {
      const key = (el.selector || '') + '|' + String(el.text || '').slice(0, 40);
      if (seenEl[key]) return;
      seenEl[key] = true;
      elements.push(el);
    });
    // 说明小字补充：浏览器扫描只收交互元素，带 id 的纯文本约束（「单批最多300条」这类）
    // 一条都进不了池子，模型自然判成「界面无表现」。从原型 HTML 里把字面量补进来。
    try {
      const protoPath = path.join(projectDir(id), 'prototype.html');
      if (fs.existsSync(protoPath)) {
        extractHintElements(fs.readFileSync(protoPath, 'utf8')).forEach((el) => {
          const key = (el.selector || '') + '|' + String(el.text || '').slice(0, 40);
          if (seenEl[key]) return;
          seenEl[key] = true;
          elements.push(el);
        });
      }
    } catch (e) { /* 补不到不影响主流程 */ }
    const itemsInput = items.map((it, i) => ({
      index: i, type: it.type, title: it.title, rule: it.rule || it.content || '',
      keywords: it.keywords || []
    }));
    const elementsInput = elements.map((el, i) => ({
      index: i, tag: el.tag, text: el.text, own: el.own || '',
      kids: el.kids == null ? 0 : el.kids, area: el.area == null ? 0 : el.area,
      placeholder: el.placeholder, section: el.section || '', page: el.page || '',
      dialog: el.dialog || '', action: el.action || '', near: el.near || ''
    }));
    try {
      // 原型区块地图：让模型先认识「这摊界面怎么分块」，再去做匹配。
      // 区块要靠操作几步才渲染出来（分镜素材确认），元素列表里可能一条都没有，只有这份图能看见。
      let protoMap = { zones: [] };
      try {
        const protoPath = path.join(projectDir(id), 'prototype.html');
        if (fs.existsSync(protoPath)) protoMap = protoMaper.buildMap(fs.readFileSync(protoPath, 'utf8'));
      } catch (e) { /* 没有地图也能跑 */ }
      const raw = await callDeepSeek(modelKey, [
        { role: 'system', content: loadPrompt('align-all', id, {
          BIND_RULES: bindEngine.renderProse(bindEngine.loadSkill(id), { PAGES: pagesFromElements(elements) }),
          PROTO_MAP: protoMaper.renderMapForPrompt(protoMap, 80, pagesFromElements(elements).split(' / ')) || '（未解析到区块结构，按元素列表判断）'
        }) },
        { role: 'user', content: JSON.stringify({ items: itemsInput, elements: elementsInput }) }
      ], { json: true, max_tokens: 24576 });
      const parsed = extractJson(raw);
      if (!parsed || !Array.isArray(parsed.results)) {
        return sendJson(res, 500, { error: '全量对齐结果解析失败', raw: String(raw).slice(0, 500) });
      }
      // 元素池落盘：浏览器扫一次很贵，存下来才能离线重放绑定、核对规则改动
      try {
        writeJson(path.join(projectDir(id), 'elements.json'), elements);
      } catch (e) { /* 存不下不影响主流程 */ }
      // 全量落库：每条 result 生成一条批注，按 ref|type|title 稳定去重
      const now = Date.now();
      const annos = [];
      parsed.results.forEach((r) => {
        const it = items[r.itemIndex];
        if (!it) return;
        // 区块级落点：模型按原型地图点了某个区块（level=zone + zoneKey）
        let zone = null;
        if (r.level === 'zone' && r.zoneKey) {
          const key = String(r.zoneKey).replace(/^\./, '');
          zone = (protoMap.zones || []).find((z) => z.selector === '.' + key || z.key === r.zoneKey) || null;
        }
        const isGlobal = r.level !== 'element' && !zone;
        const el = !isGlobal && r.level === 'element' && r.elementIndex != null ? elements[r.elementIndex] : null;
        const anno = {
          id: 'g' + crypto.createHash('md5').update(String(it.ref || '') + '|' + (it.type || '') + '|' + String(it.title || '')).digest('hex').slice(0, 10),
          level: isGlobal ? 'global' : (zone ? 'zone' : 'element'),
          page: isGlobal ? '' : (r.page || (el && el.page) || ''),
          selector: zone ? zone.selector : (el ? (el.selector || '') : ''),
          selectors: zone ? [zone.selector] : (el ? (el.selectors || [el.selector]) : []),
          type: it.type || 'field',
          title: it.title || '',
          rule: it.rule || it.content || '',
          review: '',
          prdRef: it.ref || '',
          keywords: it.keywords || [],
          // 模型给的模块标签：同名模块会被合成一条批注，哪怕文档里隔着好几段
          module: String(r.module || it.module || '').trim(),
          reason: r.reason || '',
          createdAt: now, updatedAt: now
        };
        annos.push(anno);
      });
      // ---- 绑定：三段全部由 prompts/bind.md 驱动 ----
      const skill = bindEngine.loadSkill(id);
      let finalAnnos = annos;
      let bindStats = {};
      try {
        // ① 丢掉验收类内容（验收不挂在批注上）
        const droppedRes = bindEngine.dropAcceptance(finalAnnos, skill);
        // ② 校验已有绑定 / 字面命中直接绑 / 明显全局转全局 / 聚集度封顶
        const boundRes = bindEngine.bindBySkill(droppedRes.annos, elements, skill);
        finalAnnos = boundRes.annos;
        bindStats = Object.assign({ dropped: droppedRes.dropped }, boundRes.stats);
        // ③ 表格行按（同一张表 + 同一落点）重组
        try {
          const prdPath = path.join(projectDir(id), 'prd.md');
          if (fs.existsSync(prdPath)) {
            const tables = buildTableIndex(fs.readFileSync(prdPath, 'utf8'));
            finalAnnos = regroupTableAnnotations(finalAnnos, tables);
          }
        } catch (e) { /* 表格解析失败不影响主流程 */ }
        // ④ 同一元素、同一章节的多条规则合成一条，不拆散
        const mergedRes = bindEngine.mergeSameContext(finalAnnos, skill);
        finalAnnos = mergedRes.annos;
        bindStats.mergedSameContext = mergedRes.merged;
        bindStats.mergeGroups = mergedRes.groups;
        // ④.5 章节落点兜底：本节界面上只有一处落点，就把本节没落地的规则并过去
        const lonelyRes = bindEngine.mergeLonelyGlobals(finalAnnos, skill);
        finalAnnos = lonelyRes.annos;
        bindStats.chapterFallback = lonelyRes.merged;
        // ⑤ 最后一道闸：章节总述不占位、一条规则只挂一处、无表现不硬找控件
        const guardRes = bindEngine.finalizeGuards(finalAnnos, skill);
        finalAnnos = guardRes.annos;
        bindStats.guards = guardRes.stats;
        bindStats.skillHash = skill.hash;
        bindStats.skillVersion = skill.meta.version;
      } catch (e) {
        bindStats = { error: e.message };
      }
      writeJson(path.join(projectDir(id), 'annotations.json'), finalAnnos);
      const meta = projectMeta(id); meta.updatedAt = now; saveMeta(id, meta);
      const elementCount = finalAnnos.filter((a) => a.level === 'element').length;
      const globalCount = finalAnnos.filter((a) => a.level === 'global').length;
      return sendJson(res, 200, {
        total: finalAnnos.length, element: elementCount, global: globalCount,
        table: finalAnnos.filter((a) => a.type === 'table').length,
        merged: finalAnnos.filter((a) => a.mergedInto).length,
        bind: bindStats,
        annotations: finalAnnos
      });
    } catch (e) {
      return sendJson(res, 500, { error: e.message });
    }
  }

  // 单条批注更新：把全局批注绑到某个元素，或改回全局
  if (/^\/api\/projects\/[^/]+\/annotations\/[^/]+$/.test(pathname) && (req.method === "PATCH" || req.method === "PUT")) {
    const aid = seg[4];
    const body = await readJsonBody(req);
    const list = loadAnnotations(id);
    const target = list.find((a) => a.id === aid);
    if (!target) return sendJson(res, 404, { error: "批注不存在" });
    if (body.level === "element") {
      if (!body.selector) return sendJson(res, 400, { error: "缺少 selector" });
      target.level = "element";
      target.selector = body.selector;
      target.selectors = (body.selectors && body.selectors.length) ? body.selectors : [body.selector];
      target.page = body.page || "";
      delete target.downgraded;
      delete target.downgradeScore;
    } else if (body.level === "global") {
      target.level = "global";
      target.selector = "";
      target.selectors = [];
      target.page = "";
    }
    if (typeof body.review === "string") target.review = body.review;
    target.updatedAt = Date.now();
    writeJson(path.join(projectDir(id), "annotations.json"), list);
    const pmeta = projectMeta(id); pmeta.updatedAt = Date.now(); saveMeta(id, pmeta);
    return sendJson(res, 200, { ok: true, annotation: target });
  }

  // 批注读写
  if (pathname === '/api/projects/' + id + '/annotations' && req.method === 'GET') {
    return sendJson(res, 200, loadAnnotations(id));
  }
  if (pathname === '/api/projects/' + id + '/annotations' && req.method === 'PUT') {
    const body = await readJsonBody(req);
    if (!Array.isArray(body.annotations)) return sendJson(res, 400, { error: 'annotations 必须为数组' });
    writeJson(path.join(projectDir(id), 'annotations.json'), body.annotations);
    const meta = projectMeta(id);
    meta.updatedAt = Date.now();
    if (body.shareToken) meta.shareToken = body.shareToken;
    saveMeta(id, meta);
    return sendJson(res, 200, { ok: true });
  }

  // 把本地当前项目的批注和原型一起推到云端（本地编辑 → 云端分享页刷新即最新）
  if (pathname === '/api/projects/' + id + '/push-cloud' && req.method === 'POST') {
    if (!CLOUD_BASE) return sendJson(res, 400, { error: '尚未配置云端地址（.env 里加 ANNO_CLOUD_BASE / ANNO_CLOUD_CODE）' });
    const annos = loadAnnotations(id);
    const meta = projectMeta(id);
    // 顺带把分享 token 也带上，云端链接保持一致
    const payload = JSON.stringify({ annotations: annos, shareToken: meta && meta.shareToken || '' });
    const base = CLOUD_BASE.replace(/\/$/, '');
    const qs = '?sharecode=' + encodeURIComponent(CLOUD_CODE);
    // 云端托管实例空闲会休眠，唤醒首包常超时；网络也偶发抖动。
    // 加显式超时 + 失败重试一次（只重试网络错误和 5xx，4xx 重试没意义）。
    const sendCloud = async (method, path, body, timeoutMs) => {
      const fn = async () => {
        const rr = await fetch(base + path + qs, {
          method, headers: { 'Content-Type': 'application/json' }, body,
          signal: AbortSignal.timeout(timeoutMs)
        });
        const txt = await rr.text();
        if (!rr.ok) {
          const err = new Error('云端返回 ' + rr.status + '：' + txt.slice(0, 200));
          err.cloudStatus = rr.status;
          throw err;
        }
        return txt;
      };
      try {
        return await fn();
      } catch (e1) {
        if (e1.cloudStatus >= 400 && e1.cloudStatus < 500) throw e1;
        await new Promise((r) => setTimeout(r, 800));
        return await fn();
      }
    };
    try {
      // 先推原型再推批注：分享页的浮标是按新原型元素定位的，顺序反了中间态会错位
      let protoSynced = false;
      const protoPath = path.join(projectDir(id), 'prototype.html');
      if (fs.existsSync(protoPath)) {
        const protoBody = JSON.stringify({
          content: fs.readFileSync(protoPath, 'utf8'),
          filename: (meta && meta.prototypeName) || 'prototype.html'
        });
        await sendCloud('POST', '/api/projects/' + id + '/prototype', protoBody, 60000);
        protoSynced = true;
      }
      await sendCloud('PUT', '/api/projects/' + id + '/annotations', payload, 20000);
      return sendJson(res, 200, { ok: true, count: annos.length, protoSynced });
    } catch (e) {
      if (e.cloudStatus) return sendJson(res, 502, { error: e.message });
      return sendJson(res, 502, { error: '连不上云端：' + e.message + '（已自动重试一次）' });
    }
  }

  // 在线分享：生成（或复用）一个分享 token
  if (pathname === '/api/projects/' + id + '/share' && req.method === 'POST') {
    const meta = projectMeta(id);
    if (!meta) return sendJson(res, 404, { error: '项目不存在' });
    if (!meta.shareToken) {
      meta.shareToken = crypto.randomBytes(6).toString('hex');
      meta.shareAt = Date.now();
      saveMeta(id, meta);
    }
    // 优先给 WorkBuddy 公网地址：本地跑的时候局域网 IP 同事打不开，给了也白给
    const urls = [];
    let cloud = '';
    if (CLOUD_BASE) {
      cloud = CLOUD_BASE.replace(/\/$/, '') + '/share/' + meta.shareToken +
        (CLOUD_CODE ? '?sharecode=' + encodeURIComponent(CLOUD_CODE) : '');
      urls.push(cloud);
    }
    // 再补上本机地址，局域网内调试用
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
    if (host && !/^127\.0\.0\.1|^localhost/i.test(host)) {
      urls.push(proto + '://' + host + '/share/' + meta.shareToken);
    }
    const nets = os.networkInterfaces();
    Object.keys(nets).forEach((name) => {
      (nets[name] || []).forEach((n) => {
        if (n.family === 'IPv4' && !n.internal) urls.push('http://' + n.address + ':' + PORT + '/share/' + meta.shareToken);
      });
    });
    if (!urls.length) urls.push('http://127.0.0.1:' + PORT + '/share/' + meta.shareToken);
    return sendJson(res, 200, { token: meta.shareToken, urls, cloud });
  }
  // 撤销分享
  if (pathname === '/api/projects/' + id + '/share' && req.method === 'DELETE') {
    const meta = projectMeta(id);
    if (!meta) return sendJson(res, 404, { error: '项目不存在' });
    delete meta.shareToken; delete meta.shareAt;
    saveMeta(id, meta);
    return sendJson(res, 200, { ok: true });
  }

  // 导出
  if (pathname === '/api/projects/' + id + '/export/annotated' && req.method === 'GET') {
    const html = buildAnnotatedHtml(id);
    if (!html) return sendJson(res, 404, { error: '尚未上传原型' });
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Disposition': 'attachment; filename="' + id + '-annotated.html"'
    });
    return res.end(html);
  }
  if (pathname === '/api/projects/' + id + '/export/list' && req.method === 'GET') {
    const meta = projectMeta(id);
    const fmt = query.get('format') || 'md';
    if (fmt === 'csv') {
      return sendText(res, 200, buildListCsv(id, meta), 'text/csv; charset=utf-8');
    }
    return sendText(res, 200, buildListMarkdown(id, meta), 'text/markdown; charset=utf-8');
  }
  if (pathname === '/api/projects/' + id + '/export/print' && req.method === 'GET') {
    const meta = projectMeta(id);
    return sendText(res, 200, buildPrintHtml(id, meta), 'text/html; charset=utf-8');
  }

  return sendJson(res, 404, { error: '未知接口' });
}

function serveStatic(req, res, pathname) {
  let p = pathname === '/' ? '/index.html' : pathname;
  let file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR)) {
    return sendText(res, 403, 'Forbidden');
  }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    return sendText(res, 404, 'Not Found');
  }
  const ext = path.extname(file).toLowerCase();
  const body = fs.readFileSync(file);
  // 改完样式刷新就能看到，不用手工强刷缓存
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache'
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  // 长 PRD 分批拆条可能跑好几轮模型调用，放宽请求超时
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  const u = new URL(req.url, 'http://localhost');
  const pathname = u.pathname;
  try {
  // 分享页：每次请求现读 annotations.json 现渲染，同事刷新即拿最新
  if (pathname.indexOf('/share/') === 0 && req.method === 'GET') {
    const token = pathname.slice('/share/'.length).replace(/\/$/, '');
    const proj = findProjectByShareToken(token);
    if (!proj) return sendText(res, 404, '链接已失效');
    const html = buildAnnotatedHtml(proj);
    if (!html) return sendText(res, 404, '这个项目还没有原型');
    // 右下角一颗小胶囊：说明这是实时只读页，几秒后自动淡出，不挡评审
    const note =
      '<style>#ak-share-note{position:fixed;right:16px;bottom:16px;z-index:99999;background:#2F2A45;color:#fff;' +
      'font:600 12px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;padding:8px 14px;border-radius:12px;' +
      'box-shadow:0 6px 20px rgba(40,30,60,.28);transition:opacity .6s;pointer-events:none}' +
      '#ak-share-note b{color:#FFD86B}</style>' +
      '<div id="ak-share-note">在线共享 · <b>只读</b> · 刷新即最新</div>' +
      '<script>setTimeout(function(){var n=document.getElementById("ak-share-note");if(n){n.style.opacity="0";' +
      'setTimeout(function(){n.remove()},700)}},4200);<\/script>';
    const bodyPos2 = html.lastIndexOf('</body>');
    const out2 = bodyPos2 !== -1 ? (html.slice(0, bodyPos2) + note + html.slice(bodyPos2)) : (html + note);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'   // 必须实时，否则同事看到的还是旧批注
    });
    return res.end(out2);
  }

    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname, u.searchParams);
    } else {
      serveStatic(req, res, pathname);
    }
  } catch (err) {
    console.error(err);
    sendJson(res, 500, { error: err.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('AnnoKit 已启动： http://localhost:' + PORT);
});
