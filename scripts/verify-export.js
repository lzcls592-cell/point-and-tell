#!/usr/bin/env node
/**
 * 导出稿验收：浮标数量、全局批注抽屉、可选截图。
 *
 *   node scripts/verify-export.js --url file:///tmp/export.html --shot v2
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('/Users/syls/.workbuddy/binaries/node/workspace/node_modules/ws');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const URL = arg('url', 'file:///tmp/export-v2.html');
const SHOT = arg('shot', '');
const WAIT = parseInt(arg('wait', '6000'), 10);
const PORT = 9336;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PROFILE = '/tmp/annokit-cdp';
const get = (p) => new Promise((res, rej) => {
  const r = http.get({ host: '127.0.0.1', port: PORT, path: p, timeout: 1000 }, (x) => {
    let d = ''; x.on('data', (c) => (d += c)); x.on('end', () => res(d));
  });
  r.on('error', rej); r.on('timeout', () => { r.destroy(); rej(new Error('timeout')); });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const chrome = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + PROFILE,
    '--hide-scrollbars', '--force-device-scale-factor=1', '--disable-gpu',
    '--no-first-run', '--allow-file-access-from-files', 'about:blank'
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
      return r.result && r.result.result ? r.result.result.value : undefined;
    };
    await new Promise((r) => ws.on('open', r));
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: URL });
    await sleep(WAIT);

    const a = await ev(`(function(){
      var d=document.getElementById('global-dock');
      return JSON.stringify({
        badges:(function(){var f=document.getElementById('proto');var d=f&&f.contentDocument;return d?d.querySelectorAll('.annokit-badge').length:-1})(),
        dock:!!d,
        label:(document.getElementById('gd-toggle')||{}).textContent||'',
        total:(window.__ANNO_DATA__||{}).numbered?window.__ANNO_DATA__.numbered.length:0,
        global:(window.__ANNO_DATA__||{}).global?window.__ANNO_DATA__.global.length:0
      });
    })()`);
    console.log('初始: ' + a);

    const b = await ev(`(function(){
      var btn=document.getElementById('gd-toggle');if(!btn)return 'no dock';
      btn.click();
      return JSON.stringify({
        open:document.getElementById('global-dock').classList.contains('open'),
        items:document.querySelectorAll('#gd-body .gd-item').length
      });
    })()`);
    console.log('展开: ' + b);

    if (SHOT) {
      fs.mkdirSync(path.join(ROOT, '.shots'), { recursive: true });
      const r = await send('Page.captureScreenshot', { format: 'png' });
      const f = path.join(ROOT, '.shots', SHOT + '.png');
      fs.writeFileSync(f, Buffer.from(r.result.data, 'base64'));
      console.log('截图: ' + f);
    }
  } catch (e) {
    console.error('失败: ' + e.message);
    process.exitCode = 1;
  } finally {
    cleanup();
    await sleep(200);
    process.exit(process.exitCode || 0);
  }
})();
