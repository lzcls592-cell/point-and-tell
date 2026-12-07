/**
 * 原型 HTML 里「带 id 的说明小字」补充进元素池。
 *
 * 背景：浏览器扫描只收交互元素（按钮、tab、卡片、标签），`<p id="admission-upload-hint">
 * 支持 XLSX、XLS、CSV…单批最多300条。</p>` 这种纯文本约束一条都进不了池子，
 * 于是整节「上传限制」规则全被判成「界面无表现」扔进全局。
 *
 * 这些元素在原型里是模板字符串拼出来的，没有 DOM 可扫，但 id 是写死的字面量，
 * `#id` 选择器在运行时必定命中。这里把字面量文本抽出来补进池子。
 */

const CJK = /[\u4e00-\u9fa5]/;

function cleanText(raw) {
  return String(raw || '')
    .replace(/\\n/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// 模板字符串里的三元表达式：'<p id="x">'+(c?'A':'B')+'</p>' → 抽出所有中文片段
function fragments(raw) {
  const out = [];
  // 按引号切，模板里每条文案都是字面量；切完只留纯中文句子
  String(raw).split(/['"]/).forEach(function (piece) {
    const s = cleanText(piece);
    if (!s || s.length < 4) return;
    if (!CJK.test(s)) return;
    if (/[()?+:{}<>]/.test(s)) return;   // 还带着代码符号，说明切错位置了
    if (out.indexOf(s) < 0) out.push(s);
  });
  if (!out.length) {
    const s = cleanText(raw);
    if (s && CJK.test(s) && s.length >= 4 && !/[<>{}]/.test(s)) out.push(s);
  }
  return out;
}

function extractHintElements(html) {
  const out = [];
  const seen = {};
  // 带 id 的 p / small / label / span / div：只在内容没有标签嵌套时才算「一行字」
  const re = /<(p|small|label|span|div)\b([^>]*\bid="([^"]+)"[^>]*)>([\s\S]{0,400}?)<\/\1>/gi;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[1].toLowerCase();
    const id = m[3];
    const raw = m[4];
    if (/<(p|div|span|ul|li|table|section)\b/i.test(raw)) continue; // 有嵌套，是壳子
    const cls = (m[2].match(/class="([^"]*)"/) || [])[1] || '';
    fragments(raw).forEach(function (text) {
      if (text.length > 120) return;
      const key = id + '|' + text.slice(0, 24);
      if (seen[key]) return;
      seen[key] = true;
      out.push({
        tag: tag,
        text: text,
        own: text,
        kids: 0,
        area: 900,              // 一行小字，面积小，不会被判成布局容器
        placeholder: '',
        section: '',
        page: '',
        dialog: '',
        action: '',
        near: '',
        selector: '#' + id,
        selectors: ['#' + id].concat(cls ? [tag + '.' + cls.split(/\s+/)[0]] : []),
        fromHint: true
      });
    });
  }
  return out;
}

module.exports = { extractHintElements, fragments };
