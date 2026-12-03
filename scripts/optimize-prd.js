#!/usr/bin/env node
/**
 * 按「PRD 可批注化优化提示词」分批优化 PRD，输出一份可直接替换的新 Markdown。
 *
 *   node scripts/optimize-prd.js \
 *     --prd data/projects/b2aeb0f8/prd.md \
 *     --prompt PRD可批注化优化提示词.md \
 *     --out ~/Desktop/投流模版复刻PRD-可批注版.md \
 *     --model pro
 *
 * 分批按一级标题切，每批不超过 --max-chars（默认 18000）。
 * 每批结果落盘到 /tmp/annokit-prd-parts/，支持 --limit 试跑与 --from 断点续跑。
 */
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const PRD_FILE = path.resolve(arg('prd', path.join(ROOT, 'data/projects/b2aeb0f8/prd.md')));
const PROMPT_FILE = path.resolve(arg('prompt', path.join(ROOT, 'PRD可批注化优化提示词.md')));
const OUT_FILE = path.resolve(arg('out', path.join(ROOT, 'PRD-可批注版.md')));
const MODEL_KEY = arg('model', 'flash');
const MAX_CHARS = parseInt(arg('max-chars', '9000'), 10);
const LIMIT = parseInt(arg('limit', '0'), 10);
const FROM = parseInt(arg('from', '1'), 10);
const PARTS_DIR = arg('parts', '/tmp/annokit-prd-parts');

function loadEnv() {
  const p = path.join(ROOT, '.env');
  const env = {};
  if (!fs.existsSync(p)) return env;
  fs.readFileSync(p, 'utf8').split('\n').forEach((line) => {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  });
  return env;
}
const ENV = loadEnv();
const KEY = ENV.DEEPSEEK_API_KEY || '';
const BASE = (ENV.DEEPSEEK_BASE || 'https://api.deepseek.com').replace(/\/$/, '');
const MODELS = { pro: 'deepseek-v4-pro', flash: 'deepseek-flash' };
const MODEL = MODELS[MODEL_KEY] || MODELS.flash;

function call(system, user, maxTokens) {
  return new Promise((resolve, reject) => {
    const payload = {
      model: MODEL,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      temperature: 0.1,
      max_tokens: maxTokens || 30000,
      stream: false,
      thinking: { type: 'disabled' }
    };
    const body = JSON.stringify(payload);
    const req = https.request(BASE + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + KEY,
        'Content-Length': Buffer.byteLength(body)
      }
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          if (j.error) return reject(new Error(j.error.message || 'API 错误'));
          const content = j.choices && j.choices[0] && j.choices[0].message
            ? j.choices[0].message.content : '';
          resolve(content);
        } catch (e) { reject(new Error('响应解析失败: ' + data.slice(0, 200))); }
      });
    });
    req.on('error', reject);
    req.setTimeout(600000, () => req.destroy(new Error('请求超时')));
    req.write(body);
    req.end();
  });
}

// 取文件里第一个 ``` 代码块作为提示词正文
function extractPrompt(raw) {
  const m = raw.match(/```\n([\s\S]*?)\n```/);
  return (m ? m[1] : raw).trim();
}

