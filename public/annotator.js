(function () {
  'use strict';

  var IS_VIEW = !!window.__ANNO_VIEW__;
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
  var armed = false;         // 准星是否已开启（picking 为真但 armed 为假时= 浏览模式）
  var lastDlgOpen = false;   // 上一次是否检测到弹窗，用于把工具条重新提到 top layer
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
  function locate(a) {
    var list = (a.selectors && a.selectors.length) ? a.selectors : [a.selector];
    for (var i = 0; i < list.length; i++) {
      var el = locateOne(list[i]);
      if (el) return el;
    }
    return null;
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
  function pointOwned(el, x, y) {
    if (!document.elementFromPoint) return true;
    return ownHit(el, document.elementFromPoint(x, y));
  }
  function isElGone(el) {
    var cs = window.getComputedStyle(el);
    return cs.display === 'none' || cs.visibility === 'hidden';
  }
  function positionBadges() {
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
  function watchTick() {
    if (document.hidden || !badges.length) return;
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
      // 弹窗开合改的是 dialog 的 open 属性（节点没增删），上面的观察器看不见。
      // 单独盯 open 属性：工具条在 top layer 的层级要跟着重排。attributeFilter 挡住
      // style/class 就不会再次踩到上面那个死循环。
      try {
        var moOpen = new MutationObserver(function () {
          if (!picking) return;
          var dlgOpen = !!document.querySelector('dialog[open]');
          if (dlgOpen !== lastDlgOpen) { lastDlgOpen = dlgOpen; raisePickbar(); }
        });
        moOpen.observe(document.documentElement, {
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
  function currentPageName() {
    var h = location.hash || '#ideas';
    for (var i = 0; i < PAGES.length; i++) {
      if (h === PAGES[i].hash || h.indexOf(PAGES[i].hash + '/') === 0) return PAGES[i].name;
    }
    return '';
  }
  function pageMatch(a) {
    var cur = currentPageName();
    if (!cur || !a.page) return true;
    if (a.page.indexOf(cur) >= 0 || cur.indexOf(a.page) >= 0) return true;
    var parts = String(a.page).split(/[\/·]/).map(function (x) { return x.trim(); }).filter(Boolean);
    return parts.some(function (p) { return p.indexOf(cur) >= 0 || cur.indexOf(p) >= 0; });
  }

  function renderBadges() {
    clearBadges();
    buildIdMap();
    var list = annotations.filter(function (a) { return a.level !== 'global' && a.selector && pageMatch(a); });
    groups = buildGroups(list);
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
      document.body.appendChild(b);
      badges.push(b);
    });
    positionBadges();
    // 切页面、重渲染可能把工具条连根拔掉，选元素过程中丢了就补回来
    if (picking && !document.querySelector('.annokit-pickbar')) renderPickbar();
    // 弹窗开了/关了：工具条被 dialog 的 top layer 压住，要重新提到最上
    if (picking) {
      var dlgOpen = !!document.querySelector('dialog[open]');
      if (dlgOpen !== lastDlgOpen) { lastDlgOpen = dlgOpen; raisePickbar(); }
    }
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
  // 两段式：先进「浏览」，可以正常切下钻页、打开弹窗；找到位置后再点「开始选择元素」
  // 才开准星。早先一点就开准星，进去之后所有点击都被吃掉，压根到不了下钻页和弹窗。
  function pickbar() {
    var bar = document.querySelector('.annokit-pickbar');
    if (bar) return bar;
    bar = document.createElement('div');
    bar.className = 'annokit-pickbar';
    // 原型弹窗走的是 dialog.showModal()，dialog 和它的 ::backdrop 都在浏览器
    // 的 top layer 里，z-index 再大也压不过。工具条必须自己也进 top layer
    // （Popover API），否则一开导入弹窗就被遮罩盖住，点都点不到。
    if (typeof bar.showPopover === 'function') bar.setAttribute('popover', 'manual');
    // 标题行兼拖拽手柄 + 收起按钮：弹窗一开，右下角这块正好压住要绑的地方，
    // 挡着就点不到，所以必须能挪走、也能缩成一颗胶囊
    bar.innerHTML =
      '<div class="akp-head"><span class="akp-title">绑定元素</span>' +
      '<button type="button" class="akp-fold" title="收起 / 展开">—</button></div>' +
      '<div class="akp-body">' +
      '<div class="akp-step"></div>' +
      '<div class="akp-tip"></div>' +
      '<div class="akp-acts"></div>' +
      '</div>';
    // 工具条自己不能当落点，也不许把点击转给原型。
    // 注意用冒泡阶段：在捕获阶段 stopPropagation 会把自己内部按钮的 click 一起掐掉
    bar.addEventListener('click', function (e) { e.stopPropagation(); });
    bar.addEventListener('mousedown', function (e) { e.stopPropagation(); });
    document.body.appendChild(bar);
    restoreBarPos(bar);
    makeBarDraggable(bar);
    bar.querySelector('.akp-fold').addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      bar.classList.toggle('folded');
      var f = bar.querySelector('.akp-fold');
      f.textContent = bar.classList.contains('folded') ? '+' : '—';
      f.title = bar.classList.contains('folded') ? '展开' : '收起';
    });
    raisePickbar();
    return bar;
  }

  // 把工具条提到 top layer 最上面（弹窗后开的话会被压在下面）
  function raisePickbar() {
    var bar = document.querySelector('.annokit-pickbar');
    if (!bar || typeof bar.showPopover !== 'function') return;
    try {
      if (bar.matches(':popover-open')) bar.hidePopover();
      bar.showPopover();
    } catch (e) { /* 老浏览器没有 popover，退回普通定位 */ }
  }

  // 工具条位置记忆：挪过一次就别每次都回到挡人的地方
  var BAR_POS_KEY = 'annokit.pickbar.pos';
  function saveBarPos(bar) {
    try {
      var r = bar.getBoundingClientRect();
      localStorage.setItem(BAR_POS_KEY, JSON.stringify({
        l: Math.round(r.left), t: Math.round(r.top)
      }));
    } catch (e) {}
  }
  function restoreBarPos(bar) {
    var pos = null;
    try { pos = JSON.parse(localStorage.getItem(BAR_POS_KEY) || 'null'); } catch (e) {}
    if (pos && typeof pos.l === 'number' && typeof pos.t === 'number') {
      bar.style.left = Math.max(4, Math.min(pos.l, window.innerWidth - 60)) + 'px';
      bar.style.top = Math.max(4, Math.min(pos.t, window.innerHeight - 40)) + 'px';
      bar.style.right = 'auto';
      bar.style.bottom = 'auto';
    }
  }
  function makeBarDraggable(bar) {
    var head = bar.querySelector('.akp-head');
    var dragging = false, ox = 0, oy = 0;
    head.addEventListener('mousedown', function (e) {
      if (e.target.closest('.akp-fold')) return;
      dragging = true;
      var r = bar.getBoundingClientRect();
      ox = e.clientX - r.left; oy = e.clientY - r.top;
      bar.style.left = r.left + 'px';
      bar.style.top = r.top + 'px';
      bar.style.right = 'auto';
      bar.style.bottom = 'auto';
      bar.classList.add('dragging');
      e.preventDefault();
    });
    document.addEventListener('mousemove', function (e) {
      if (!dragging) return;
      var l = Math.max(0, Math.min(e.clientX - ox, window.innerWidth - bar.offsetWidth));
      var t = Math.max(0, Math.min(e.clientY - oy, window.innerHeight - bar.offsetHeight));
      bar.style.left = l + 'px';
      bar.style.top = t + 'px';
    }, true);
    document.addEventListener('mouseup', function () {
      if (!dragging) return;
      dragging = false;
      bar.classList.remove('dragging');
      saveBarPos(bar);
    }, true);
  }

  function renderPickbar() {
    if (!picking) {
      var old = document.querySelector('.annokit-pickbar');
      if (old && old.parentNode) old.parentNode.removeChild(old);
      return;
    }
    var bar = pickbar();
    var step = bar.querySelector('.akp-step');
    var tip = bar.querySelector('.akp-tip');
    var acts = bar.querySelector('.akp-acts');
    acts.innerHTML = '';
    if (armed) {
      bar.classList.add('armed');
      step.textContent = '第 2 步 · 点选元素';
      tip.textContent = '鼠标移到目标控件上，点一下即绑。挡着就拖标题挪开';
      addPickBtn(acts, '返回浏览', function () { disarmPick(); });
    } else {
      bar.classList.remove('armed');
      step.textContent = '第 1 步 · 先找位置';
      tip.textContent = '切页面、开弹窗都随你；挡着就拖标题挪开，或点 — 收起';
      addPickBtn(acts, '开始选择元素', function () { armPick(); }, true);
    }
    addPickBtn(acts, '取消', function () {
      stopPick();
      window.parent.postMessage({ type: 'anno:cancel' }, '*');
    });
  }

  function addPickBtn(box, label, fn, primary) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'akp-btn' + (primary ? ' primary' : '');
    b.textContent = label;
    b.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation(); fn();
    });
    box.appendChild(b);
  }

  function startPick() {
    if (IS_VIEW) return;
    if (picking) stopPick();
    multiPick = false;
    picking = true;
    armed = false;              // 进来先是浏览，不拦点击
    renderPickbar();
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
    renderPickbar();
  }

  function disarmPick() {
    armed = false;
    document.body.style.cursor = '';
    if (highlightEl && highlightEl.parentNode) highlightEl.parentNode.removeChild(highlightEl);
    highlightEl = null;
    document.removeEventListener('mousemove', onPickMove, true);
    document.removeEventListener('click', onPickClick, true);
    renderPickbar();
  }

  function startMultiPick() {
    if (IS_VIEW) return;
    if (picking) stopPick();
    multiPick = true;
    picking = true;
    renderPickbar();
    armPick();                  // 多选场景由徽章触发，直接开准星
    multiPick = true;
  }
  function stopPick() {
    picking = false;
    armed = false;
    multiPick = false;
    document.body.style.cursor = '';
    if (highlightEl && highlightEl.parentNode) highlightEl.parentNode.removeChild(highlightEl);
    highlightEl = null;
    document.removeEventListener('mousemove', onPickMove, true);
    document.removeEventListener('click', onPickClick, true);
    document.removeEventListener('keydown', onPickKey, true);
    renderPickbar();
  }
  function onPickMove(ev) {
    if (!picking || !armed || !highlightEl) return;
    var el = ev.target;
    if (!el || el.nodeType !== 1) return;
    if (el.closest && el.closest('.annokit-pickbar')) { highlightEl.style.width = '0px'; return; }
    var r = el.getBoundingClientRect();
    highlightEl.style.left = r.left + 'px';
    highlightEl.style.top = r.top + 'px';
    highlightEl.style.width = r.width + 'px';
    highlightEl.style.height = r.height + 'px';
  }
  function onPickClick(ev) {
    if (!picking || !armed) return;
    var el = ev.target;
    // 工具条上的点击照常走按钮逻辑，别当落点
    if (el && el.closest && el.closest('.annokit-pickbar')) return;
    if (el && el.closest && el.closest('.annokit-badge')) return;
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
  function onPickKey(ev) {
    if (ev.key !== 'Escape') return;
    if (armed) { disarmPick(); return; }   // 先退回浏览，再按一次才退出
    stopPick();
    window.parent.postMessage({ type: multiPick ? 'anno:multipick-end' : 'anno:cancel' }, '*');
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
    if (d.type === 'anno:multipick') startMultiPick();
    if (d.type === 'anno:multipick-end') stopPick();
    if (d.type === 'anno:cancel') stopPick();
    if (d.type === 'anno:highlight') {
      var a = byId[d.id];
      var el = a && locate(a);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    if (d.type === 'anno:scan') {
      window.parent.postMessage({ type: 'anno:scanned', elements: scanElements('') }, '*');
    }
    if (d.type === 'anno:scan-all') {
      scanAllPages().then(function (elements) {
        window.parent.postMessage({ type: 'anno:scanned-all', elements: elements }, '*');
      })['catch'](function (e) {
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
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
