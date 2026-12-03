#!/usr/bin/env node
/**
 * AnnoKit 统一开发校验入口
 *
 * 目的：替代过去散落在 /tmp 的一堆一次性脚本（testfollow.js / shotbrand.js ...），
 *       避免每加一个功能就多一个新文件。
 *
 * 约定（防堆积）：
 *   - Chrome profile 固定复用 /tmp/annokit-cdp 这一个目录，不按任务新建
 *   - 截图固定写 .shots/<name>.png，同名覆盖，且 .shots/ 已在 .gitignore
 *   - 只结束自己拉起的 Chrome，复用他人实例时不动
 *
 * 用法：
 *   node scripts/dev-check.js --url http://127.0.0.1:8787/ --shot brand --wait 2000
 *   node scripts/dev-check.js --url file:///tmp/x.html --shot export --full --wait 6000
 *   node scripts/dev-check.js --url http://127.0.0.1:8787/ --eval "document.querySelectorAll('.annokit-badge').length"
 *
 * 参数：
 *   --url    必填，要打开的地址
 *   --shot   截图名（写 .shots/<name>.png）
 *   --wait   导航后等待毫秒，默认 2000
 *   --eval   执行表达式并打印结果
 *   --width / --height   视口尺寸，默认 1440x900
 *   --full   截整页（否则只截视口）
 *   --dark   切到深色主题（data-theme=dark）
 */

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const CHROME =
  process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = Number(process.env.CDP_PORT || 9333);
const PROFILE = '/tmp/annokit-cdp'; // 固定路径，复用，不新建
const ROOT = path.resolve(__dirname, '..');
const SHOT_DIR = path.join(ROOT, '.shots');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

const URL = arg('url');
const SHOT = arg('shot');
const WAIT = Number(arg('wait', 2000));
const EVAL = arg('eval');
const W = Number(arg('width', 1440));
const H = Number(arg('height', 900));
const FULL = !!arg('full', false);
const DARK = !!arg('dark', false);

if (!URL) {
  console.error('缺少 --url');
  process.exit(1);
}

let WebSocket;
try {
  WebSocket = require('ws');
} catch (e) {
  // 项目零 npm 依赖，借用 WorkBuddy 内置 node 的 ws
  WebSocket = require('/Users/syls/.workbuddy/binaries/node/workspace/node_modules/ws');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const getJson = (p) =>
  new Promise((res, rej) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: p, timeout: 1200 }, (rs) => {
      let d = '';
      rs.on('data', (c) => (d += c));
      rs.on('end', () => {
        try {
          res(JSON.parse(d));
        } catch (e) {
          rej(e);
        }
      });
    });
    req.on('error', rej);
    req.on('timeout', () => {
      req.destroy();
      rej(new Error('timeout'));
    });
  });

async function ensureChrome() {
  try {
    await getJson('/json/version');
    return null; // 已有实例，直接复用
  } catch (e) {
    /* 需要自己起 */
  }
  const child = spawn(
    CHROME,
    [
      '--headless=new',
      '--remote-debugging-port=' + PORT,
      '--user-data-dir=' + PROFILE,
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      '--disable-gpu',
      '--no-first-run',
      '--allow-file-access-from-files',
      'about:blank',
    ],
    { stdio: 'ignore', detached: false }
  );
  for (let i = 0; i < 40; i++) {
    try {
      await getJson('/json/version');
      return child;
    } catch (e) {
      await sleep(250);
    }
  }
  throw new Error('Chrome 启动超时');
}

(async () => {
  const own = await ensureChrome();
  const list = await getJson('/json/list');
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error('找不到可用页面');

  const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
  let id = 0;
  const pending = new Map();
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  });
  const send = (method, params = {}) =>
    new Promise((res) => {
      const i = ++id;
      pending.set(i, res);
      ws.send(JSON.stringify({ id: i, method, params }));
    });

  await new Promise((r) => ws.on('open', r));
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: W,
    height: H,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await send('Page.navigate', { url: URL });
  await sleep(WAIT);

  if (DARK) {
    await send('Runtime.evaluate', {
      expression: "document.documentElement.dataset.theme='dark'",
    });
    await sleep(300);
  }

  if (EVAL) {
    const r = await send('Runtime.evaluate', {
      expression: EVAL,
      returnByValue: true,
      awaitPromise: true,
    });
    const v = r.result && r.result.result ? r.result.result.value : undefined;
    console.log(typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v));
  }

  if (SHOT) {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    const params = { format: 'png' };
    if (FULL) params.captureBeyondViewport = true;
    const r = await send('Page.captureScreenshot', params);
    const file = path.join(SHOT_DIR, String(SHOT) + '.png');
    fs.writeFileSync(file, Buffer.from(r.result.data, 'base64'));
    const kb = (fs.statSync(file).size / 1024).toFixed(0);
    console.log('截图: ' + path.relative(ROOT, file) + ' (' + kb + 'KB)');
  }

  ws.close();
  if (own) {
    own.kill('SIGKILL'); // 只回收自己起的，profile 目录保留复用
  }
  await sleep(150);
  process.exit(0);
})().catch((e) => {
  console.error('失败:', e.message);
  process.exit(1);
});
