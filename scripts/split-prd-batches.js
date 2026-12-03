#!/usr/bin/env node
/**
 * 分批拆条：长 PRD 按二级标题切块，逐块调 DeepSeek，合并成一份 prd.items.json。
 * 解决单次输出超 max_tokens 被截断的问题。
 *
 *   node scripts/split-prd-batches.js --project b2aeb0f8 --model flash
 *   node scripts/split-prd-batches.js --project b2aeb0f8 --batch-file data/projects/b2aeb0f8/prd.md
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const PROJECT = arg('project', 'b2aeb0f8');
const MODEL_KEY = arg('model', 'flash');
const MAX_CHARS = parseInt(arg('max-chars', '8000'), 10);
const PARTS_DIR = arg('parts', '/tmp/annokit-split-parts');

function loadEnv() {
  const p = path.join(ROOT, '.env'); const env = {};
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
const MODEL = ({ pro: 'deepseek-v4-pro', flash: 'deepseek-flash' })[MODEL_KEY] || 'deepseek-flash';

function call(system, user) {
  return new Promise((resolve, reject) => {
    const payload = {
      model: MODEL,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      temperature: 0.1, max_tokens: 16384, stream: false,
      thinking: { type: 'disabled' }, response_format: { type: 'json_object' }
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
          resolve(j.choices && j.choices[0] && j.choices[0].message ? j.choices[0].message.content : '');
        } catch (e) { reject(new Error('响应解析失败: ' + data.slice(0, 200))); }
      });
    });
    req.on('error', reject);
    req.setTimeout(600000, () => req.destroy(new Error('请求超时')));
    req.write(body); req.end();
  });
}

function subSplit(section, maxChars) {
  if (section.text.length <= maxChars) return [section];
  const lines = section.text.split('\n');
  const subs = []; let title = section.title, buf = [];
  lines.forEach((ln) => {
    if (/^###\s+/.test(ln)) {
      if (buf.length) subs.push({ title, text: buf.join('\n') });
      title = ln.replace(/^###\s+/, '').trim(); buf = [ln];
    } else buf.push(ln);
  });
  if (buf.length) subs.push({ title, text: buf.join('\n') });
  const out = [];
  subs.forEach((sub) => {
    if (sub.text.length <= maxChars) { out.push(sub); return; }
    let rest = sub.text;
    while (rest.length > maxChars) {
      let cut = rest.lastIndexOf('\n\n', maxChars);
      if (cut < maxChars / 2) cut = maxChars;
      out.push({ title: sub.title, text: rest.slice(0, cut) });
      rest = rest.slice(cut);
    }
    if (rest) out.push({ title: sub.title, text: rest });
  });
  return out;
}

function splitBatches(prd, maxChars) {
  const lines = prd.split('\n');
  const secs = []; let title = '', buf = [];
  lines.forEach((ln) => {
    if (/^##\s+/.test(ln)) {
      if (buf.length) secs.push({ title, text: buf.join('\n') });
      title = ln.replace(/^##\s+/, '').trim(); buf = [ln];
    } else buf.push(ln);
  });
  if (buf.length) secs.push({ title, text: buf.join('\n') });
  const pieces = [];
  secs.forEach((s) => subSplit(s, maxChars).forEach((x) => pieces.push(x)));
  const batches = []; let cur = { titles: [], text: '' };
  pieces.forEach((s) => {
    if (cur.text && cur.text.length + s.text.length > maxChars) {
      batches.push(cur); cur = { titles: [], text: '' };
    }
    cur.titles.push(s.title);
    cur.text += (cur.text ? '\n\n' : '') + s.text;
  });
  if (cur.text) batches.push(cur);
  return batches;
}

function parseItems(text) {
  try { return JSON.parse(text).items; } catch (e) {}
  const m = text.match(/\{[\s\S]*"items"[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]).items; } catch (e) {} }
  return null;
}

(async () => {
  if (!KEY) { console.error('未配置 DEEPSEEK_API_KEY'); process.exit(1); }
  const dir = path.join(ROOT, 'data/projects', PROJECT);
  const prd = fs.readFileSync(path.join(dir, 'prd.md'), 'utf8');
  const rawPrompt = fs.readFileSync(path.join(ROOT, 'prompts/split.md'), 'utf8');
  const system = rawPrompt.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
  const batches = splitBatches(prd, MAX_CHARS);
  console.log('PRD ' + prd.length + ' 字，切成 ' + batches.length + ' 批，模型 ' + MODEL);
  fs.mkdirSync(PARTS_DIR, { recursive: true });

  const all = [];
  for (let i = 1; i <= batches.length; i++) {
    const b = batches[i - 1];
    const f = path.join(PARTS_DIR, 'items-' + String(i).padStart(2, '0') + '.json');
    let items;
    if (fs.existsSync(f)) {
      items = JSON.parse(fs.readFileSync(f, 'utf8'));
      console.log('[' + i + '/' + batches.length + '] 缓存 ' + items.length + ' 条');
    } else {
      console.log('[' + i + '/' + batches.length + '] ' + b.titles.join(' / ').slice(0, 60));
      const user =
        '下面是 PRD 的第 ' + i + '/' + batches.length + ' 批（章节：' + b.titles.join('、') + '）。\n' +
        '按 system 提示词拆条。只输出 JSON，不要解释。\n' +
        'ref 用原文已有的 R- / AC- 编号，逐字照抄，不要自拟。\n\n---\n\n' + b.text;
      try {
        const raw = await call(system, user);
        items = parseItems(raw);
        if (!Array.isArray(items) || !items.length) throw new Error('JSON 解析失败或为空');
        fs.writeFileSync(f, JSON.stringify(items, null, 1));
        console.log('  拆出 ' + items.length + ' 条');
      } catch (e) {
        console.error('  失败: ' + e.message); process.exit(1);
      }
    }
    all.push(...items);
  }

  const hash = crypto.createHash('md5').update(system).digest('hex').slice(0, 10);
  fs.writeFileSync(path.join(dir, 'prd.items.json'), JSON.stringify(all, null, 1));
  fs.writeFileSync(path.join(dir, 'prd.items.meta.json'), JSON.stringify({
    promptHash: hash, model: MODEL_KEY, count: all.length, at: Date.now(), batched: true
  }, null, 1));
  console.log('合并 ' + all.length + ' 条 → prd.items.json');
})();
