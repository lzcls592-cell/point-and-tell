/**
 * 扫描原型元素并落盘，供不带浏览器的脚本直接调用 /ai/align-all。
 *
 *   node scripts/scan-elements.js                      # 扫第一个项目，写 /tmp/annokit-elements.json
 *   node scripts/scan-elements.js --project b2aeb0f8   # 指定项目
 *   node scripts/scan-elements.js --out ./els.json     # 指定输出
 *
 * 复用固定 Chrome profile /tmp/annokit-cdp，不新建目录；退出前 kill 进程。
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const WebSocket = require('/Users/syls/.workbuddy/binaries/node/workspace/node_modules/ws');

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 9368;
const PROFILE = '/tmp/annokit-cdp';
const BASE = 'http://127.0.0.1:8787/';

const argv = process.argv.slice(2);
const arg = (k, dflt) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const OUT = arg('out', '/tmp/annokit-elements.json');
const PROJECT = arg('project', '');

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
    '--no-sandbox', '--no-first-run', '--no-default-browser-check', 'about:blank'
  ], { stdio: 'ignore' });

  let ws;
  const cleanup = () => { try { ws && ws.close(); } catch (e) {} try { chrome.kill('SIGKILL'); } catch (e) {} };
  process.on('exit', cleanup);

  try {
    for (let i = 0; i < 40; i++) { try { await get('/json/version'); break; } catch (e) { await sleep(300); } }
    await sleep(400);
    const tabs = JSON.parse(await get('/json/list'));
    const tab = tabs.find((t) => t.type === 'page');
    if (!tab) throw new Error('没有可用的页面');

    ws = new WebSocket(tab.webSocketDebuggerUrl, { perMessageDeflate: false });
    let id = 0;
    const pend = new Map();
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
    });
    const send = (method, params = {}) => new Promise((res) => {
      const i = ++id; pend.set(i, res);
      ws.send(JSON.stringify({ id: i, method, params }));
    });
    const ev = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      return r.result && r.result.result ? r.result.result.value : undefined;
    };

    await new Promise((r) => ws.on('open', r));
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: BASE });
    await sleep(2600);

    if (PROJECT) {
      await ev(`(function(){
        var items=[].slice.call(document.querySelectorAll('.project-item'));
        var hit=items.filter(function(el){
          var n=el.querySelector('.p-name'); return n && n.textContent.indexOf(${JSON.stringify(PROJECT)})>=0;
        })[0];
        (hit||items[0]).click(); return 1;
      })()`);
    } else {
      await ev("document.querySelector('.project-item').click()");
    }
    await sleep(3200);

    for (let i = 0; i < 30; i++) {
      const ready = await ev("document.querySelector('#frame, iframe') ? 1 : 0");
      if (ready) break;
      await sleep(500);
    }
    await ev("switchTab('proto')");
    await sleep(5000);

    await ev(`window.__els=null;
      window.addEventListener('message',function(e){
        if(e.data&&e.data.type==='anno:scanned-all'){window.__els=e.data.elements||[];}
      });1`);
    await ev("postToFrame({type:'anno:scan-all'})");

    let n = -1;
    for (let i = 0; i < 300; i++) {
      await sleep(1000);
      n = await ev("window.__els ? window.__els.length : -1");
      if (n > 0) break;
    }
    if (!(n > 0)) throw new Error('扫描超时或返回空（原型可能未就绪）');

    const els = await ev("window.__els");
    fs.writeFileSync(OUT, JSON.stringify(els, null, 1));

    const pages = {};
    els.forEach((e) => { const p = e.page || '(未标注)'; pages[p] = (pages[p] || 0) + 1; });
    console.log('元素 ' + els.length + ' 个 → ' + OUT);
    console.log('页面分布: ' + JSON.stringify(pages, null, 0));
    const withText = els.filter((e) => e.text).length;
    console.log('有文字的 ' + withText + ' 个 / 只有 placeholder 的 ' + (els.length - withText) + ' 个');
  } catch (e) {
    console.error('失败: ' + e.message);
    process.exitCode = 1;
  } finally {
    cleanup();
    await sleep(200);
    process.exit(process.exitCode || 0);
  }
})();
