#!/usr/bin/env node
/**
 * 分批全量归位：长条目列表拆成多批调 /ai/align-all，最后合并写回 annotations.json。
 * 单次条目过多时，模型无法遵守「同一元素不超过 3 条」的约束。
 *
 *   node scripts/align-prd-batches.js --project b2aeb0f8 --batch 100 --model flash
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const PROJECT = arg('project', 'b2aeb0f8');
const BATCH = parseInt(arg('batch', '100'), 10);
const MODEL = arg('model', 'flash');
const ELEMENTS = arg('elements', '/tmp/annokit-elements.json');

function request(method, pathname, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const req = http.request({
      host: '127.0.0.1', port: 8787, path: pathname, method,
      headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}
    }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => {
        try { resolve(JSON.parse(d)); } catch (e) { reject(new Error(d.slice(0, 300))); }
      });
    });
    req.on('error', reject);
    req.setTimeout(600000, () => req.destroy(new Error('超时')));
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  const dir = path.join(ROOT, 'data/projects', PROJECT);
  const items = JSON.parse(fs.readFileSync(path.join(dir, 'prd.items.json'), 'utf8'));
  const elements = JSON.parse(fs.readFileSync(ELEMENTS, 'utf8'));
  const base = '/api/projects/' + PROJECT;
  console.log('条目 ' + items.length + ' 个，每批 ' + BATCH + ' 条，共 ' +
    Math.ceil(items.length / BATCH) + ' 批');

  const all = [];
  for (let i = 0; i < items.length; i += BATCH) {
    const chunk = items.slice(i, i + BATCH);
    const n = Math.floor(i / BATCH) + 1;
    const total = Math.ceil(items.length / BATCH);
    try {
      const r = await request('POST', base + '/ai/align-all', {
        items: chunk, elements, model: MODEL
      });
      if (r.error) throw new Error(r.error);
      all.push(...r.annotations);
      console.log('[' + n + '/' + total + '] 归位 ' + r.total + ' 条 (元素 ' +
        r.element + ' / 全局 ' + r.global + ')');
    } catch (e) {
      console.error('[' + n + '/' + total + '] 失败: ' + e.message);
      process.exit(1);
    }
  }

  const saved = await request('PUT', base + '/annotations', { annotations: all });
  if (!saved.ok) throw new Error('写回失败: ' + JSON.stringify(saved));
  const el = all.filter((x) => x.level === 'element');
  const gl = all.length - el.length;
  const c = {};
  el.forEach((x) => { c[x.selector] = (c[x.selector] || 0) + 1; });
  const vals = Object.values(c);
  console.log('写回 ' + all.length + ' 条 | 元素级 ' + el.length + ' | 全局 ' + gl +
    ' (' + Math.round(100 * gl / all.length) + '%)');
  console.log('落点 ' + vals.length + ' 个 | 单元素最多 ' + Math.max(...vals) +
    ' 条 | 超 3 条 ' + vals.filter((v) => v > 3).length + ' 个');
})();
