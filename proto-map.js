/**
 * 原型结构地图：把原型里「有哪些区块、每个区块叫什么、里面有什么控件和说明」
 * 静态解析出来，给模型一份先验认识——匹配之前先知道这摊界面是怎么分的。
 *
 * 原型是单文件 SPA，视图靠模板字符串条件渲染，DOM 扫不到未渲染的部分，
 * 但文字全在 HTML 里，所以静态解析反而能看到「分镜素材确认」这种要操作几步才出现的区块。
 *
 * 产出：
 *   {
 *     zones: [{ key, heading, level, sample, tags, selector }],
 *     stats: { zones, headings }
 *   }
 */

const CJK = /[\u4e00-\u9fa5]/;
// 模板字符串的残渣：三元、变量、函数调用、属性访问。这些不是界面文案
const CODE_JUNK = /[$`{}?<>|()=]|\.length|esc |item\.|d\.flow|=>|\\n/;

function clean(s) {
  return String(s || '')
    .replace(/\\n/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/['"`+]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isCopy(s) {
  if (!s || s.length < 3 || s.length > 24) return false;
  if (!CJK.test(s)) return false;
  if (CODE_JUNK.test(s)) return false;
  if (/^[\d\s·.、]+$/.test(s)) return false;
  return true;
}

// 从一段 HTML 里把「区块标题」捞出来
function headingsIn(html) {
  const out = [];
  const re = /<(h[1-4])\b[^>]*>([\s\S]{0,80}?)<\/\1>/gi;
  let m;
  while ((m = re.exec(html))) {
    const t = clean(m[2]);
    if (isCopy(t) && t.length <= 16) out.push({ level: m[1].toLowerCase(), heading: t });
  }
  return out;
}

// 从一段 HTML 里把「控件文字」捞出来：按钮、筛选项、说明小字
function controlsIn(html) {
  const out = [];
  const re = /<(button|label|option|p|small|span)\b[^>]*>([\s\S]{0,80}?)<\/\1>/gi;
  let m;
  while ((m = re.exec(html))) {
    const t = clean(m[2]);
    if (!isCopy(t) || t.length > 16) continue;
    if (out.indexOf(t) < 0) out.push(t);
  }
  // 原型的动作名很能说明这块是干什么的（plazaIntent、mixFlat、createMode…）
  const act = /data-a="([a-zA-Z][\w:.-]{2,24})"/g;
  let a;
  while ((a = act.exec(html))) {
    if (out.length >= 18) break;
    if (out.indexOf(a[1]) < 0) out.push(a[1]);
  }
  return out.slice(0, 14);
}

function extractZones(html) {
  const zones = [];
  const seen = {};
  // 带 class 的 section / div / aside，取到其后的标题与一小段内容做指纹
  const re = /<(section|aside|div)\b[^>]*class="([^"]{2,120})"[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[1].toLowerCase();
    const cls = m[2].split(/\s+/)[0];
    if (!cls || /^(annokit|fx-|sr-)/.test(cls)) continue;
    const chunk = html.slice(m.index, m.index + 3000);
    const hs = headingsIn(chunk);
    if (!hs.length) continue;
    const heading = hs[0].heading;
    const key = cls + '|' + heading;
    if (seen[key]) continue;
    seen[key] = 1;
    zones.push({
      key: key,
      heading: heading,
      level: hs[0].level,
      tags: hs.slice(1, 4).map((h) => h.heading),
      sample: controlsIn(chunk).slice(0, 8),
      selector: '.' + cls,
      tag: tag
    });
  }
  return zones;
}

function buildMap(html) {
  const zones = extractZones(html);
  // 页面级标题（h1）：这是「有哪几摊事」的第一层
  const pages = [];
  const re = /<h1\b[^>]*>([\s\S]{0,80}?)<\/h1>/gi;
  let m;
  while ((m = re.exec(html))) {
    const t = clean(m[1]);
    if (isCopy(t) && t.length <= 16 && pages.indexOf(t) < 0) pages.push(t);
  }
  return { zones: zones, pages: pages, stats: { zones: zones.length, pages: pages.length } };
}

// 给模型看的精简版：同名区块合并，标题 + 里面的控件，去掉纯碎片的行
function renderMapForPrompt(map, limit, pages) {
  const byHeading = {};
  const order = [];
  (map.zones || []).forEach(function (z) {
    const h = z.heading;
    if (!byHeading[h]) { byHeading[h] = { heading: h, sample: [], tags: [] }; order.push(h); }
    (z.sample || []).forEach(function (s) {
      if (byHeading[h].sample.indexOf(s) < 0 && byHeading[h].sample.length < 6) byHeading[h].sample.push(s);
    });
    (z.tags || []).forEach(function (s) {
      if (byHeading[h].tags.indexOf(s) < 0 && byHeading[h].tags.length < 3) byHeading[h].tags.push(s);
    });
  });
  const pg = (pages && pages.length) ? pages : (map.pages || []);
  const head = pg.length
    ? '已知页面：' + pg.slice(0, 14).join(' / ') + '\n\n界面区块（页面内的分块，含要靠操作几步才出现的）：'
    : '界面区块：';
  const body = order.slice(0, limit || 60).map(function (h) {
    const z = byHeading[h];
    return '- ' + h + (z.tags.length ? '（含：' + z.tags.join('、') + '）' : '') +
      (z.sample.length ? '｜控件：' + z.sample.join('、') : '');
  }).join('\n');
  return head + '\n' + body;
}

module.exports = { buildMap, renderMapForPrompt, extractZones };