// 只要「二、优化后的 PRD 全文」的正文，去掉围栏与后面的章节
function extractBody(text) {
  let m = text.match(/(?:^|\n)#{0,4}\s*[二2][、.]\s*优化后的\s*PRD\s*全文[^\n]*\n?([\s\S]*)$/);
  if (!m) m = text.match(/优化后的\s*PRD\s*全文[^\n]*\n?([\s\S]*)$/);
  let body = m ? m[1] : text;
  body = body.replace(/^\s*```(?:markdown|md)?\s*\n/, '').replace(/\n```\s*$/, '');
  body = body.replace(/\n#{0,4}\s*[三四5][、.][\s\S]*$/, '');
  return body.trim();
}

// 按二级标题切块（这份 PRD 只有一个 h1），小块合并到 MAX_CHARS
function splitBatches(prd, maxChars) {
  const lines = prd.split('\n');
  const sections = [];
  let title = '', buf = [];
  lines.forEach((ln) => {
    if (/^##\s+/.test(ln)) {
      if (buf.length) sections.push({ title, text: buf.join('\n') });
      title = ln.replace(/^##\s+/, '').trim();
      buf = [ln];
    } else buf.push(ln);
  });
  if (buf.length) sections.push({ title, text: buf.join('\n') });

  const batches = [];
  let cur = { titles: [], text: '' };
  sections.forEach((s) => {
    const add = (cur.text ? '\n\n' : '') + s.text;
    if (cur.text && cur.text.length + add.length > maxChars) {
      batches.push(cur);
      cur = { titles: [], text: '' };
    }
    cur.titles.push(s.title);
    cur.text += (cur.text && cur.text !== '' ? '\n\n' : '') + s.text;
  });
  if (cur.text) batches.push(cur);
  return batches;
}

(async () => {
  if (!KEY) { console.error('未配置 DEEPSEEK_API_KEY'); process.exit(1); }
  const prompt = extractPrompt(fs.readFileSync(PROMPT_FILE, 'utf8'));
  const prd = fs.readFileSync(PRD_FILE, 'utf8');
  const batches = splitBatches(prd, MAX_CHARS);
  console.log('PRD ' + prd.length + ' 字，切成 ' + batches.length + ' 批，模型 ' + MODEL);

  fs.mkdirSync(PARTS_DIR, { recursive: true });
  const total = LIMIT ? Math.min(LIMIT, batches.length) : batches.length;

  for (let i = FROM; i <= total; i++) {
    const b = batches[i - 1];
    const partFile = path.join(PARTS_DIR, 'part-' + String(i).padStart(2, '0') + '.md');
    if (fs.existsSync(partFile) && fs.statSync(partFile).size > 200) {
      console.log('[' + i + '/' + total + '] 已有缓存，跳过');
      continue;
    }
    console.log('[' + i + '/' + total + '] ' + b.titles.join(' / ') + ' (' + b.text.length + ' 字)');
    const user =
      '下面是这份 PRD 的第 ' + i + '/' + total + ' 批，章节：' + b.titles.join('、') + '。\n' +
      '请严格按 system 提示词改造这一批。只输出提示词里「二、优化后的 PRD 全文」的正文，' +
      '不要输出改动清单、自检、说明或其他章节。\n' +
      '编号按各章节原文编号生成（如 R-2.5.10-03），各批次之间不会重号。\n\n' +
      '硬性要求（违反任何一条即失败）：\n' +
      '- 所有标题（# / ## / ### / ####）一字不改地保留，一个都不许删，数量不许减少\n' +
      '- 表格行数只增不减：含「；」「否则」「若…则」「→」的单元格必须拆成多行，一行一条规则\n' +
      '- 原文每个段落、每个数字、每个链接都必须保留，不许压缩、不许摘要、不许省略\n' +
      '- 图片下方必须补图注；真未决项标 [待定]\n' +
      '- 本批结尾必须与原批结尾内容一致，不要在半句话处截断\n\n' +
      '---\n\n' + b.text;
    try {
      const raw = await call(prompt, user, 32000);
      const body = extractBody(raw);
      if (body.length < 200) throw new Error('输出过短 (' + body.length + ' 字)，可能被截断');
      fs.writeFileSync(partFile, body);
      console.log('  完成 ' + body.length + ' 字 → ' + partFile);
    } catch (e) {
      console.error('  失败: ' + e.message);
      process.exit(1);
    }
  }

  const merged = [];
  for (let i = 1; i <= total; i++) {
    const f = path.join(PARTS_DIR, 'part-' + String(i).padStart(2, '0') + '.md');
    if (!fs.existsSync(f)) { console.error('缺少第 ' + i + ' 批，无法合并'); process.exit(1); }
    merged.push(fs.readFileSync(f, 'utf8').trim());
  }
  const header = '# 投流模版复刻 PRD（可批注优化版）\n\n' +
    '> 由 `PRD可批注化优化提示词.md` 改造，原文措辞保留，按章节补 R-/AC- 编号、拆行、标记真未决。\n\n';
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, header + merged.join('\n\n') + '\n');
  console.log('已合并 ' + total + ' 批 → ' + OUT_FILE + ' (' + fs.statSync(OUT_FILE).size + ' B)');
})();
