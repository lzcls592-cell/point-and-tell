// 把原型的「新窗口创作页」拦成同一个 iframe 内的 hash 路由。
// 两端共用：管理端 /prototype/frame 与导出稿 srcdoc 都内联这份脚本。
(function () {
  var BACK = 'annokit-popup-back';
  var returnRoute = '';

  function currentReturn() {
    return window.__annokitReturnRoute || returnRoute || 'ideas';
  }

  function addStyle() {
    if (document.getElementById('annokit-popup-style')) return;
    var st = document.createElement('style');
    st.id = 'annokit-popup-style';
    st.textContent =
      '.' + BACK + '{position:fixed;right:18px;bottom:18px;z-index:9999;' +
      'appearance:none;border:0;border-radius:999px;padding:9px 16px;' +
      'background:#8B7FD4;color:#fff;font-family:inherit;font-size:12px;font-weight:800;' +
      'cursor:pointer;box-shadow:0 6px 18px rgba(60,40,80,.28)}' +
      '.' + BACK + ':hover{background:#6F61C4}';
    (document.head || document.documentElement).appendChild(st);
  }

  function ensureBack() {
    addStyle();
    var b = document.querySelector('.' + BACK);
    if (!b) {
      b = document.createElement('button');
      b.type = 'button';
      b.className = BACK;
      b.textContent = '← 返回';
      b.setAttribute('aria-label', '返回上一个页面');
      (document.body || document.documentElement).appendChild(b);
    }
    var to = currentReturn();
    b.textContent = '← 返回' + (to === 'ideas' ? '' : ' ' + to);
    b.style.display = '';
  }

  function goBack() {
    var to = currentReturn();
    try { location.hash = '#' + to; } catch (e) {}
    var b = document.querySelector('.' + BACK);
    if (b) b.style.display = 'none';
  }

  function onDocClick(ev) {
    var t = ev.target;
    if (!t || !t.closest) return;

    // 返回键：吃掉原型自己的全局 click 监听，避免被当成普通按钮处理
    if (t.closest('.' + BACK)) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      goBack();
      return;
    }

    var a = t.closest('a[data-new-creation],a[data-reuse-creation],a[target="_blank"]');
    if (!a) return;
    var href = a.getAttribute('href') || '';
    // 只拦本原型的创作入口，外链仍然照常新开
    if (href.indexOf('new=1') < 0 && !/^#(create|reuse|hook)/.test(href)) return;
    if (href.indexOf('http') === 0 && href.indexOf(location.host) < 0) return;

    ev.preventDefault();
    ev.stopImmediatePropagation();

    var m = href.match(/[?&]from=([^&#]*)/);
    if (m) {
      try { returnRoute = decodeURIComponent(m[1]); } catch (e) { returnRoute = m[1]; }
    }
    window.__annokitReturnRoute = returnRoute || 'ideas';

    var hm = href.match(/#([^#]*)$/);
    var to = hm ? hm[1] : 'create';
    try { location.hash = to.charAt(0) === '#' ? to : '#' + to; } catch (e) {}
    ensureBack();
    setTimeout(ensureBack, 200);
  }

  document.addEventListener('click', onDocClick, true);
})();
