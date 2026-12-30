(function () {
  'use strict';

  var IS_VIEW = !!window.__ANNO_VIEW__;
  var scanning = false;   // 多页扫描期间暂停浮标渲染：开关弹窗会触发大量重建，拖垮扫描
  var ANNO_TYPES = {
    field: { label: '字段规则', color: '#E86A80' },
    interaction: { label: '交互行为', color: '#8B7FD4' },
    state: { label: '异常态/状态', color: '#3E9B88' },
    metric: { label: '数据口径', color: '#F2A65A' },
    permission: { label: '权限可见', color: '#D4526A' },
    version: { label: '版本关联', color: '#9A90A6' }
  };

  var annotations = IS_VIEW ? (window.__ANNOTATIONS__ || []) : [];
  var byId = {};
  var badges = [];
  var rafPending = false;
  var groups = [];
  var highlightEl = null;
  var picking = false;
  var lastDialogOpen = false;
  var armed = false;         // 准星是否已开启（picking 为真但 armed 为假时= 浏览模式）
  var multiPick = false;
  var popoverEl = null;

  function esc(s) { return String(s == null ? '' : s); }
  function cssEscape(s) {
    if (window.CSS && CSS.escape) return CSS.escape(s);
    return String(s).replace(/([^\w-])/g, '\\$1');
  }
  function buildIdMap() {
    byId = {};
    annotations.forEach(function (a) { byId[a.id] = a; });
  }

  // 生成 CSS 选择器（多策略）
  function nthPath(el) {
    var parts = [];
    var cur = el;
    while (cur && cur.nodeType === 1 && cur.tagName.toLowerCase() !== 'html' && cur.tagName.toLowerCase() !== 'body') {
      var seg = cur.tagName.toLowerCase();
      if (cur.parentNode) {
        var same = Array.prototype.filter.call(cur.parentNode.children, function (c) {
          return c.tagName === cur.tagName;
        });
        if (same.length > 1) seg += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
      }
      parts.unshift(seg);
      cur = cur.parentNode;
    }
    return parts.join(' > ');
  }
  function makeSelectors(el) {
    var sels = [];
    function uniq(sel) {
      try { return document.querySelectorAll(sel).length === 1; } catch (e) { return false; }
    }
    function push(sel) { if (sel && sels.indexOf(sel) < 0) sels.push(sel); }

    // 稳定标识优先：原型用 data-a 表达动作，跨页面反问也能指回同一个控件
    if (el.id) push('#' + cssEscape(el.id));
    var act = el.getAttribute && el.getAttribute('data-a');
    if (act) {
      // 弹窗内的同名按钮用 #dialog 限定，页面上的用 main 限定
      if (el.closest && el.closest('dialog')) push('#dialog [data-a="' + act.replace(/"/g, '\\"') + '"]');
      else push('main [data-a="' + act.replace(/"/g, '\\"') + '"]');
      push('[data-a="' + act.replace(/"/g, '\\"') + '"]');
    }
    var field = el.getAttribute && el.getAttribute('data-field');
    if (field) push('[data-field="' + field.replace(/"/g, '\\"') + '"]');
    var aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria && uniq('[aria-label="' + aria.replace(/"/g, '\\"') + '"]')) {
      push('[aria-label="' + aria.replace(/"/g, '\\"') + '"]');
    }
    var ph = el.getAttribute && el.getAttribute('placeholder');
    if (ph && uniq('[placeholder="' + ph.replace(/"/g, '\\"') + '"]')) {
      push('[placeholder="' + ph.replace(/"/g, '\\"') + '"]');
    }
    // 祖先语义限定：跨页后结构路径会命中同名位置（如「内容分类」标签 → 「视频总数」标签）
    function firstClass(node) {
      var raw = String(node.className || '').trim().split(/\s+/).filter(Boolean);
      var skip = /^(btn|tab|small|textbtn|chip|active|sel|icon|spacer|actions|between|field)$/i;
      for (var i = 0; i < raw.length; i++) {
        if (!skip.test(raw[i]) && raw[i].length > 3) return raw[i];
      }
      return '';
    }
    function nthAmongSiblings(node) {
      if (!node.parentNode) return '';
      var same = Array.prototype.filter.call(node.parentNode.children, function (c) { return c.tagName === node.tagName; });
      if (same.length <= 1) return '';
      return ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
    }
    var ancestors = [];
    var up = el.parentNode, hops = 0;
    while (up && up.nodeType === 1 && hops < 5) {
      var sel = '';
      if (up.id) sel = '#' + cssEscape(up.id);
      else {
        var ua = up.getAttribute && up.getAttribute('data-a');
        var ul = up.getAttribute && up.getAttribute('aria-label');
        if (ua) sel = '[data-a="' + ua.replace(/"/g, '\\"') + '"]';
        else if (ul) sel = '[aria-label="' + ul.replace(/"/g, '\\"') + '"]';
      }
      if (sel) ancestors.push(sel);
      up = up.parentNode; hops++;
    }
    var tagName = el.tagName ? el.tagName.toLowerCase() : '';
    var cls = firstClass(el);
    for (var ai = 0; ai < ancestors.length; ai++) {
      var cand = ancestors[ai] + ' ' + tagName + (cls ? '.' + cssEscape(cls) : '') + nthAmongSiblings(el);
      if (uniq(cand)) { push(cand); break; }
    }

    // 最后才用结构路径；绝不输出裸 .btn / .tab 这类全页通用类名
    var np = nthPath(el);
    if (np) push(np);
    return sels;
  }
  function locateOne(sel) {
    try { return document.querySelector(sel); } catch (e) { return null; }
  }
  // 选择器特异性评分：越具体分越高。泛选择器（#main h1）会同时命中多个页面的标题，
  // 必须排在精确路径后面，否则不同批注全挤到同一个元素上。
  function selectorScore(s) {
    var x = String(s || '');
    var score = 0;
    score += (x.match(/#[\w-]+/g) || []).length * 8;
    score += (x.match(/\[[^\]]+\]/g) || []).length * 6;
    score += (x.match(/[.:][\w-]+/g) || []).length * 3;
    score += (x.match(/>/g) || []).length * 2;
    score += Math.min(6, (x.match(/ /g) || []).length);
    return score;
  }
  function locate(a) {
    var list = (a.selectors && a.selectors.length) ? a.selectors.slice() : [a.selector];
    list.sort(function (x, y) { return selectorScore(y) - selectorScore(x); });
    for (var i = 0; i < list.length; i++) {
      var el = locateOne(list[i]);
      if (el) return el;
    }
    return null;
  }

  // ---- 定位到批注：切页 / 下钻 / 开弹窗，再滚动高亮 ----
  // 批注 page 形如：创作中心/模版广场、创作中心/模版广场·下钻:imports/paid、
  // 创作中心/模版广场·弹窗:导入模版广场素材。解析出基础页 hash + 下钻路径 + 弹窗动作。
  var PAGE_TO_HASH = {
    '创作中心/模版广场': '#ideas', '模版广场': '#ideas', '我的模版': '#ideas/mine',
    '爆款模版': '#ideas/burst', '新建创作': '#create', '创作记录': '#history',
    '工具库': '#tools', '美摄特效配置': '#effects', '导入记录': '#imports',
    '成片结果': '#result/sample-coast', '编辑成片': '#edit/sample-coast',
    '视频包装': '#pack', '生成中': '#busy'
  };
  // 弹窗标题 → 打开它的 data-a 动作。找不到时用选择器本身兜底。
  var DIALOG_ACTION = {
    '导入模版广场素材': 'adOpen',
    '音乐库': 'pickAudio:music', '配音': 'pickAudio:voice'
  };
  function waitMs(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function hashForPage(pageText) {
    if (!pageText) return '';
    // 基础页部分：取 · 之前，去掉 / 后的子级（如 创作中心/模版广场 → 模版广场）
    var base = String(pageText).split('·')[0].trim();
    if (PAGE_TO_HASH[base]) return PAGE_TO_HASH[base];
    var short = base.split('/').pop().trim();
    return PAGE_TO_HASH[short] || '';
  }
  function openDialogByAction(act) {
    var btn = document.querySelector('[data-a="' + act + '"]');
    if (btn && !btn.disabled) { try { btn.click(); return true; } catch (e) {} }
    return false;
  }
  async function gotoAnnotation(a) {
    if (!a) return;
    // 已在当前视图：直接滚
    var el = locate(a);
    if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); flashHighlight(el); return; }

    var pageText = a.page || '';
    var dialogName = '', drill = '';
    var dm = pageText.match(/·弹窗:([^·]+)/);
    var dr = pageText.match(/·下钻:([^·]+)/);
    if (dm) dialogName = dm[1].trim();
    if (dr) drill = dr[1].trim();

    // 1) 切到目标页（下钻路径优先当 hash，否则用基础页 hash）
    var targetHash = drill ? ('#' + drill.replace(/^\//, '')) : hashForPage(pageText);
    if (targetHash && (location.hash || '#') !== targetHash && location.hash !== targetHash) {
      location.hash = targetHash;
      await waitMs(600);   // 等 SPA 路由重渲染
    }

    // 2) 弹窗：先回基础页，再点开对应弹窗
    if (dialogName) {
      var baseHash = hashForPage(pageText);
      if (baseHash && location.hash !== baseHash) { location.hash = baseHash; await waitMs(500); }
      var act = DIALOG_ACTION[dialogName];
      if (act) { openDialogByAction(act); await waitMs(450); }
    }

    // 3) 重新定位并滚动高亮；一次没出来再补一次（异步渲染兜底）
    el = locate(a);
    if (!el) { await waitMs(350); el = locate(a); }
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      flashHighlight(el);
    } else {
      window.parent.postMessage({ type: 'anno:locate-failed', id: a.id, title: a.title || '' }, '*');
    }
    renderBadges();
  }
  // 短暂高亮元素，让用户看清定位到了哪
  function flashHighlight(el) {
    var old = el.style.outline, oldBg = el.style.background;
    el.style.outline = '2px solid #E86A80';
    el.style.outlineOffset = '2px';
    setTimeout(function () { el.style.outline = old; el.style.background = oldBg; }, 1800);
  }
  function textOf(el) {
    var t = (el.textContent || '').replace(/\s+/g, ' ').trim();
    return t.length > 40 ? t.slice(0, 40) + '…' : t;
  }

  // ---- 元素扫描：收集界面元素，供 AI 归位 ----
  function dialogTitle() {
    var d = document.querySelector('dialog[open]');
    if (!d) return '';
    var h = d.querySelector('h2, h3, [aria-labelledby]');
    if (h && h.textContent) return h.textContent.replace(/\s+/g, ' ').trim().slice(0, 30);
    var lab = d.getAttribute('aria-labelledby');
    if (lab && document.getElementById(lab)) return document.getElementById(lab).textContent.trim().slice(0, 30);
    return '弹窗';
  }

  // 区块上下文：优先取最近的标题/字段名，其次是带语义的 class
  function sectionOf(el) {
    var dt = dialogTitle();
    if (dt) return dt;
    var cur = el.parentNode, hops = 0;
    while (cur && cur.nodeType === 1 && hops < 10) {
      if (/^(H1|H2|H3|H4|H5|LEGEND|SUMMARY)$/.test(cur.tagName)) {
        var ht = (cur.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 24);
        if (ht) return ht;
      }
      if (cur.getAttribute && cur.getAttribute('aria-label')) {
        var al = cur.getAttribute('aria-label').trim();
        if (al && al.length < 24) return al;
      }
      var cls = String(cur.className || '');
      if (/(field|section|panel|card|box|music|audio|material|script|video|idea|list)/i.test(cls)) {
        var own = '';
        for (var i = 0; i < cur.childNodes.length; i++) {
          if (cur.childNodes[i].nodeType === 3) own += cur.childNodes[i].nodeValue;
        }
        own = own.replace(/\s+/g, ' ').trim().slice(0, 24);
        if (own) return own;
      }
      cur = cur.parentNode; hops++;
    }
    return '';
  }

  function scanElements(pageName) {
    var sel = 'button, input, select, textarea, a[href], [onclick], [role="button"], [tabindex]:not([tabindex="-1"]),' +
      'h1,h2,h3,h4,h5, th, td, [class*="card"], [class*="tag"], [class*="label"], [class*="badge"],' +
      '[class*="stat"], [class*="metric"], [class*="num"], [class*="title"], [class*="tab"],' +
      // 说明小字：「单批最多 300 条」「支持 XLSX、XLS、CSV」这类约束，界面出口就在这些
      // 纯文本元素上，早先只扫交互元素，导致整节规则全被判成「界面无表现」扔进全局
      'p, small, label, li, [class*="hint"], [class*="desc"], [class*="tip"], [class*="note"]';
    var nodes = Array.prototype.slice.call(document.querySelectorAll(sel));
    var out = [];
    var seen = {};
    var dt = dialogTitle();
    nodes.forEach(function (el) {
      if (el.className && String(el.className).indexOf('annokit') !== -1) return;
      var tag = el.tagName ? el.tagName.toLowerCase() : '';
      // 纯文本元素只收「一行字」的：说明小字、提示语。带一堆子元素的段落是布局壳子，跳过
      if (tag === 'p' || tag === 'small' || tag === 'label' || tag === 'li') {
        if (el.children && el.children.length > 1) return;
      }
      var text = '';
      var placeholder = '';
      if (tag === 'input' || tag === 'textarea') {
        placeholder = el.getAttribute('placeholder') || '';
        text = el.value || '';
      } else if (tag === 'select') {
        var opt = el.selectedIndex >= 0 ? el.options[el.options.length - 1] : (el.options && el.options[0]);
        text = opt ? opt.textContent : '';
      } else {
        text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      }
      if (!text && !placeholder) return;
      if (text.length > 80) text = text.slice(0, 80) + '…';
      var sels = makeSelectors(el);
      var key = (sels[0] || '') + '|' + (el.getAttribute('data-a') || '') + '|' + text.slice(0, 24);
      if (seen[key]) return;
      seen[key] = true;
      var own = '';
      for (var ci = 0; ci < el.childNodes.length; ci++) {
        var cn = el.childNodes[ci];
        if (cn.nodeType === 3) own += cn.nodeValue;
      }
      own = own.replace(/\s+/g, ' ').trim().slice(0, 40);
      var box = el.getBoundingClientRect();
      // 邻近上下文：父元素的短文字，帮助模型区分同名按钮在不同模块的含义
      var near = '';
      if (el.parentNode) near = (el.parentNode.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90);
      out.push({
        tag: tag,
        text: text,
        own: own,
        kids: el.children.length,
        area: Math.round(box.width * box.height),
        placeholder: placeholder,
        type: el.getAttribute('type') || '',
        section: sectionOf(el),
        dialog: dt,
        action: el.getAttribute('data-a') || '',
        near: near,
        page: pageName || '',
        selector: sels[0] || '',
        selectors: sels
      });
    });
    return out;
  }

  // ---- 逐页面全量扫描：页面 + 创作模式 + 下钻页 + 弹窗 ----
  var PAGES = [
    { hash: '#ideas', name: '创作中心/模版广场' },
    { hash: '#ideas/mine', name: '我的模版' },
    { hash: '#ideas/burst', name: '爆款模版' },
    { hash: '#create', name: '新建创作' },
    { hash: '#imports', name: '导入记录' },
    { hash: '#result/sample-coast', name: '成片结果' },
    { hash: '#edit/sample-coast', name: '编辑成片' }
  ];
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function visible(el) {
    var st = window.getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && el.offsetParent !== null;
  }
  function snapshotStorage() {
    var snap = {};
    try {
      [window.localStorage, window.sessionStorage].forEach(function (store, si) {
        var keys = [];
        for (var i = 0; i < store.length; i++) keys.push(store.key(i));
        keys.forEach(function (k) { snap[si + '|' + k] = store.getItem(k); });
        snap[si + '|__keys'] = keys;
      });
    } catch (e) {}
    return snap;
  }
  function restoreStorage(snap) {
    try {
      [window.localStorage, window.sessionStorage].forEach(function (store, si) {
        var prefix = si + '|';
        var oldKeys = snap[prefix + '__keys'] || [];
        var nowKeys = [];
        for (var i = 0; i < store.length; i++) nowKeys.push(store.key(i));
        nowKeys.forEach(function (k) { if (oldKeys.indexOf(k) < 0) { try { store.removeItem(k); } catch (e) {} } });
        oldKeys.forEach(function (k) { try { store.setItem(k, snap[prefix + k]); } catch (e) {} });
      });
    } catch (e) {}
  }

  async function collectDialog(pageName, out, seen) {
    var d = document.querySelector('dialog[open]');
    if (!d) return null;
    var title = dialogTitle() || '弹窗';
    var label = pageName + '·弹窗:' + title;
    scanElements(label).forEach(function (e) {
      var key = e.page + '|' + (e.selector || (e.tag + '|' + e.text));
      if (seen[key]) return;
      seen[key] = true; out.push(e);
    });
    return label;
  }
  function closeDialog() {
    var d = document.querySelector('dialog[open]');
    if (!d) return;
    try {
      var btn = d.querySelector('[data-a="close"], button[data-a="tmCancel"]');
      if (btn) btn.click(); else d.close();
    } catch (e) { try { d.close(); } catch (e2) {} }
  }

  function triggerList(pageName) {
    var acts = [];
    var nodes = Array.prototype.slice.call(document.querySelectorAll('button, a[href], [role="button"]'));
    nodes.forEach(function (b) {
      if (!visible(b)) return;
      var a = b.getAttribute('data-a') || '';
      if (!a) return;
      if (!/^(adOpen|ibList|ibView:|chooseInspiration|pickAudio:|plazaFormula|plazaScope|tmStart|idea:|materialOptions|materialNotices|materialEdit:|createMode:|result:|edit:|editorTab:|editorShot:|editorStructure:|flowDescribeOpen:|same:|referenceMode:)/.test(a)) return;
      if (a.indexOf('createMode:') === 0 && pageName.indexOf('新建创作') < 0) return;
      if (acts.indexOf(a) < 0) acts.push(a);
    });
    return acts;
  }

  // 阶段页探索：创作流程里的「分镜素材确认」「视频生成设置」这类视图不是靠 hash 切换，
  // 而是同页内按步骤推进出来的。不点进去，元素池里一条都没有，PRD 里那几节就只能进全局。
  // 只点推进类按钮（确认/下一步/补齐…），不点「生成视频」「导出」这种真正跑任务的。
  async function exploreStages(baseName, out, seen) {
    var ADVANCE = /^(确认|下一步|继续|完成|补齐|开始|选用|保存并|进入)/;
    var SKIP = /生成视频|导出|下载|删除|提交订单/;
    for (var step = 0; step < 6; step++) {
      var btns = Array.prototype.slice.call(document.querySelectorAll('button, [role="button"]')).filter(function (b) {
        if (!visible(b) || b.closest('dialog[open]')) return false;
        if (String(b.className || '').indexOf('annokit') >= 0) return false;
        var txt = (b.textContent || '').replace(/\s+/g, '').trim();
        if (txt.length < 2 || txt.length > 12) return false;
        if (SKIP.test(txt)) return false;
        return ADVANCE.test(txt);
      });
      if (!btns.length) break;
      var target = btns[0];
      var label = (target.textContent || '').replace(/\s+/g, '').trim().slice(0, 8);
      try { target.click(); } catch (e) {}
      await wait(440);
      collect(baseName + '·阶段:' + label);
      if (document.querySelector('dialog[open]')) {
        await collectDialog(baseName + '·阶段:' + label, out, seen);
        closeDialog();
      }
    }
  }

  async function scanAllPages() {
    var out = [];
    var seen = {};
    var originalHash = location.hash || '#ideas';
    var storageSnap = snapshotStorage();
    var safeRoutes = [];

    function collect(pageName) {
      scanElements(pageName).forEach(function (e) {
        var key = e.page + '|' + (e.selector || (e.tag + '|' + e.text));
        if (seen[key]) return;
        seen[key] = true; out.push(e);
      });
    }

    try {
      for (var i = 0; i < PAGES.length; i++) {
        var p = PAGES[i];
        try { location.hash = p.hash; } catch (e) {}
        await wait(520);
        collect(p.name);

        // 音乐/配音弹窗强制扫描：创作页最关键的听觉设置，不能靠通用触发碰运气
        if (p.name === '新建创作') {
          var audioActs = ['pickAudio:music', 'pickAudio:voice'];
          for (var ai = 0; ai < audioActs.length; ai++) {
            try { location.hash = p.hash; } catch (e) {}
            await wait(420);
            var ab = document.querySelector('[data-a="' + audioActs[ai] + '"]');
            if (!ab || !visible(ab)) continue;
            try { ab.click(); } catch (e) {}
            await wait(420);
            await collectDialog(p.name, out, seen);
            closeDialog();
            await wait(120);
          }
          try { location.hash = p.hash; } catch (e) {}
          await wait(300);
        }

        // 创作模式：AI 生成 / 素材混剪，各自扫描一次（控件结构不同）
        if (p.name === '新建创作') {
          var modes = ['AI 生成', '素材混剪'];
          for (var m = 0; m < modes.length; m++) {
            var mb = document.querySelector('[data-a="createMode:' + modes[m] + '"]');
            if (!mb || !visible(mb)) continue;
            try { mb.click(); } catch (e) {}
            await wait(420);
            collect(p.name + '·' + modes[m]);
            // 往里再走几步：选材确认 / 分镜素材确认 / 生成设置，这些阶段页才是 PRD 后半段的主战场
            await exploreStages(p.name + '·' + modes[m], out, seen);
            try { location.hash = p.hash; } catch (e) {}
            await wait(360);
            var remb = document.querySelector('[data-a="createMode:' + modes[m] + '"]');
            if (remb) { try { remb.click(); } catch (e) {} await wait(300); }
          }
          try { location.hash = p.hash; } catch (e) {}
          await wait(300);
        }

        var acts = triggerList(p.name);
        var keys = acts.slice(0, 26);
        for (var t = 0; t < keys.length; t++) {
          var act = keys[t];
          // 关键弹窗独立重进页面：前一个弹窗的重渲染会让后续按钮失效
          if (/^(pickAudio:|chooseInspiration|adOpen|ibList|plazaFormula|tmStart|idea:|materialOptions|materialNotices|materialEdit:|same:|referenceMode:)/.test(act)) {
            try { location.hash = p.hash; } catch (e) {}
            await wait(420);
          }
          var beforeHash = location.hash;
          var live = document.querySelector('[data-a="' + act.replace(/"/g, '\\"') + '"]');
          if (!live || !visible(live)) continue;
          try { live.click(); } catch (e) {}
          await wait(340);
          var dialogSeen = await collectDialog(p.name, out, seen);
          if (dialogSeen) {
            // 弹窗内的二级入口（tab / 预览 / 详情）再点一次
            var sub = Array.prototype.slice.call(document.querySelectorAll('dialog[open] [data-a]'));
            var subKeys = [];
            sub.forEach(function (b) {
              var a = b.getAttribute('data-a') || '';
              if (/^(ideaPickerType:|idea:|ibView:|adMode:|tmStart|materialNotice:|editorTab:)/.test(a) && subKeys.indexOf(a) < 0) subKeys.push(a);
            });
            for (var s = 0; s < Math.min(4, subKeys.length); s++) {
              var sb = document.querySelector('dialog[open] [data-a="' + subKeys[s] + '"]');
              if (!sb) continue;
              try { sb.click(); } catch (e) {}
              await wait(260);
              await collectDialog(p.name, out, seen);
            }
          }
          // 点击触发了路由跳转 → 把下钻页也扫进来
          if (location.hash !== beforeHash) {
            var nextName = p.name + '·下钻:' + (location.hash || '').replace(/^#/, '').slice(0, 18);
            collect(nextName);
            try { location.hash = beforeHash; } catch (e) {}
            await wait(300);
          }
          closeDialog();
          await wait(120);
        }
      }
    } finally {
      try { location.hash = originalHash; } catch (e) {}
      closeDialog();
      restoreStorage(storageSnap);
      await wait(180);
    }
    return out;
  }

  // ---- 徽章渲染（按"控件"聚合：同一 page+selector 只出一个浮标） ----
  // 分组函数须与 app.js / server.js 的实现保持一致（三处无法共享代码）
  function buildGroups(list) {
    var order = [], map = {};
    list.forEach(function (a) {
      var key = (a.page || '') + '|' + (a.selector || '');
      if (!map[key]) {
        map[key] = { key: key, page: a.page || '', selector: a.selector || '', items: [] };
        order.push(map[key]);
      }
      map[key].items.push(a);
    });
    order.forEach(function (g, i) {
      g.gno = (i + 1 < 10 ? '0' : '') + (i + 1);
      g.count = g.items.length;
      g.ids = g.items.map(function (a) { return a.id; });
    });
    return order;
  }
  function clearBadges() {
    badges.forEach(function (b) { if (b.parentNode) b.parentNode.removeChild(b); });
    badges = [];
  }
  function badgeEl(b) {
    // 缓存锚点元素：巡检每 150ms 走一次，避免反复 querySelector
    if (b.__el && b.__el.isConnected) return b.__el;
    var ids = (b.getAttribute('data-ids') || '').split(',');
    for (var i = 0; i < ids.length; i++) {
      var a = byId[ids[i]];
      if (!a) continue;
      var el = locate(a);
      if (el) { b.__el = el; return el; }
    }
    b.__el = null;
    return null;
  }
  // 元素矩形裁到视口内；完全不可见返回 null
  function clipViewport(r) {
    var vw = document.documentElement.clientWidth || window.innerWidth;
    var vh = document.documentElement.clientHeight || window.innerHeight;
    var l = Math.max(0, r.left), t = Math.max(0, r.top);
    var rt = Math.min(vw, r.right), bt = Math.min(vh, r.bottom);
    if (rt - l < 4 || bt - t < 4) return null;   // 滚出视口 / 只剩边角
    return { left: l, top: t, right: rt, bottom: bt, w: rt - l, h: bt - t, rect: r };
  }
  // 命中的节点是否属于批注元素自身（含祖先/后代），浮标自己不算遮挡
  function ownHit(el, hit) {
    if (!hit) return false;
    if (hit === el || el.contains(hit) || hit.contains(el)) return true;
    if (hit.classList && hit.classList.contains('annokit-badge')) return true;
    return false;
  }
  // 元素可见区顶部被上层元素（导航栏、吸顶栏）压住的高度，0 = 没被压
  function occludedTop(el, box) {
    if (!document.elementFromPoint) return 0;
    var xs = [box.left + 2, (box.left + box.right) / 2, box.right - 2];
    var limit = Math.min(16, Math.max(2, box.h - 1));
    for (var d = 0; d <= limit; d += 2) {
      var blocked = 0;
      for (var i = 0; i < xs.length; i++) {
        if (!ownHit(el, document.elementFromPoint(xs[i], box.top + d))) blocked++;
      }
      if (blocked < xs.length) return d;   // 这一行还能露出元素 → 顶部遮挡高度就是 d
    }
    return limit + 2;
  }
  // 元素可见区整体被遮住的比例（弹层/遮罩盖住整块时用）
  function coveredRatio(el, box) {
    if (!document.elementFromPoint) return 0;
    var hit = 0, total = 0;
    for (var gy = 0; gy < 3; gy++) {
      for (var gx = 0; gx < 3; gx++) {
        var x = box.left + box.w * (gx + 0.5) / 3;
        var y = box.top + box.h * (gy + 0.5) / 3;
        total++;
        if (!ownHit(el, document.elementFromPoint(x, y))) hit++;
      }
    }
    return hit / total;
  }
  function hideBadge(b) { b.style.display = 'none'; }
  // 弹窗里的批注：浮标必须挂在 dialog 内部，才能跟着它进浏览器 top layer。
  // 挂在 body 上无论 z-index 多大，都会被 dialog.showModal() 的遮罩盖住。
  function badgeHost(el) {
    if (el && el.closest) {
      var d = el.closest('dialog');
      if (d) return d;
    }
    return document.body;
  }
  function pointOwned(el, x, y) {
    if (!document.elementFromPoint) return true;
    return ownHit(el, document.elementFromPoint(x, y));
  }
  function isElGone(el) {
    var cs = window.getComputedStyle(el);
    return cs.display === 'none' || cs.visibility === 'hidden';
  }
  function positionBadges() {
    if (scanning) return;
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(function () { rafPending = false; doPosition(); });
  }
  function doPosition() {
    var placed = [];
    var vw = document.documentElement.clientWidth || window.innerWidth;
    var vh = document.documentElement.clientHeight || window.innerHeight;
    // 采样遮挡时要排除浮标自身，先临时关掉指针响应
    badges.forEach(function (b) { b.style.pointerEvents = 'none'; });
    badges.forEach(function (b) {
      var el = badgeEl(b);
      if (!el || isElGone(el)) { hideBadge(b); return; }
      var r = el.getBoundingClientRect();
      b.__rect = r;   // 先记录：被隐藏的浮标也算"没动"，否则巡检会一直误判
      if (r.width < 1 || r.height < 1) { hideBadge(b); return; }
      var box = clipViewport(r);
      if (!box) { hideBadge(b); return; }
      // 顶部被吸顶导航/工具栏压住 → 批注点跟着不显示，不往上层飘
      var occl = occludedTop(el, box);
      if (occl > 8) { hideBadge(b); return; }
      // 元素整块被弹层遮罩盖住 → 一起隐藏
      if (coveredRatio(el, box) > 0.6) { hideBadge(b); return; }

      b.style.display = 'block';
      var w = b.offsetWidth || 22, h = b.offsetHeight || 22;
      // 贴元素当前可见区的右上角（每次重算，元素被布局推下去就跟着走）
      var x = Math.min(Math.max(0, box.right - w + 2), Math.max(0, vw - w));
      var y = box.top + occl - h + 2;
      if (y < 0) {
        // 元素顶边滚出视口：浮标不跟着飘到页面顶部，直接隐掉
        if (box.rect.top < -6) { hideBadge(b); return; }
        y = box.top + occl + 2;
      }
      if (y > vh - h) { hideBadge(b); return; }
      // 浮标不能压到别的层（吸顶导航、右侧面板）：落点被占就退到元素内部上沿
      if (!pointOwned(el, x + w / 2, y + h / 2)) {
        var yIn = box.top + occl + 2;
        if (yIn + h <= vh && pointOwned(el, x + w / 2, yIn + h / 2)) y = yIn;
        else { hideBadge(b); return; }
      }
      // 同一横向位置附近互相压住时小幅下移，不跨元素乱跑
      var tries = 0;
      while (tries < 3 && placed.some(function (p) {
        return Math.abs(p.x - x) < w * 0.7 && Math.abs(p.y - y) < 20;
      })) { y += h + 2; tries++; }
      if (y > vh - h) { hideBadge(b); return; }
      placed.push({ x: x, y: y });
      b.style.left = x + 'px';
      b.style.top = y + 'px';
    });
    badges.forEach(function (b) { b.style.pointerEvents = ''; });
  }

  // 布局位移追踪：抽屉展开、面板收缩、列表插入等都会把元素顶走，
  // 光靠 scroll/resize 收不到，用低频巡检 + 变化后逐帧跟一段动画
  var warmUntil = 0, warmRaf = 0;
  function warmLoop() {
    warmRaf = 0;
    if (!badges.length || Date.now() > warmUntil) return;
    doPosition();
    warmRaf = requestAnimationFrame(warmLoop);
  }
  function warm(ms) {
    warmUntil = Math.max(warmUntil, Date.now() + (ms || 600));
    if (!warmRaf) warmRaf = requestAnimationFrame(warmLoop);
  }
  var lastPageName = '';
  var reconCounter = 0;
  var lastRebuildAt = 0;   // 重建节流：对账反复要求重建时别把主线程打死
  // 对账：当前页有落点的批注，是否每条都有浮标 DOM？
  // 事件驱动（hashchange / 弹窗 open / 浮标掉线）覆盖不了所有切页方式：
  // SPA 同页 tab、异步渲染、hash 不变的重渲染都不会触发那些事件，
  // 结果就是「加了批注切回来就没了」。对账兜底，缺一条就整批重建。
  function reconcileNeeded() {
    var cur = currentPageName();
    if (cur !== lastPageName) { lastPageName = cur; return true; }
    var list = annotations.filter(function (a) {
      return a.level !== 'global' && a.selector && pageMatch(a);
    });
    for (var i = 0; i < list.length; i++) {
      var a = list[i];
      var el = locate(a);
      if (!el) continue;
      var r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;   // 当前页看不见，不算缺
      var covered = false;
      for (var j = 0; j < badges.length; j++) {
        var ids = (badges[j].getAttribute('data-ids') || '').split(',');
        if (ids.indexOf(a.id) >= 0) { covered = true; break; }
      }
      if (!covered) return true;   // 有落点却没浮标 → 重建
    }
    return false;
  }

  function watchTick() {
    if (scanning || document.hidden) return;
    // 弹窗内部切 tab / 重渲染会把挂在 dialog 里的浮标 DOM 一起删掉。
    // 浮标自己都掉线了，光重排没用，得重建。
    for (var j = 0; j < badges.length; j++) {
      if (!badges[j].isConnected) { renderBadges(); return; }
    }
    // 每 3 轮（~450ms）对账一次，避免每轮都遍历全部批注
    if ((++reconCounter % 3) === 0 && reconcileNeeded() && Date.now() - lastRebuildAt > 800) {
      lastRebuildAt = Date.now();
      renderBadges();
      return;
    }
    if (!badges.length) return;
    for (var i = 0; i < badges.length; i++) {
      var b = badges[i];
      var el = badgeEl(b);
      if (!el) continue;
      var r = el.getBoundingClientRect();
      var p = b.__rect;
      if (!p || Math.abs(p.left - r.left) > 0.5 || Math.abs(p.top - r.top) > 0.5 ||
          Math.abs(p.width - r.width) > 0.5 || Math.abs(p.height - r.height) > 0.5) {
        positionBadges();
        warm(700);          // 位移多半伴随动画，逐帧跟一段
        return;
      }
    }
  }
  function startTracking() {
    setInterval(watchTick, 150);
    document.addEventListener('scroll', function () { positionBadges(); warm(300); }, { passive: true, capture: true });
    window.addEventListener('resize', function () { positionBadges(); warm(300); });
    if (window.ResizeObserver) {
      var ro = new ResizeObserver(function () { positionBadges(); warm(300); });
      try { ro.observe(document.documentElement); if (document.body) ro.observe(document.body); } catch (e) { }
    }
    if (window.MutationObserver && document.body) {
      var mo = new MutationObserver(function () { positionBadges(); });
      try {
        // 只观察节点增删。观察 style/class 会被 place() 自己改的浮标样式反向触发，
        // 浮标一多就形成 MutationObserver → place → 改样式 → MO 的死循环，主线程饿死。
        mo.observe(document.body, { childList: true, subtree: true });
      } catch (e) { }
      // 弹窗开合改的是 open 属性（节点没增删），上面的观察器看不见。
      // 弹窗内容是打开时才渲染的：页面加载时定位不到的批注，这里要重建一次才能补上浮标。
      // 只盯 open，不碰 style/class，避免踩到上面的死循环。
      try {
        var dialogMo = new MutationObserver(function () {
          var anyOpen = !!document.querySelector('dialog[open]');
          if (anyOpen !== lastDialogOpen) {
            lastDialogOpen = anyOpen;
            renderBadges();          // 弹窗一开，把之前定位不到的浮标补建出来
          } else {
            positionBadges();
          }
          warm(500);
        });
        dialogMo.observe(document.documentElement, {
          attributes: true, attributeFilter: ['open'], subtree: true
        });
      } catch (e) { }
    }
  }
  // 同一张卡片/同一区域里的批注合并成一枚浮标，而不是每个 DOM 元素各出一枚
  function clusterAnchor(el) {
    var cur = el;
    for (var depth = 0; depth < 6 && cur && cur !== document.body; depth++) {
      var r = cur.getBoundingClientRect();
      var cv = cur.className;
      var cls = String(cv && cv.baseVal != null ? cv.baseVal : (cv || ''));
      var tag = (cur.tagName || '').toLowerCase();
      var cardish = /card|tile|item|box|panel|product|plaza|idea|stat|ad-|list-row/i.test(cls) ||
        tag === 'article' || tag === 'li';
      if (cardish && r.width >= 80 && r.width <= 700 && r.height >= 36 && r.height <= 420) return cur;
      cur = cur.parentElement;
    }
    return el;
  }
  // 页面识别必须用完整映射，不能只用 PAGES（那是扫描清单，只有 7 页）。
  // 缺页时返回空，pageMatch 会放行全部批注 → 别的页的浮标全冒出来。
  var PAGE_NAMES = {
    '#ideas': '创作中心/模版广场', '#ideas/mine': '我的模版', '#ideas/burst': '爆款模版',
    '#create': '新建创作', '#reuse': '新建创作（做同款）', '#hook': '新建创作（只用开场）',
    '#history': '创作记录', '#tools': '工具库', '#effects': '美摄特效配置', '#plaza': '模版广场',
    '#imports': '导入记录', '#result': '成片结果', '#edit': '编辑成片', '#pack': '视频包装', '#busy': '生成中'
  };
  function currentPageName() {
    var h = location.hash || '#ideas';
    if (PAGE_NAMES[h]) return PAGE_NAMES[h];
    var i = h.indexOf('/');
    if (i > 0 && PAGE_NAMES[h.slice(0, i)]) return PAGE_NAMES[h.slice(0, i)];
    // 再退回扫描清单，兼容带后缀的 hash
    for (var k = 0; k < PAGES.length; k++) {
      if (h === PAGES[k].hash || h.indexOf(PAGES[k].hash + '/') === 0) return PAGES[k].name;
    }
    return '';
  }
  function pageMatch(a) {
    var cur = currentPageName();
    // 批注没记页面（老数据）：不再无条件放行全部页面。
    // 精确选择器若能在当前页找到唯一定位，就只认这一处；否则交给泛选择器页面判定。
    if (!a.page) {
      var precise = (a.selectors || []).filter(function (s) { return selectorScore(s) >= 12; });
      for (var q = 0; q < precise.length; q++) {
        try {
          var found = document.querySelectorAll(precise[q]);
          if (found.length === 1) return true;   // 当前页有唯一落点 → 认
          if (found.length > 1) return false;    // 多个页面都命中 → 不认，避免串页
        } catch (e) {}
      }
      return !cur;   // 当前页都认不出时才放行
    }
    if (!cur) return true;
    if (a.page.indexOf(cur) >= 0 || cur.indexOf(a.page) >= 0) return true;
    var parts = String(a.page).split(/[\/·]/).map(function (x) { return x.trim(); }).filter(Boolean);
    return parts.some(function (p) { return p.indexOf(cur) >= 0 || cur.indexOf(p) >= 0; });
  }

  function renderBadges() {
    if (scanning) return;
    clearBadges();
    buildIdMap();
    // 编号必须和侧栏清单、分享页同一套：在「全部可见元素批注」上分组算 gno（全局），
    // 再筛掉不属于当前页的组。两个坑：
    // 1) 先按当前页过滤再分组 → 组号随页面重排，和分享页对不上；
    // 2) 漏了 !a.mergedInto → 已合并进别的批注的隐藏条目也占组号，编号整体错位。
    var all = annotations.filter(function (a) { return !a.mergedInto && a.level !== 'global' && a.selector; });
    var allGroups = buildGroups(all);
    groups = allGroups.filter(function (g) { return g.items.some(pageMatch); });
    // 多个组的定位选择器可能收敛到同一个元素（如都落到同一个 .btn）：
    // 同一元素只出一个浮标，把条数合并进去，避免浮标被避让逻辑排成一列堆叠
    var merged = [], byEl = [];
    groups.forEach(function (g) {
      var el = null;
      for (var i = 0; i < g.items.length && !el; i++) el = locate(g.items[i]);
      if (!el) return;
      var anchor = clusterAnchor(el);
      var hit = null;
      for (var k = 0; k < byEl.length; k++) { if (byEl[k].el === anchor) { hit = byEl[k]; break; } }
      if (hit) {
        hit.count += g.count;
        hit.ids = hit.ids.concat(g.ids);
        hit.items = hit.items.concat(g.items);
        hit.merged = (hit.merged || 1) + 1;
      } else {
        var rec = { gno: g.gno, page: g.page, count: g.count, ids: g.ids.slice(), items: g.items.slice(), el: anchor };
        byEl.push(rec);
        merged.push(rec);
      }
    });
    merged.forEach(function (g) {
      var b = document.createElement('div');
      b.className = 'annokit-badge' + (g.count > 1 ? ' pill' : '');
      b.setAttribute('data-gno', g.gno);
      b.setAttribute('data-ids', g.ids.join(','));
      b.textContent = g.count > 1 ? (g.gno + '·' + g.count) : g.gno;
      b.title = (g.page ? '[' + g.page + '] ' : '') +
        (g.count > 1 ? (g.count + ' 条规则 · ' + (g.items[0].title || '')) : (g.items[0].title || g.gno));
      b.addEventListener('click', function (ev) {
        ev.stopPropagation();
        ev.preventDefault();
        onBadgeClick(b);
      });
      badgeHost(g.el).appendChild(b);
      badges.push(b);
    });
    positionBadges();
  }
  function onBadgeClick(b) {
    var ids = (b.getAttribute('data-ids') || '').split(',').filter(Boolean);
    if (!ids.length) return;
    if (IS_VIEW) { showPopover(byId[ids[0]]); return; }
    window.parent.postMessage({ type: 'anno:open-group', gno: b.getAttribute('data-gno'), ids: ids }, '*');
  }

  // ---- 详情浮层（仅 view 模式） ----
  function closePopover() {
    if (popoverEl && popoverEl.parentNode) popoverEl.parentNode.removeChild(popoverEl);
    popoverEl = null;
  }
  function showPopover(a) {
    closePopover();
    var el = locate(a);
    var t = ANNO_TYPES[a.type] || { label: a.type, color: '#B8704F' };
    var div = document.createElement('div');
    div.className = 'annokit-popover';
    div.innerHTML =
      '<span class="annokit-pop-close">×</span>' +
      '<div class="annokit-pop-title"></div>' +
      '<span class="annokit-pop-tag"></span>' +
      '<div class="annokit-pop-body"></div>' +
      '<div class="annokit-pop-ref"></div>';
    div.querySelector('.annokit-pop-title').textContent = a.title || '未命名批注';
    var tag = div.querySelector('.annokit-pop-tag');
    tag.textContent = t.label;
    tag.style.background = t.color;
    div.querySelector('.annokit-pop-body').textContent = a.content || '';
    div.querySelector('.annokit-pop-ref').textContent = a.prdRef ? ('来源：' + a.prdRef) : '';
    div.querySelector('.annokit-pop-close').addEventListener('click', closePopover);
    document.body.appendChild(div);
    var r = el ? el.getBoundingClientRect() : { right: 200, top: 100 };
    var pw = 320;
    var x = r.right + 12;
    if (x + pw > window.innerWidth) x = Math.max(8, r.left - pw - 12);
    var y = Math.min(r.top, window.innerHeight - 260);
    div.style.left = x + 'px';
    div.style.top = Math.max(8, y) + 'px';
    popoverEl = div;
  }

  // ---- 选择模式（仅 edit 模式） ----
  //
  // 两段式：先「浏览」（正常点页面、切下钻页、开弹窗），再「开始选择元素」开准星。
  // 控制面板在管理端顶部提示条里，不在 iframe 内部——原型弹窗走 dialog.showModal()，
  // 在浏览器 top layer 上，iframe 里任何浮层都会被它的遮罩压住，点都点不到。
  function startPick() {
    if (IS_VIEW) return;
    if (picking) stopPick();
    multiPick = false;
    picking = true;
    armed = false;                 // 进来先浏览，不拦点击
    window.parent.postMessage({ type: 'anno:pick-ready' }, '*');
    document.addEventListener('keydown', onPickKey, true);
  }

  function armPick() {
    if (!picking) return;
    armed = true;
    document.body.style.cursor = 'crosshair';
    if (!highlightEl) {
      highlightEl = document.createElement('div');
      highlightEl.className = 'annokit-highlight';
      document.body.appendChild(highlightEl);
    }
    document.addEventListener('mousemove', onPickMove, true);
    document.addEventListener('click', onPickClick, true);
  }

  function disarmPick() {
    armed = false;
    document.body.style.cursor = '';
    if (highlightEl && highlightEl.parentNode) highlightEl.parentNode.removeChild(highlightEl);
    highlightEl = null;
    document.removeEventListener('mousemove', onPickMove, true);
    document.removeEventListener('click', onPickClick, true);
  }

  function startMultiPick() {
    if (IS_VIEW) return;
    if (picking) stopPick();
    multiPick = true;
    picking = true;
    armPick();
  }

  function stopPick() {
    picking = false;
    multiPick = false;
    armed = false;
    document.body.style.cursor = '';
    if (highlightEl && highlightEl.parentNode) highlightEl.parentNode.removeChild(highlightEl);
    highlightEl = null;
    document.removeEventListener('mousemove', onPickMove, true);
    document.removeEventListener('click', onPickClick, true);
    document.removeEventListener('keydown', onPickKey, true);
  }

  function onPickMove(ev) {
    if (!picking || !armed || !highlightEl) return;
    var el = ev.target;
    if (!el || el.nodeType !== 1) return;
    if (el.closest && el.closest('.annokit-badge')) { highlightEl.style.width = '0px'; return; }
    var r = el.getBoundingClientRect();
    highlightEl.style.left = r.left + 'px';
    highlightEl.style.top = r.top + 'px';
    highlightEl.style.width = r.width + 'px';
    highlightEl.style.height = r.height + 'px';
  }

  function onPickClick(ev) {
    if (!picking || !armed) return;
    var el = ev.target;
    if (el && el.closest && el.closest('.annokit-badge')) return;  // 浮标不是落点
    ev.preventDefault();
    ev.stopPropagation();
    if (!el || el.nodeType !== 1) return;
    var sels = makeSelectors(el);
    if (multiPick) {
      window.parent.postMessage({
        type: 'anno:multipicked',
        selector: sels[0] || '',
        selectors: sels,
        text: textOf(el)
      }, '*');
      return;
    }
    window.parent.postMessage({
      type: 'anno:picked',
      selector: sels[0] || '',
      selectors: sels,
      text: textOf(el),
      hash: location.hash || ''
    }, '*');
    stopPick();
  }

  // 弹窗里的点击也要能捕获：document 捕获阶段能收到 dialog 内的事件，
  // 但点到 ::backdrop（遮罩本身）时目标就是 dialog，提示一下别当落点。
  function onPickKey(ev) {
    if (ev.key !== 'Escape') return;
    if (armed) {
      disarmPick();
      window.parent.postMessage({ type: 'anno:disarm' }, '*');
      return;
    }
    stopPick();
    window.parent.postMessage({ type: 'anno:cancel' }, '*');
  }

  // ---- 消息处理（edit 模式） ----
  function onMessage(ev) {
    var d = ev.data;
    if (!d || !d.type) return;
    if (d.type === 'anno:load') {
      annotations = d.annotations || [];
      renderBadges();
    }
    if (d.type === 'anno:pick') startPick();
    if (d.type === 'anno:arm') armPick();
    if (d.type === 'anno:disarm') disarmPick();
    if (d.type === 'anno:multipick') startMultiPick();
    if (d.type === 'anno:multipick-end') stopPick();
    if (d.type === 'anno:cancel') stopPick();
    if (d.type === 'anno:highlight') {
      var a = byId[d.id];
      if (a) gotoAnnotation(a);
    }
    if (d.type === 'anno:verify') {
      // 上传新原型后核对：当前批注里有多少条在新 DOM 里找不到落点
      var missing = [];
      (annotations || []).forEach(function (a) {
        if (a.level === 'global' || !a.selector) return;
        if (!locate(a)) missing.push(a.title || a.id);
      });
      window.parent.postMessage({ type: 'anno:verify-result', missing: missing, total: (annotations || []).length }, '*');
    }
    if (d.type === 'anno:scan') {
      window.parent.postMessage({ type: 'anno:scanned', elements: scanElements('') }, '*');
    }
    if (d.type === 'anno:scan-all') {
      scanning = true;
      positionBadges();
      scanAllPages().then(function (elements) {
        scanning = false;
        renderBadges();   // 扫描改动了 hash/弹窗状态，回来后重建浮标
        window.parent.postMessage({ type: 'anno:scanned-all', elements: elements }, '*');
      })['catch'](function (e) {
        scanning = false;
        renderBadges();
        window.parent.postMessage({ type: 'anno:scanned-all', elements: [], error: String(e && e.message || e) }, '*');
      });
    }
  }

  // ---- 状态切换条（仅 view 模式） ----
  var STATE_KEYS = [];
  function renderStateSwitcher() {
    var states = {};
    annotations.forEach(function (a) { if (a.stateKey) states[a.stateKey] = true; });
    STATE_KEYS = Object.keys(states);
    if (!STATE_KEYS.length) return;
    var bar = document.createElement('div');
    bar.className = 'annokit-statebar';
    var allBtn = document.createElement('button');
    allBtn.textContent = '全部';
    allBtn.className = 'active';
    allBtn.onclick = function () { setState(-1); };
    bar.appendChild(allBtn);
    STATE_KEYS.forEach(function (k, i) {
      var btn = document.createElement('button');
      btn.textContent = k;
      btn.onclick = function () { setState(i); };
      bar.appendChild(btn);
    });
    document.body.appendChild(bar);
    var css = '';
    STATE_KEYS.forEach(function (k, i) {
      annotations.forEach(function (a) {
        if (a.stateKey !== k) return;
        (a.hideSelectors || []).forEach(function (sel) {
          if (sel) css += 'body.anno-state-' + i + ' ' + sel + ' { display: none !important; }\n';
        });
      });
    });
    if (css) {
      var st = document.createElement('style');
      st.textContent = css;
      document.head.appendChild(st);
    }
  }
  function setState(i) {
    document.body.className = document.body.className.replace(/anno-state-\d+/g, '').trim();
    if (i >= 0) document.body.classList.add('anno-state-' + i);
    var bar = document.querySelector('.annokit-statebar');
    if (bar) {
      var btns = bar.querySelectorAll('button');
      Array.prototype.forEach.call(btns, function (b, idx) {
        var active = (i === -1 && idx === 0) || (i >= 0 && idx === i + 1);
        b.className = active ? 'active' : '';
      });
    }
  }

  function init() {
    startTracking();
    if (IS_VIEW) {
      renderBadges();
      renderStateSwitcher();
      window.addEventListener('hashchange', function () { renderBadges(); });
      document.addEventListener('click', function (ev) {
        if (popoverEl && !popoverEl.contains(ev.target)) closePopover();
      });
      return;
    }
    window.addEventListener('message', onMessage);
    // 管理端也必须监听切页：hash 变了要重建浮标，否则新页批注不出现、切走再回来就没了
    window.addEventListener('hashchange', function () {
      if (scanning) return;
      // SPA 切页是异步的：hash 变了 DOM 可能还没换完，连补两次
      renderBadges();
      setTimeout(renderBadges, 180);
      setTimeout(renderBadges, 500);
      window.parent.postMessage({ type: 'anno:page', hash: location.hash || '' }, '*');
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
