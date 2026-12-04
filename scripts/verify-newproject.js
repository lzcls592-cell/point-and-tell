#!/usr/bin/env node
/**
 * 验证新建项目后各 tab 是否清空残留。
 * 关键：拦截 5.1MB 原型的加载请求，换成一个极简 mock 页，否则 headless 会被拖到 CDP 超时。
 *
 *   node scripts/verify-newproject.js
 */
const { spawn } = require('child_process');
const http = require('http');
const WebSocket = require('/Users/syls/.workbuddy/binaries/node/workspace/node_modules/ws');

const PORT = 9342;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PROFILE = '/tmp/annokit-cdp';
const BASE = 'http://127.0.0.1:8787/';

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
    '--disable-extensions', '--disable-background-networking', '--no-sandbox',
    '--no-first-run', '--no-default-browser-check', 'about:blank'
  ], { stdio: 'ignore' });

  let ws;
  const cleanup = () => {
    try { ws && ws.close(); } catch (e) {}
    try { chrome.kill('SIGKILL'); } catch (e) {}
  };
  process.on('exit', cleanup);

  try {
    for (let i = 0; i < 40; i++) { try { await get('/json/version'); break; } catch (e) { await sleep(300); } }
    await sleep(500);
    const tabs = JSON.parse(await get('/json/list'));
    const tab = tabs.find((t) => t.type === 'page' && t.url === 'about:blank');
    if (!tab) throw new Error('找不到可用的 page target');

    ws = new WebSocket(tab.webSocketDebuggerUrl, { perMessageDeflate: false });
    let id = 0;
    const pend = new Map();
    ws.on('message', async (raw) => {
      const m = JSON.parse(raw);
      if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); return; }
      if (m.method === 'Fetch.requestPaused') {
        const { requestId, request } = m.params;
        const url = request.url;
        try {
          if (/\/prototype\/frame/.test(url)) {
            await send('Fetch.fulfillRequest', {
              requestId, responseCode: 200,
              responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
              body: Buffer.from('<html><body><button>mock原型按钮</button></body></html>').toString('base64')
            });
          } else if (/\/prototype/.test(url)) {
            // 让第一个项目看起来有原型；新项目走到这里时会被我们关掉拦截
            await send('Fetch.fulfillRequest', {
              requestId, responseCode: 200,
              responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
              body: Buffer.from('<button>mock</button>').toString('base64')
            });
          } else {
            await send('Fetch.continueRequest', { requestId });
          }
        } catch (e) { /* 页面已关，忽略 */ }
      }
    });
    const send = (method, params = {}) => new Promise((res, rej) => {
      const i = ++id;
      pend.set(i, res);
      ws.send(JSON.stringify({ id: i, method, params }));
      setTimeout(() => {
        if (pend.has(i)) { pend.delete(i); rej(new Error('CDP timeout: ' + method)); }
      }, 10000);
    });
    const ev = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) return 'EXC: ' + r.exceptionDetails.text;
      return r.result && r.result.result ? r.result.result.value : undefined;
    };

    if (ws.readyState !== 1) await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
    await send('Page.enable');
    await send('Runtime.enable');
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.method === 'Runtime.exceptionThrown') {
        console.log('页面异常:', m.params.exceptionDetails.text, m.params.exceptionDetails.exception && m.params.exceptionDetails.exception.description ? m.params.exceptionDetails.exception.description.slice(0,200) : '');
      }
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        console.log('console.error:', m.params.args.map(a=>a.value||a.description).join(' ').slice(0,200));
      }
    });
    await send('Fetch.enable', { patterns: [{ urlPattern: '*prototype*', requestStage: 'Request' }] });
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: BASE });
    await sleep(4000);

    console.log('页面诊断:', await ev("JSON.stringify({url:location.href,title:document.title,bodyLen:document.body?document.body.innerHTML.length:-1,ready:document.readyState})"));
    console.log('启动项目:', await ev("document.getElementById('project-title')?document.getElementById('project-title').textContent:'NO ELEMENT'"));
    console.log('原型提示:', await ev("document.getElementById('proto-hint').textContent"));

    // 制造残留
    await ev(`(function(){
      document.querySelector('[data-tab=prd]').click();
      document.getElementById('feishu-url').value='https://残留.example/doc';
      document.getElementById('prd-editor').value='残留的PRD正文';
      document.querySelector('[data-tab=list]').click();
      document.querySelector('.filter-btn[data-type=metric]').click();
      document.querySelector('[data-tab=ai]').click();
      document.getElementById('gen-status').textContent='残留步骤';
      document.getElementById('gen-steps').innerHTML='<div>残留</div>';
      document.getElementById('ai-queue').innerHTML='<div>残留匹配</div>';
      return 1;
    })()`);
    const before = await ev(`JSON.stringify({
      url:document.getElementById('feishu-url').value,
      prdLen:document.getElementById('prd-editor').value.length,
      filter:document.querySelector('.filter-btn.active').dataset.type,
      gen:document.getElementById('gen-status').textContent,
      steps:document.getElementById('gen-steps').children.length,
      protoEmpty:document.getElementById('proto-empty').classList.contains('on')
    })`);
    console.log('制造残留后:', before);

    // 新建项目：先关掉拦截，让新项目的 /prototype 真实返回 404
    await send('Fetch.disable');
    const newName = '新建验证-' + Date.now();
    await ev(`window.prompt=function(){return '${newName}'};document.getElementById('new-project').click();1`);
    // 轮询等 selectProject 真正跑完（标题变化 + 回到原型 tab）
    let ready = false;
    for (let i = 0; i < 20; i++) {
      await sleep(500);
      const st = await ev(`JSON.stringify({t:document.getElementById('project-title').textContent,tab:document.querySelector('#tabs .tab.active').dataset.tab})`);
      try { const o = JSON.parse(st); if (o.t === newName && o.tab === 'proto') { ready = true; break; } } catch (e) {}
    }
    console.log('新项目就绪:', ready);
    await sleep(600);

    const after = await ev(`JSON.stringify({
      title:document.getElementById('project-title').textContent,
      url:document.getElementById('feishu-url').value,
      prdLen:document.getElementById('prd-editor').value.length,
      filter:document.querySelector('.filter-btn.active').dataset.type,
      gen:document.getElementById('gen-status').textContent,
      steps:document.getElementById('gen-steps').children.length,
      aiQueue:document.getElementById('ai-queue').textContent.trim().slice(0,14),
      protoEmpty:document.getElementById('proto-empty').classList.contains('on'),
      frameSrc:document.getElementById('proto-frame').getAttribute('src'),
      hint:document.getElementById('proto-hint').textContent,
      addDisabled:document.getElementById('btn-add-anno').disabled,
      activeTab:document.querySelector('#tabs .tab.active').dataset.tab
    })`);
    console.log('新建项目后:', after);

    const d = JSON.parse(after);
    const pass = d.url === '' && d.prdLen === 0 && d.filter === '' && d.gen === '就绪' &&
      d.steps === 0 && d.protoEmpty === true && d.frameSrc === 'about:blank' &&
      d.hint === '尚未上传原型' && d.addDisabled === true && d.activeTab === 'proto';
    console.log(pass ? '结果: 全部通过' : '结果: 有残留未清');
    if (!pass) process.exitCode = 1;
  } catch (e) {
    console.error('失败:', e.message);
    process.exitCode = 1;
  } finally {
    cleanup();
    await sleep(200);
    process.exit(process.exitCode || 0);
  }
})();
