// 批注绑定引擎 —— prompts/bind.md 的可执行一侧
//
// 规则正文给模型看，前置 JSON 配置给这里读。改 bind.md 即改绑定行为，
// 两边共用同一套层级阈值，不允许代码里另写一份魔法数字。
//
// 对外只暴露六个方法：
//   loadSkill(projectId)                  读规则（含项目级覆盖、mtime 热更新）
//   renderProse(skill, vars)              生成注入给模型的规则正文
//   dropAcceptance(annos, skill)          丢掉验收类条目
//   bindBySkill(annos, elements, skill)   校验 / 直接绑定 / 兜底转全局 / 聚集度封顶
//   mergeSameContext(annos, skill)        同元素同章节的规则合成一条
//   finalizeGuards(annos, skill)          最后一道闸：章节总述不占位、一条规则只挂一处、无表现不硬找控件

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const PROMPTS_DIR = path.join(ROOT, 'prompts');
const cache = {};

// ---------- 读取规则文件 ----------

function skillPath(projectId) {
  const candidates = [];
  if (projectId) candidates.push(path.join(PROMPTS_DIR, 'projects', projectId, 'bind.md'));
  candidates.push(path.join(PROMPTS_DIR, 'bind.md'));
  for (let i = 0; i < candidates.length; i++) {
    if (fs.existsSync(candidates[i])) return candidates[i];
  }
  throw new Error('规则文件缺失：prompts/bind.md');
}

function parseSkill(text) {
  const m = String(text).match(/^\uFEFF?---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?/);
  let meta = {};
  let prose = text;
  if (m) {
    try { meta = JSON.parse(m[1]); } catch (e) { throw new Error('bind.md 前置配置不是合法 JSON：' + e.message); }
    prose = text.slice(m[0].length);
  }
  return { meta, prose };
}

function loadSkill(projectId) {
  const file = skillPath(projectId);
  const mtime = fs.statSync(file).mtimeMs;
  let hit = cache[file];
  if (!hit || hit.mtime !== mtime) {
    const parsed = parseSkill(fs.readFileSync(file, 'utf8'));
    hit = {
      mtime,
      file,
      meta: parsed.meta,
      prose: parsed.prose,
      hash: crypto.createHash('md5').update(parsed.meta.version + '|' + parsed.prose).digest('hex').slice(0, 10)
    };
    cache[file] = hit;
  }
  return hit;
}

function renderProse(skill, vars) {
  let text = skill.prose;
  const v = vars || {};
  Object.keys(v).forEach(function (k) {
    text = text.split('{{' + k + '}}').join(String(v[k] == null ? '' : v[k]));
  });
  return text.trim();
}

// ---------- 文本相似度 ----------

