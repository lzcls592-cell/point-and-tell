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
function findDirectCandidate(anno, elements, skill) {
  const min = (skill.meta.promote && skill.meta.promote.minScore) || 0.95;
  if (hitsGlobalHint(anno, skill.meta.globalHints)) return null;
  let bestEl = null;
  let bestScore = 0;
  (elements || []).forEach(function (el) {
    if (isContainer(el, skill.meta.container)) return;
    const s = scoreAnno(anno, el, skill);
    if (s > bestScore) { bestScore = s; bestEl = el; }
  });
  if (!bestEl || bestScore < min) return null;
  return { el: bestEl, score: bestScore };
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
        a.bindTier = 'direct';
        a.bindScore = Math.round(hit.score * 100);
        a.promoted = true;
        a.reason = (a.reason ? a.reason + '；' : '') + '界面有完全对应的元素，已直接绑定';
        stats.promoted++;
      }
    }
    out.push(a);
  });

  // 聚集度封顶：同一元素超过上限，保留分高的，其余退回全局
  const byEl = {};
  out.forEach(function (a) {
    if (a.mergedInto || a.type === 'table' || a.level !== 'element') return;
    const key = (a.page || '') + '|' + (a.selector || '');
    (byEl[key] = byEl[key] || []).push(a);
  });
  Object.keys(byEl).forEach(function (key) {
    const list = byEl[key];
    if (list.length <= maxPer) return;
    list.sort(function (x, y) { return (y.bindScore || 0) - (x.bindScore || 0); });
    list.slice(maxPer).forEach(function (a) {
      a.level = 'global'; a.page = ''; a.selector = ''; a.selectors = [];
      a.bindTier = 'global';
      a.downgraded = true;
      a.needsReview = true;
      a.reason = (a.reason ? a.reason + '；' : '') + '同一元素超过 ' + maxPer + ' 条，转全局';
      stats.cutoff++;
    });
  });

  return { annos: out, stats: stats };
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
  mergeSameContext,
  finalizeGuards,
  // 供测试与报表使用
  _internal: { normText, bigramSet, jaccard, coverage, kwScore, scoreAnno, tierOf, chapterKey, isContainer, hitsGlobalHint, isSectionHeading }
};
