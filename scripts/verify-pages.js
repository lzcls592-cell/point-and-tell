#!/usr/bin/env node
/**
 * 逐页验收导出稿：每个页面/弹窗的浮标数，以及争议落点的实绑元素。
 *
 *   node scripts/verify-pages.js --url file:///path/export.html
 */
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const WebSocket = require('/Users/syls/.workbuddy/binaries/node/workspace/node_modules/ws');

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const URL = arg('url', '');
const PORT = 9361;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PROFILE = '/tmp/annokit-cdp-pages';
const get = (p) => new Promise((res, rej) => {
  const r = http.get({ host: '127.0.0.1', port: PORT, path: p, timeout: 1000 }, (x) => {
    let d = ''; x.on('data', (c) => (d += c)); x.on('end', () => res(d));
  });
  r.on('error', rej);
  r.on('timeout', () => { r.destroy(); rej(new Error('timeout')); });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PAGES = [
  ['', '模版广场'],
  ['#imports/paid', '导入记录'],
  ['#imports/reference', '爆款模版'],
  ['#result/sample-coast', '我的模版'],
  ['#edit/sample-coast', '成片结果'],
  ['#busy', '新建创作'],
];

(async () => {
  const chrome = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + PROFILE,
    '--hide-scrollbars', '--force-device-scale-factor=1', '--disable-gpu',
    '--no-first-run', '--allow-file-access-from-files', 'about:blank',
  ], { stdio: 'ignore' });
  let ws;
  const cleanup = () => {
    try { ws && ws.close(); } catch (e) {}
    try { chrome.kill('SIGKILL'); } catch (e) {}
  };
  process.on('exit', cleanup);

  try {
    for (let i = 0; i < 40; i++) { try { await get('/json/version'); break; } catch (e) { await sleep(300); } }
    await sleep(400);
    const tab = JSON.parse(await get('/json/list')).find((t) => t.type === 'page');
    ws = new WebSocket(tab.webSocketDebuggerUrl, { perMessageDeflate: false });
    let id = 0; const pend = new Map();
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
    });
    const send = (method, params = {}) => new Promise((res) => {
      const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params }));
    });
    const ev = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.result && r.result.exceptionDetails) return 'ERR:' + JSON.stringify(r.result.exceptionDetails.text);
      return r.result && r.result.result ? r.result.result.value : undefined;
    };
    await new Promise((r) => ws.on('open', r));
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: URL });
    await sleep(6000);

    for (const [hash, name] of PAGES) {
      await ev(`location.hash=${JSON.stringify(hash)};`);
      await sleep(1400);
      const out = await ev(`(function(){
        var f=document.getElementById('proto');var d=f&&f.contentDocument;if(!d)return 'no frame';
        var bs=d.querySelectorAll('.annokit-badge');
        var vis=[].filter.call(bs,function(b){var r=b.getBoundingClientRect();return r.width>0&&r.height>0;});
        var nos=[].map.call(bs,function(b){return (b.textContent||'').trim();}).filter(Boolean);
        return JSON.stringify({n:bs.length,vis:vis.length,nos:nos.slice(0,60)});
      })()`);
      console.log(name + ' ' + hash + ' -> ' + out);
    }

    // 争议落点：B-153 智能推荐选曲 / 三条枚举 / 导入详情视频总数
    const chk = await ev(`(function(){
      var d=document.getElementById('proto').contentDocument;
      function near(sel){
        var e=d.querySelector(sel); if(!e) return 'no-elem';
        var r=e.getBoundingClientRect();
        var hit=[];
        d.querySelectorAll('.annokit-badge').forEach(function(b){
          var q=b.getBoundingClientRect();
          if(Math.abs(q.left-r.right)<60 && Math.abs(q.top+(q.height/2)-(r.top+r.height/2))<40){
            hit.push((b.getAttribute('data-anno')||'')+':'+(b.textContent||'').trim());
          }
        });
        return hit.join(' , ')||'none';
      }
      return JSON.stringify({
        recommendMusic: near('[data-a="recommendMusic"]'),
        admissionLink: near('a.admission-template-link'),
        adMode: near('[data-a="adMode:paid"]')
      });
    })()`);
    console.log('落点核对: ' + chk);
  } catch (e) {
    console.error('失败: ' + e.message);
    process.exitCode = 1;
  } finally {
    cleanup();
    await sleep(200);
    process.exit(process.exitCode || 0);
  }
})();