function normText(str) {
  return String(str || '').replace(/[\s*|`>#_—、，。；：（）()\-\/]/g, '').toLowerCase();
}

function bigramSet(str) {
  const s = normText(str);
  const out = new Set();
  if (s.length < 2) { if (s) out.add(s); return out; }
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  a.forEach(function (x) { if (b.has(x)) inter++; });
  return inter / (a.size + b.size - inter);
}

// 覆盖率：a 有多少落在 b 里（非对称，比 Jaccard 宽容）
function coverage(a, b) {
  if (!a.size) return 0;
  let hit = 0;
  a.forEach(function (x) { if (b.has(x)) hit++; });
  return hit / a.size;
}

// 单个关键词与元素文字的匹配度
function kwScore(kw, elText) {
  const k = normText(kw);
  if (!k || !elText) return 0;
  if (k === elText) return 1;
  if (elText.indexOf(k) >= 0) return 0.8 + 0.2 * (k.length / elText.length);
  if (k.indexOf(elText) >= 0 && elText.length >= 2) return 0.8 + 0.2 * (elText.length / k.length);
  return jaccard(bigramSet(k), bigramSet(elText));
}

// 章节归组键：2.5.4.1 → 2.5（depth=2）
function chapterKey(ref, depth) {
  const head = String(ref || '').split('/')[0].trim();
  const parts = head.split('.').filter(Boolean);
  return parts.slice(0, depth || 2).join('.') || head;
}

// 元素是否是布局容器（排版的壳子，不是落点）
function isContainer(el, cfg) {
  const c = cfg || {};
  const minKids = c.minKids == null ? 3 : c.minKids;
  const minArea = c.minArea == null ? 20000 : c.minArea;
  const own = normText(el.own || '');
  const kids = el.kids == null ? 0 : el.kids;
  const area = el.area == null ? 0 : el.area;
  const tag = String(el.tag || '').toLowerCase();
  if (tag === 'body' || tag === 'main') return true;
  return !own && kids >= minKids && area >= minArea;
}

// 一条批注对某个元素的匹配度，含上下文加成
function scoreAnno(anno, el, skill) {
  const elText = normText((el.text || '') + ' ' + (el.placeholder || ''));
  const own = normText(el.own || '');
  let best = 0;

  (anno.keywords || []).forEach(function (k) {
    const s = kwScore(k, elText);
    if (s > best) best = s;
  });
  if (!best && anno.title) best = kwScore(anno.title, elText) * 0.85;

  // 语义层：元素自身的短文字被规则正文提到（「保存」出现在「点击保存后…」里）
  const ruleText = normText(anno.rule || '');
  const anchor = own || elText;
  if (ruleText && anchor && anchor.length >= 2 && anchor.length <= 8 && ruleText.indexOf(anchor) >= 0) {
    best = Math.max(best, 0.62);
  }
  // 语义层：标题与元素文字的大致对应
  if (anno.title && elText) {
    const cov = coverage(bigramSet(anno.title), bigramSet(elText));
    if (cov > 0.5) best = Math.max(best, 0.5 + 0.2 * cov);
  }

  // 上下文加成：同页 +0.04，同章节 +0.05
  let boost = 0;
  if (anno.page && el.page && anno.page === el.page) boost += 0.04;
  if (anno.prdRef && el.section && chapterKey(anno.prdRef, 2) === chapterKey(el.section, 2)) boost += 0.05;

  return Math.min(1, best + boost);
}

function tierOf(score, tiers) {
  if (score >= tiers.direct) return 'direct';
  if (score >= tiers.context) return 'context';
  if (score >= tiers.semantic) return 'semantic';
  return 'global';
}

// 模型在 reason 里用『』「」引用了元素文字，说明它确实核对了这个元素。
// 关键词不重合时，这条是「语义绑定」的唯一硬证据，不该被分数一刀切掉。
function quotedHitsElement(anno, elText) {
  const reason = String(anno.reason || '');
  const found = reason.match(/[『「“"]([^』」”"]{2,20})[』」”"]/g) || [];
  return found.some(function (q) {
    const core = normText(q.replace(/[『』「」“”"]/g, ''));
    return core.length >= 2 && elText.indexOf(core) >= 0;
  });
}

function hitsGlobalHint(anno, hints) {
  const text = String(anno.title || '') + ' ' + String(anno.rule || '');
  return (hints || []).some(function (h) { return h && text.indexOf(h) >= 0; });
}

// ---------- 阶段一：丢掉验收类 ----------

function dropAcceptance(annos, skill) {
  const cfg = (skill.meta.drop) || {};
  const refs = cfg.refIncludes || [];
  const titles = cfg.titles || [];
  const bodies = cfg.bodyIncludes || [];
  const kept = [];
  const dropped = [];
  annos.forEach(function (a) {
    const ref = String(a.prdRef || '');
    const title = String(a.title || '');
    const rule = String(a.rule || '');
    const reason = String(a.reason || '');
    const hitRef = refs.some(function (r) { return r && ref.indexOf(r) >= 0; });
    const hitTitle = titles.some(function (t) { return t && title.indexOf(t) >= 0; });
    // 正文主体讲验收（标题里只是顺带提一句的不算）
    const hitBody = bodies.some(function (b) { return b && rule.indexOf(b) >= 0; });
    // 模型按约定标了「验收类，不批注」的，直接剔除
    const hitMark = reason.indexOf('验收类') >= 0 && reason.indexOf('不批注') >= 0;
    if (hitRef || hitTitle || hitBody || hitMark) { dropped.push(a); return; }
    kept.push(a);
  });
  return { annos: kept, dropped: dropped.length };
}

// ---------- 阶段二：校验 / 直接绑定 / 兜底 / 封顶 ----------

function indexElements(elements) {
  const bySel = {};
  (elements || []).forEach(function (el) {
    const sels = (el.selectors && el.selectors.length) ? el.selectors : [el.selector];
    sels.forEach(function (x) {
      if (!x) return;
      (bySel[x] = bySel[x] || []).push(el);
    });
  });
  return bySel;
}

function pickCandidates(anno, bySel) {
  const cands = bySel[anno.selector];
  if (!cands || !cands.length) return null;
  const samePage = cands.filter(function (el) {
    return !anno.page || !el.page || el.page === anno.page;
  });
  return samePage.length ? samePage : cands;
}

// 全局批注里「字面就能对上」的，提升为元素绑定
// 但内容属于埋点/接口/算法这类明显全局含义时，不提升——字面对上也不代表该挂浮标
// 关键词（或标题）原样长在元素文字里 —— 这是提升的唯一硬证据。
// 泛词（2 个字且不具体）不算，必须够长、够具体。
function substringEvidence(anno, elText) {
  const cands = [];
  (anno.keywords || []).forEach(function (k) {
    const core = normText(k);
    if (!core) return;
    if (elText.indexOf(core) >= 0) cands.push({ word: k, len: core.length });
  });
  const t = normText(anno.title || '');
  if (t && t.length >= 3 && elText.indexOf(t) >= 0) cands.push({ word: anno.title, len: t.length });
  if (quotedHitsElement(anno, elText)) cands.push({ word: '(reason 引用)', len: 3 });
  // 去掉太短的泛词：2 字以内只有落在很短的说明文字上才算数
  const keep = cands.filter(function (c) {
    return c.len >= 3 || (c.len === 2 && elText.length <= 24);
  });
  keep.sort(function (a, b) { return b.len - a.len; });
  return keep[0] || null;
}

// 全局批注的提升：从「只认完全一致」放宽到「关键词原样长在元素文字里 + 分数过语义线」
function findDirectCandidate(anno, elements, skill) {
  const cfg = skill.meta.promote || {};
  const min = cfg.minScore == null ? 0.7 : cfg.minScore;
  if (hitsGlobalHint(anno, skill.meta.globalHints)) return null;
  const scored = [];
  (elements || []).forEach(function (el) {
    if (isContainer(el, skill.meta.container)) return;
    const elText = normText((el.text || '') + ' ' + (el.placeholder || ''));
    const ev = substringEvidence(anno, elText);
    if (!ev) return;
    const sc = scoreAnno(anno, el, skill);
    if (sc < min) return;
    scored.push({ el: el, score: sc, evidence: ev });
  });
  if (!scored.length) return null;
  // 候选越多越要小心：同分时短文字优先（说明小字比大块容器更精确），再优先弹窗内
  scored.sort(function (a, b) {
    if (Math.abs(b.score - a.score) > 0.08) return b.score - a.score;
    const la = normText(a.el.text || '').length;
    const lb = normText(b.el.text || '').length;
    if (la !== lb) return la - lb;
    return (b.el.dialog ? 1 : 0) - (a.el.dialog ? 1 : 0);
  });
  const top = scored[0];
  // 同一段文字在多个页面都长一样时，不猜，留全局
  const rivals = scored.filter(function (s) {
    return s !== top && Math.abs(s.score - top.score) <= 0.02 &&
      (s.el.page || '') !== (top.el.page || '') &&
      normText(s.el.text || '') === normText(top.el.text || '');
  });
  if (rivals.length) return null;
  return { el: top.el, score: top.score, evidence: top.evidence, candidates: scored.length };
}

// 提升不了的时候，也要报一个真实的最高分，让评审知道「差多少」而不是一句「匹配度 0%」
function probeBestScore(anno, elements, skill) {
  let best = 0;
  let where = '';
  (elements || []).forEach(function (el) {
    if (isContainer(el, skill.meta.container)) return;
    const sc = scoreAnno(anno, el, skill);
    if (sc > best) { best = sc; where = (el.tag || '') + ' ' + String(el.text || '').slice(0, 18); }
  });
  return { score: best, where: where };
}

function bindBySkill(annos, elements, skill) {
  const tiers = skill.meta.tiers || { direct: 0.95, context: 0.7, semantic: 0.45 };
  const hints = skill.meta.globalHints || [];
  const maxPer = (skill.meta.concurrency && skill.meta.concurrency.maxPerElement) || 3;
  const bySel = indexElements(elements);
  const stats = { verified: 0, downgraded: 0, promoted: 0, weak: 0, cutoff: 0 };
  const out = [];

  annos.forEach(function (a) {
    if (a.mergedInto) { out.push(a); return; }
    if (a.type === 'table') { out.push(a); return; }

    // 已经是元素级：用同一套阈值复核
    if (a.level === 'element' && a.selector) {
      const cands = pickCandidates(a, bySel);
      if (!cands) {
        // selector 在扫描结果里找不到（换页/改版），退回全局，别留悬空浮标
        a.level = 'global'; a.page = ''; a.selector = ''; a.selectors = [];
        a.bindTier = 'global';
        a.needsReview = true;
        a.reason = (a.reason ? a.reason + '；' : '') + '落点元素已不存在，转全局待人工归位';
        stats.downgraded++;
        out.push(a);
        return;
      }
      // 落点是布局容器（排版的壳子）→ 直接退回全局，绑上去等于没绑
      const container = cands.find(function (el) { return isContainer(el, skill.meta.container); });
      if (container) {
        a.level = 'global'; a.page = ''; a.selector = ''; a.selectors = [];
        a.bindTier = 'global';
        a.downgraded = true;
        a.needsReview = true;
        a.reason = (a.reason ? a.reason + '；' : '') + '落点是布局容器，转全局';
        stats.downgraded++;
        stats.containerDropped = (stats.containerDropped || 0) + 1;
        out.push(a);
        return;
      }

      let score = 0;
      let bestText = '';
      cands.forEach(function (el) {
        const sc = scoreAnno(a, el, skill);
        if (sc > score) { score = sc; bestText = normText((el.text || '') + ' ' + (el.placeholder || '')); }
      });
      const tier = tierOf(score, tiers);
      const selfProven = quotedHitsElement(a, bestText);
      stats.verified++;

      // 模型自证核对过该元素（reason 里点名了元素文字）→ 按语义绑定保留，只标低置信
      if (tier === 'global' && selfProven && !hitsGlobalHint(a, hints)) {
        a.bindTier = 'semantic';
        a.bindScore = Math.round(score * 100);
        a.weakBind = true;
        a.reason = (a.reason ? a.reason + '；' : '') + '语义绑定，已核对元素文字';
        stats.weak++;
        out.push(a);
        return;
      }

      if (tier === 'global' || (tier === 'semantic' && hitsGlobalHint(a, hints))) {
        a.level = 'global'; a.page = ''; a.selector = ''; a.selectors = [];
        a.bindTier = 'global';
        a.bindScore = Math.round(score * 100);
        a.downgraded = true;
        a.needsReview = true;
        a.reason = (a.reason ? a.reason + '；' : '') +
          (tier === 'global'
            ? '匹配度 ' + Math.round(score * 100) + '% 低于语义线，转全局'
            : '内容属全局含义，不绑元素');
        stats.downgraded++;
        out.push(a);
        return;
      }
      a.bindTier = tier;
      a.bindScore = Math.round(score * 100);
      if (tier === 'semantic') { a.weakBind = true; stats.weak++; }
      out.push(a);
      return;
    }

    // 全局批注：只有字面完全命中才提升，避免猜错
    if (skill.meta.promote && skill.meta.promote.enabled) {
      const hit = findDirectCandidate(a, elements, skill);
      if (hit) {
        a.level = 'element';
        a.page = hit.el.page || '';
        a.selector = hit.el.selector || '';
        a.selectors = hit.el.selectors || [hit.el.selector];
        a.bindTier = hit.score >= (skill.meta.tiers || {}).direct ? 'direct' : 'context';
        a.bindScore = Math.round(hit.score * 100);
        a.promoted = true;
        a.reason = (a.reason ? a.reason + '；' : '') +
          '『' + hit.evidence.word + '』原样出现在该元素文字里，提升为元素批注';
        stats.promoted++;
      } else {
        // 提升不了也要说人话：给人工归位留下真实依据，不要再写「匹配度 0%」
        const probe = probeBestScore(a, elements, skill);
        a.downgradeScore = Math.round(probe.score * 100);
        a.downgradeWhy = hitsGlobalHint(a, hints)
          ? '内容属全局口径（算法/接口/埋点一类），不绑元素'
          : (a.downgradeWhy || ('最接近的元素是「' + probe.where + '」，差距太大，已留在全局'));
      }
    }
    out.push(a);
  });

  // 聚集度封顶：同一元素超过上限，多的并进保留项，不往下扔
  //
  // 早先这里是「超出 maxPer 的降级成全局」，结果是：规则明明已经绑到了元素上，
  // 评审却在全局区看到它，还带着一句「匹配度 0%」。多出来的规则不是没找到落点，
  // 是同一个落点上的第 4 条——合并才对，扔全局等于骗人。
  capPerElement(out, skill);

  return { annos: out, stats: stats };
}

// 同一落点超过上限时的合并（抽出来，离线重放也用同一段逻辑）
function capPerElement(annos, skill) {
  const maxPer = (skill.meta.concurrency && skill.meta.concurrency.maxPerElement) || 3;
  const capParts = (skill.meta.merge && skill.meta.merge.maxParts) || 6;
  const byEl = {};
  annos.forEach(function (a) {
    if (a.mergedInto || a.type === 'table' || a.level !== 'element') return;
    const key = (a.page || '') + '|' + (a.selector || '');
    (byEl[key] = byEl[key] || []).push(a);
  });
  let merged = 0;
  let overflowed = 0;
  Object.keys(byEl).forEach(function (key) {
    const list = byEl[key];
    if (list.length <= maxPer) return;
    list.sort(function (x, y) { return (y.bindScore || 0) - (x.bindScore || 0); });
    const keeper = list[0];
    list.slice(maxPer).forEach(function (a) {
      const parts = keeper.parts || [{ title: keeper.title || '', rule: keeper.rule || '', prdRef: keeper.prdRef || '', type: keeper.type || '' }];
      if (parts.length >= capParts) {
        // 保留项本身已经是一大坨，再并就成一堵墙了，才放全局
        a.level = 'global'; a.page = ''; a.selector = ''; a.selectors = [];
        a.bindTier = 'global';
        a.downgraded = true;
        a.needsReview = true;
        a.downgradeScore = a.bindScore || 0;
        a.downgradeWhy = '同一落点已合并 ' + parts.length + ' 条，本条放全局';
        a.reason = (a.reason ? a.reason + '；' : '') + a.downgradeWhy;
        overflowed++;
        return;
      }
      parts.push({ title: a.title || '', rule: a.rule || '', prdRef: a.prdRef || '', type: a.type || '' });
      keeper.parts = parts;
      keeper.mergedParts = parts.length;
      keeper.title = (parts[0].title || '') + ' 等 ' + parts.length + ' 条';
      keeper.rule = parts.map(function (p, i) { return (i + 1) + '. ' + (p.rule || ''); }).join('\n');
      keeper.prdRef = keeper.prdRef || a.prdRef || '';
      a.mergedInto = keeper.id;
      a.mergedReason = 'capacity-merge';
      merged++;
    });
  });
  return { merged: merged, overflowed: overflowed };
}

// ---------- 阶段三：同上下文合并 ----------

function mergeSameContext(annos, skill) {
  const cfg = skill.meta.merge || {};
  if (!cfg.enabled) return { annos: annos, merged: 0, groups: 0 };
  const maxParts = cfg.maxParts || 6;
  const maxRuleLen = cfg.maxRuleLen || 120;
  const depth = cfg.chapterDepth || 2;

  const byModule = cfg.byModule !== false;
  const groups = {};
  const order = [];
  annos.forEach(function (a) {
    if (a.mergedInto || a.type === 'table' || a.level !== 'element' || !a.selector) return;
    // 优先按模型给的 module 分组：文档里被段落隔开的同模块规则，靠这一条并到一起。
    // 没有 module 时退回章节号，保证老数据也能合。
    const mod = byModule && a.module ? normText(a.module) : '';
    const key = (a.page || '') + '|' + a.selector + '|' + (mod || chapterKey(a.prdRef, depth));
    if (!groups[key]) { groups[key] = []; order.push(key); }
    groups[key].push(a);
  });

  let mergedCount = 0;
  let groupCount = 0;
  order.forEach(function (key) {
    const list = groups[key];
    if (list.length < 2 || list.length > maxParts) return;
    if (list.some(function (a) { return String(a.rule || '').length > maxRuleLen; })) return;
    if (list.some(function (a) { return a.level !== 'element'; })) return;

    const first = list[0];
    const mergedId = 'm' + crypto.createHash('md5')
      .update(list.map(function (a) { return a.id; }).join('|'))
      .digest('hex').slice(0, 10);

    const parts = list.map(function (a) {
      return { title: a.title || '', rule: a.rule || '', prdRef: a.prdRef || '', type: a.type || '' };
    });
    const merged = {
      id: mergedId,
      level: 'element',
      page: first.page || '',
      selector: first.selector || '',
      selectors: first.selectors || [first.selector],
      type: first.type || 'field',
      title: (first.title || '') + ' 等 ' + list.length + ' 条',
      rule: parts.map(function (p, i) { return (i + 1) + '. ' + p.rule; }).join('\n'),
      review: '',
      prdRef: first.prdRef || '',
      keywords: (function () {
        const set = [];
        list.forEach(function (a) { (a.keywords || []).forEach(function (k) { if (set.indexOf(k) < 0) set.push(k); }); });
        return set.slice(0, 6);
      })(),
      reason: '同元素同章节合并 ' + list.length + ' 条',
      bindTier: first.bindTier || 'context',
      bindScore: first.bindScore,
      module: first.module || '',
      mergedParts: parts.length,
      parts: parts,
      createdAt: first.createdAt || Date.now(),
      updatedAt: Date.now()
    };

    list.forEach(function (a) {
      a.mergedInto = mergedId;
      a.mergedReason = 'same-context';
    });
    annos.push(merged);
    mergedCount += list.length - 1;
    groupCount++;
  });

  return { annos: annos, merged: mergedCount, groups: groupCount };
}

// ---------- 阶段三点五：章节落点兜底 ----------
//
// 一节 PRD 常常只对应界面上**一处**地方：2.2 整节讲「导入表格」，界面上就是弹窗里那行
// 说明小字 + 表头。模型把其中几条判成「纯解析口径」扔进全局，结果同一节的规则一半在
// 浮标上、一半在全局抽屉里，评审读起来是两截。
//
// 收口条件很硬，宁可不收：
//   1. 同一「章节 + module」在元素级**只有一个落点**（有两个就说明这块管着两处，不猜）
//   2. 全局条 rule ≤ maxRuleLen，且不是全局口径（算法/接口/埋点这些命中 globalHints 的）
//   3. 合并后份数不超 maxParts
function mergeLonelyGlobals(annos, skill) {
  const cfg = skill.meta.merge || {};
  if (cfg.chapterFallback === false) return { annos: annos, merged: 0, groups: 0 };
  const maxRuleLen = cfg.maxRuleLen || 120;
  const maxParts = cfg.maxParts || 6;
  const depth = cfg.chapterDepth || 3;
  const hints = skill.meta.globalHints || [];
  const norm = function (s) { return normText(s || ''); };
  const keyOf = function (a, withModule) {
    const ch = chapterKey(a.prdRef, depth);
    if (!ch) return '';
    return withModule && a.module ? ch + '|' + norm(a.module) : ch + '|*';
  };

  // 「章节+module」→ 元素级落点集合
  const landing = {};
  annos.forEach(function (a) {
    if (a.mergedInto || a.type === 'table' || a.level !== 'element' || !a.selector) return;
    const k = keyOf(a, true);
    if (k) (landing[k] = landing[k] || []).push(a);
  });

  let merged = 0;
  annos.forEach(function (a) {
    if (a.mergedInto || a.level !== 'global' || a.type === 'table') return;
    if (String(a.rule || '').length > maxRuleLen) return;
    if (hitsGlobalHint(a, hints)) return;
    // 先按 module 找，找不到再退回整节（模块标签缺失时）
    let targets = landing[keyOf(a, !!a.module)];
    if (!targets) targets = landing[keyOf(a, false)];
    if (!targets || targets.length !== 1) return;
    const keeper = targets[0];
    const parts = keeper.parts || [{ title: keeper.title || '', rule: keeper.rule || '', prdRef: keeper.prdRef || '', type: keeper.type || '' }];
    if (parts.length >= maxParts) return;
    parts.push({ title: a.title || '', rule: a.rule || '', prdRef: a.prdRef || '', type: a.type || '' });
    keeper.parts = parts;
    keeper.mergedParts = parts.length;
    keeper.title = (parts[0].title || '') + ' 等 ' + parts.length + ' 条';
    keeper.rule = parts.map(function (p, i) { return (i + 1) + '. ' + (p.rule || ''); }).join('\n');
    a.mergedInto = keeper.id;
    a.mergedReason = 'chapter-landing';
    a.reason = (a.reason ? a.reason + '；' : '') + '同模块界面上只有这一处落点，并入该批注';
    merged++;
  });
  return { annos: annos, merged: merged, groups: merged ? 1 : 0 };
}

// ---------- 阶段四：最后一道闸 ----------
//
// 三种「看着绑上了、其实没绑对」的情况，统一在落库前收拾掉：
//   1. 章节总述（标题就是章节号，如「2.5 数据底座与查看口径」）——它讲的是一整节，
//      挂到某个 h3 / 按钮上纯属噪音，归全局。
//   2. 同一条规则被挂到多个元素（一节内容复制到三张卡片标签上）——留分最高的那一处，
//      其余删掉，不在别的控件上重复出现同一段话。
//   3. reason 自己承认界面上没表现（「无对应元素」「服务端逻辑」）却仍绑在控件上——归全局。

const SECTION_HEADING_RE = /^\s*\d+(?:\.\d+)+[\s、.．]|^\s*\d+[\s、.．]/;
const NO_VISUAL_RE = /界面无(?:可见)?表现|界面无对应|无对应元素|无该元素|无对应控件|无可用控件|纯服务端|服务端逻辑|不体现在界面/;

function isSectionHeading(a) {
  const t = String(a.title || '').trim();
  if (!t) return false;
  // 「4.4 视频设置」「2.4.3.1 卡片优势标签与描述规则」这种，标题本身就是章节号
  return SECTION_HEADING_RE.test(t);
}

function finalizeGuards(annos, skill) {
  const meta = (skill && skill.meta) || {};
  const cfg = meta.guards || {};
  const onSection = cfg.sectionHeadingToGlobal !== false;
  const onNoVisual = cfg.noVisualToGlobal !== false;
  const onDedupe = cfg.dedupeSameRule !== false;
  const stats = { sectionHeading: 0, noVisual: 0, deduped: 0 };

  annos.forEach(function (a) {
    if (a.mergedInto || a.type === 'table') return;
    if (a.level !== 'element' || !a.selector) return;
    let why = '';
    if (onSection && isSectionHeading(a)) why = '章节总述没有单一落点，归全局';
    else if (onNoVisual && NO_VISUAL_RE.test(String(a.reason || ''))) why = '界面无可见表现，归全局';
    if (!why) return;
    a.level = 'global'; a.page = ''; a.selector = ''; a.selectors = [];
    a.bindTier = 'global';
    a.downgraded = true;
    a.needsReview = true;
    a.reason = (a.reason ? a.reason + '；' : '') + why;
    if (why.indexOf('章节') === 0) stats.sectionHeading++; else stats.noVisual++;
  });

  // 同一段规则文本只留一个落点（跨页不算重复：同名规则在不同页面各有各的落点）
  if (onDedupe) {
    const byRule = {};
    annos.forEach(function (a) {
      if (a.mergedInto || a.type === 'table' || a.level !== 'element' || !a.selector) return;
      const key = (a.page || '') + '||' + normText(a.rule || '').slice(0, 80);
      if (!key || key.length < 4) return;
      (byRule[key] = byRule[key] || []).push(a);
    });
    Object.keys(byRule).forEach(function (k) {
      const list = byRule[k];
      if (list.length < 2) return;
      list.sort(function (x, y) { return (y.bindScore || 0) - (x.bindScore || 0); });
      list.slice(1).forEach(function (a) {
        a.mergedInto = list[0].id;
        a.mergedReason = 'same-rule';
        a.reason = (a.reason ? a.reason + '；' : '') + '同一段规则已挂在 ' + (list[0].selector || '') + '，此处删除';
        stats.deduped++;
      });
    });
  }

  return { annos: annos, stats: stats };
}

module.exports = {
  loadSkill,
  // 供表格行匹配复用的文本工具，避免服务端再写一份
  text: { normText, bigramSet, jaccard, coverage },
  renderProse,
  dropAcceptance,
  bindBySkill,
  capPerElement,
  mergeSameContext,
  mergeLonelyGlobals,
  finalizeGuards,
  // 供测试与报表使用
  _internal: { normText, bigramSet, jaccard, coverage, kwScore, scoreAnno, tierOf, chapterKey, isContainer, hitsGlobalHint, isSectionHeading }
};
