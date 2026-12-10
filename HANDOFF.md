# 交接说明：指指点点（AnnoKit）

> 给接手本项目的 AI agent。先读完再动手。本文件只讲「怎么做不搞坏」，不讲业务背景。

## 一、这是什么

一个本地跑的原型批注工具。输入 = 单文件 HTML 原型 + PRD 文档，输出 = 带编号浮标的批注稿。

- 本地地址：`http://127.0.0.1:8787`
- 启动：`cd /Users/syls/WorkSpace/测试空间/annokit && node server.js`
- 零 npm 依赖（`package.json` 的 `dependencies` 是空的），不要引入第三方库

## 二、当前任务的边界

**只优化本地代码。** 具体地：

| 允许改 | 不要碰 |
|---|---|
| `server.js` | `data/`（原型和批注数据，唯一副本）|
| `public/*.js` / `*.css` / `index.html` | `.env`（API key）|
| `prompts/*.md`（AI 提示词）| `deploy/`（云端副本，不是源码）|
| `scripts/*` | 云端部署（重新发布会覆盖云端批注）|
| `bind-engine.js` / `proto-map.js` / `proto-hints.js` | 已有批注数据的内容 |

原型和批注**不改**。用户会自己在界面上操作。

## 三、文件职责

| 文件 | 行数 | 干什么 |
|---|---|---|
| `server.js` | ~1960 | 全部后端：HTTP 路由、批注 CRUD、DeepSeek 调用、导出、分享 |
| `bind-engine.js` | ~845 | 批注绑定引擎：打分、层级判定、合并、兜底 |
| `public/app.js` | ~1640 | 管理端前端：项目列表、批注清单、编辑弹窗、AI 工作流 |
| `public/annotator.js` | ~1100 | 注入原型 iframe 的批注引擎：浮标渲染、点选、元素扫描 |
| `public/md.js` | ~170 | Markdown 渲染（UMD，浏览器与 Node 共用）|
| `proto-map.js` | ~137 | 静态解析原型，生成「页面→区块」结构地图 |
| `prompts/bind.md` | — | 批注绑定规则（AI 的唯一判据来源）|
| `prompts/align-all.md` | — | 全量归位的系统提示词 |

数据流：

```
原型 HTML + PRD 文本
  → split（拆条）→ bind（归位）→ 批注数组
  → annotations.json 落盘
  → annotator.js 在 iframe 里渲染浮标
  → buildAnnotatedHtml 导出只读批注稿
```

## 四、改代码前必须知道的五个坑

### 1. 浮标逻辑有两套，改必须同步

| 实现 | 位置 | 用在哪 |
|---|---|---|
| `public/annotator.js` | 管理端 iframe（edit 模式）| 用户编辑时看的浮标 |
| `server.js` 里的 `BADGE_SCRIPT` 常量 | 导出稿 / 云端分享页（view 模式）| 同事看的浮标 |

这不是共享代码，是两份独立实现。**视觉和定位必须逐项一致**：`position`、`padding`、`font`、文字格式（`gno` / `gno·count`）。

历史上因为不同步踩过五次：
- `absolute` 坐标加了滚动偏移 → 滚动后越偏越多
- 字号 800/12px vs 500/11px → 浮标宽度不同，x 位置偏
- 文字显示组合号 `33-35` vs `33` → 又偏一截
- 巡检用缓存元素引用 → 元素被 Vue 重渲染换掉后永不重定位
- `hashchange` 只注册在 view 模式 → 管理端切页不重建浮标

**只改一边，另一边立刻出问题。**

### 2. 弹窗（`dialog.showModal`）在浏览器 top layer

原型用 `<dialog>.showModal()`。它和 `::backdrop` 在 **top layer**，任何 `z-index` 都盖不过。

- 浮标必须挂进 `dialog` 内部（`badgeHost()`），不能挂 `body`
- 别试 popover / 高层 z-index，实测能显示但点不了

### 3. 切页/重建的触发方式不统一

浮标重建不能只靠事件（`hashchange`、`dialog open`、DOM 变化），因为：
- 同页 tab 切换 hash 不变
- 异步渲染时事件触发点 DOM 还没换完

现在有**周期性对账**兜底（每 450ms 检查「当前页有落点的批注是否都有浮标」）。改这块时别去掉对账。

### 4. 多页扫描很慢，别缩短超时

`scanAllPages()` 跑 7 个页面 × 每页几十个弹窗/下钻触发 + 阶段探索，实测超过 30 秒。前端等待是 240 秒并显示进度秒数。**别改小**。

扫描期间有 `scanning` 标记暂停浮标渲染，否则开关弹窗触发的重建会把扫描拖死。

### 5. 选择器可能跨页命中

批量生成的批注用 `#main h1` 这种泛选择器，多个页面的标题都命中。定位时**按特异性排序**（`selectorScore`）：`#id` / `[data-a]` / 多层级路径优先，泛标签殿后。

## 五、能做什么

- 改后端逻辑、加 API（`server.js` 里的路由块）
- 改前端界面、样式、交互（`public/`）
- 调 AI 提示词（`prompts/`），改完在界面上跑一次「生成批注稿」验证
- 加脚本（`scripts/`），注意已有 `dev-check.js`、`verify-export.js` 可参考
- 启动本地服务自测（端口 8787）
- 改完 `git commit` + `git push`（见第六节）

## 六、做不到 / 别做

| 别做 | 原因 |
|---|---|
| 手改 `data/projects/*/annotations.json` | 会打乱 id 和 `mergedInto` 关系，界面可能崩 |
| 删 `data/` 或 `deploy/` | `data/` 是唯一副本，删了没法恢复 |
| 读或提交 `.env` | 含 DeepSeek API key 和云端 sharecode |
| 重新部署云端 | 部署会拿 `deploy/data/` 快照覆盖云端批注 |
| `git reset --hard` / `push --force` | 远程是 public 仓库，历史改坏别人看得到 |
| 引入 npm 依赖 | 项目刻意零依赖，`deploy` 和导出都依赖这点 |

**云端与本地是两套数据。** 本地改了批注，用户在界面点「分享链接」才会推到云端。代码改动完全不影响云端，要单独重新部署。

## 七、改完怎么验证

```bash
# 1. 语法
node --check server.js
node --check public/app.js
node --check public/annotator.js

# 2. 启动
node server.js

# 3. 冒烟
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8787/
curl -s http://127.0.0.1:8787/api/projects | head -c 200

# 4. 导出链路（浮标相关改动必跑）
curl -s http://127.0.0.1:8787/api/projects/7beea7f7/export/annotated -o /tmp/e.html
node -e "const h=require('fs').readFileSync('/tmp/e.html','utf8');console.log('size MB',(h.length/1048576).toFixed(2))"
```

导出检查脚本：`node scripts/verify-export.js`

## 八、项目状态

- 分支 `main`，最新提交 `556a2af`
- GitHub：https://github.com/lzcls592-cell/point-and-tell（public）
- 仓库只含代码：`data/`、`.env`、`deploy/`、导出稿都在 `.gitignore` 里
- 服务当前**可能已在运行**（端口 8787）。重启前先 `lsof -ti :8787 | xargs kill`

## 九、用户的偏好

- 沟通中文，直接、不绕弯，先给结论
- 反感过度设计和「顺手加功能」，只做要求的
- 改动要能验证，别只说「已修复」
- 出了问题直说原因，不要粉饰
