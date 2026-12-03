/* ============================================================
   AnnoKit · 克制的微交互
   参考 css-animation-cookbook / micro-interactions-library 的做法：
   - 只动 transform / opacity，compositor-friendly
   - 事件委托，零 npm 依赖，不改业务代码
   - 尊重 prefers-reduced-motion
   ============================================================ */
(function () {
  'use strict';

  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce) return;

  var CLICKABLE = 'button, .tab, .project-item, .filter-btn, .src-btn, .type-opt, .g-chip, .g-item, .g-row';

  /* 点击涟漪：从按下位置扩散，白色半透明，0.55s 自清 */
  document.addEventListener('pointerdown', function (e) {
    var el = e.target.closest && e.target.closest(CLICKABLE);
    if (!el || el.disabled) return;
    var cs = getComputedStyle(el);
    if (cs.position !== 'relative' && cs.position !== 'absolute') return;
    var r = el.getBoundingClientRect();
    var size = Math.max(r.width, r.height) * 2.2;
    var ink = document.createElement('span');
    ink.className = 'ripple-ink';
    ink.style.width = size + 'px';
    ink.style.height = size + 'px';
    ink.style.left = (e.clientX - r.left - size / 2) + 'px';
    ink.style.top = (e.clientY - r.top - size / 2) + 'px';
    ink.style.color = cs.color;
    el.appendChild(ink);
    setTimeout(function () { if (ink.parentNode) ink.parentNode.removeChild(ink); }, 580);
  }, { passive: true });

  /* 成功反馈：在按钮上方撒 3 颗小星，纯 CSS transform/opacity */
  window.annoSparkle = function (el, count) {
    if (!el) return;
    var r = el.getBoundingClientRect();
    var n = count || 3;
    for (var i = 0; i < n; i++) {
      var s = document.createElement('span');
      s.className = 'sparkle';
      s.textContent = i % 2 ? '✦' : '✧';
      s.style.left = (r.left + r.width * (0.25 + i * 0.25)) + 'px';
      s.style.top = (r.top + r.height * 0.4) + 'px';
      s.style.setProperty('--sx', ((i - 1) * 18) + 'px');
      s.style.setProperty('--sy', (-38 - i * 10) + 'px');
      s.style.animationDelay = (i * 45) + 'ms';
      document.body.appendChild(s);
      (function (node) {
        setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 900);
      })(s);
    }
  };

  /* 数字/状态变化轻弹：给元素加一次 pop-once，动画结束自动摘掉 */
  window.annoPop = function (el) {
    if (!el) return;
    el.classList.remove('pop-once');
    void el.offsetWidth;
    el.classList.add('pop-once');
    setTimeout(function () { el.classList.remove('pop-once'); }, 420);
  };

  /* 主题按钮点击时转一下，作为切换反馈 */
  document.addEventListener('click', function (e) {
    var themeBtn = e.target.closest && e.target.closest('#btn-theme');
    if (!themeBtn) return;
    var svg = themeBtn.querySelector('svg');
    if (svg) window.annoPop(svg);
  });

  /* 导出类按钮：给一次轻量成功反馈 */
  document.addEventListener('click', function (e) {
    var out = e.target.closest && e.target.closest('#btn-export-html, #btn-export-print, #btn-export-md, #btn-export-csv');
    if (!out) return;
    window.annoSparkle(out, 2);
  });
})();
