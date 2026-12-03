# CODE-K — 代码交易所

> 把 Git 仓库当成股市来可视化：**每个文件是一支"股票"**，每次 commit 是一根 K 线，代码增删即涨跌。

![status](https://img.shields.io/badge/status-MVP-orange) ![node](https://img.shields.io/badge/node-%E2%89%A520-339933) ![react](https://img.shields.io/badge/react-19-61dafb) ![electron](https://img.shields.io/badge/electron-42-47848F)

***

## 特性

* **文件即股票** — 仓库内每个文件都有独立行情：当前行数、最新涨跌、累计成交量、迷你走势

* **Commit 即 K 线** — 每次提交产生一根蜡烛（OHLC = 当时的代码行数变化）

* **IPO / 退市机制** — 新文件首次出现 = 新股上市；行数归零 = 退市

* **大盘指数** — Dashboard 页面展示仓库级综合指数、板块统计、涨跌幅排行

* **仓库自动发现** — 异步扫描 `~/Desktop`、`~/Documents` 等常见目录，自动跳过 `node_modules` 等重目录并缓存结果

* **双解析模式** — 后端 WebSocket 实时解析 + 前端 File System Access 本地解析（无需后端）

* **缓存加速** — 服务端文件缓存 + 前端 IndexedDB 缓存，重复打开秒加载

* **文件监视** — 后端 `fs.watch` + 低频轮询兜底，自动增量推送；检测到 reset/rebase 会触发全量重解析

* **实时解析进度** — WebSocket 推送 `progress` / `partial_delta` / `complete`，增量合并而非全量快照

* **完整图表** — 蜡烛图（lightweight-charts）+ 迷你走势图 + 红绿 diff 对比

* **虚拟列表** — 自研固定行高虚拟滚动，大列表高性能渲染

* **数据导出** — 行情列表导出 CSV，个股页导出 K 线 PNG 与明细 JSON

* **多仓库 Tab** — 同时打开多个仓库，标签页切换，多仓库可并发解析

* **键盘快捷键** — `Ctrl+K` 搜索、`G H` 首页、`G M` 行情、`?` 查看全部快捷键

* **桌面应用** — Electron 打包为 Windows Portable 独立可执行文件

* **赛博金融终端 UI** — Tailwind v4 + 系统字体栈（离线可用，优先使用本机已安装的 JetBrains Mono / Orbitron）

***

## 技术栈

| 层级     | 选型                                                    |
| ------ | ----------------------------------------------------- |
| 前端     | React 19 · TypeScript 6 · Vite 8 · Tailwind CSS v4    |
| 路由     | react-router-dom v7                                   |
| 图表     | lightweight-charts v5 · 自定义 SparklineChart            |
| 列表     | 自研虚拟滚动（固定行高 + ResizeObserver）                          |
| 后端     | Node.js · `ws`（WebSocket）· 原生 `child_process` 调 `git` |
| 前端 Git | File System Access + 自研 loose object / isomorphic-git packfile |
| 缓存     | 服务端文件缓存 · 前端 IndexedDB                                |
| 桌面     | Electron 42 · electron-builder（Portable）              |
| 测试     | Vitest                                                |
| 状态     | React Context + useReducer                            |

***

## 快速开始

### 环境要求

* Node.js ≥ 20

* Git 命令行工具在 `PATH` 中（后端解析模式）

* 浏览器需支持 `showDirectoryPicker`（Chrome / Edge 完整支持，用于前端本地解析）

### 安装与启动

```bash
# 安装依赖
npm install

# 一键启动（前端 5173 + 后端 3001）
npm run dev:all

# 或分别启动
npm run server   # Node 后端，端口 3001
npm run dev      # Vite 前端，端口 5173
```

打开 <http://localhost:5173> ，选择本地 Git 仓库即可开始。

### Electron 桌面应用

```bash
# 开发模式（自动构建 Electron 代码 + 启动 Vite + 启动 Electron）
npm run electron:dev

# 打包为 Portable 可执行文件
npm run electron:build
```

打包产物位于 `release/` 目录。

***

## 使用流程

1. **首页（Home）** — 选择文件夹或手动输入仓库绝对路径，自动验证是否为 Git 仓库
2. **大盘（Dashboard）** — 查看仓库综合指数走势、板块分布、涨跌幅 / 成交量排行
3. **行情页（Market）** — 查看所有"股票"列表，可按市值 / 涨跌 / 成交量 / 交易数排序，按状态筛选
4. **股票详情（StockDetail）** — 点击任意文件查看 K 线图、提交历史，点击具体 commit 可查看红绿 diff

***

## 架构

```
┌────────────┐  HTTP /api/*           ┌──────────────────────┐
│  Home      │ ────────────────────→  │  server/index.js     │
│  Dashboard │                        │  ├─ routes/          │
│  Market    │  WebSocket             │  │  ├─ discover.js    │
│  Detail    │ ←── progress ───────   │  │  ├─ repo.js        │
│            │ ←── partial_delta ─── │  │  └─ diff.js        │
│            │ ←── complete ──────   │  ├─ services/         │
│            │                        │  │  ├─ parser.js      │
│  (可选)    │  自研 Git 对象读取     │  │  ├─ scanner.js     │
│  前端本地  │ ── 前端直接读取 ──→    │  │  └─ cache.js       │
│  解析模式  │  FileSystemHandle      │  ├─ ../shared/*.js   │
│            │                        │  ├─ ws-handler.js    │
│            │                        │  └─ watcher.js       │
└────────────┘                        └──────────────────────┘
     ↑                                         │
     └──── dev: 5173 ←── Vite proxy /api ──────┘
```

### 解析模式

| 模式     | 触发条件                             | 说明                                            |
| ------ | -------------------------------- | --------------------------------------------- |
| 后端解析   | Electron 原生目录选择 / 仓库发现列表           | 通过 WebSocket 调用服务端 `git` 命令，支持缓存和文件监视         |
| 前端本地解析 | 使用文件夹选择器 (`showDirectoryPicker`) | 使用 File System Access + 自研对象读取 + Web Worker，无需后端 |

### K 线生成规则

对每个文件，沿 commit 时间线维护一个"行数计数器"：

* 第一次出现该文件 → **IPO**：开盘 = 窗口起点基线（若文件早于窗口存在）或 0，收盘 = 开盘 + (增 − 删)

* 后续 commit → 开盘 = 上次收盘，收盘 = 开盘 + (增 − 删)

* 收盘归零且有删除 → **退市**；之后重新创建 → 回到 **active**（非粘性）

* 成交量 = 该 commit 的增 + 删

* 窗口起点基线通过 `git grep -c`（后端）或最老 commit 的父树（本地）计算，避免截断窗口把绝对行数算成窗口内净变化

实现见 [shared/stock-builder.js](./shared/stock-builder.js) 与 [shared/kline-core.js](./shared/kline-core.js)；后端 commit 读取见 [server/services/parser.js](./server/services/parser.js)。

***

## 目录结构

```
.
├── electron/
│   ├── main.ts               # Electron 主进程（窗口管理、IPC、内嵌后端）
│   └── preload.ts             # 预加载脚本（安全 IPC 桥接）
├── server/
│   ├── index.js               # HTTP 服务器入口（路由分发）
│   ├── ws-handler.js          # WebSocket 消息路由与解析任务编排
│   ├── watcher.js             # fs.watch + 轮询兜底、历史重写检测
│   ├── git-utils.js           # git 命令封装
│   ├── routes/
│   │   ├── discover.js        # /api/discover
│   │   ├── repo.js            # /api/log
│   │   └── diff.js            # WebSocket diff 请求处理
│   ├── services/
│   │   ├── parser.js          # getCommitsWithDiff()、getBaselineLineCounts()
│   │   ├── scanner.js         # 目录扫描（发现 Git 仓库）
│   │   └── cache.js           # 服务端文件缓存读写
│   └── lib/
│       ├── logger.js          # 结构化日志
│       └── numstat-parser.js  # numstat 行解析
├── src/
│   ├── components/
│   │   ├── Layout.tsx         # 全局布局框架
│   │   ├── KlineChart.tsx     # 蜡烛图（lightweight-charts）
│   │   ├── SparklineChart.tsx # 迷你走势 SVG 图
│   │   ├── DiffViewer.tsx     # 红绿 diff 对比
│   │   ├── FileTree.tsx       # 文件树导航
│   │   ├── VirtualStockList.tsx # 自研虚拟滚动股票列表
│   │   ├── MarketIndexChart.tsx # 大盘指数图
│   │   ├── MarketStats.tsx    # 市场统计数据
│   │   ├── TopMovers.tsx      # 涨跌幅排行
│   │   ├── RepoTabs.tsx       # 多仓库标签页
│   │   ├── ShortcutsHelp.tsx  # 快捷键帮助浮层
│   │   ├── Skeleton.tsx       # 骨架屏加载态
│   │   └── ErrorBoundary.tsx  # 错误边界
│   ├── pages/
│   │   ├── Home.tsx           # 首页（仓库选择）
│   │   ├── Dashboard.tsx      # 大盘（综合指数 + 板块统计）
│   │   ├── Market.tsx         # 行情页（股票列表）
│   │   └── StockDetail.tsx    # 股票详情（K 线 + 提交历史）
│   ├── hooks/
│   │   ├── useAppContext.ts   # Context 消费 hook
│   │   ├── useRepo.ts         # 仓库管理（多仓库、标签页）
│   │   ├── useWebSocket.ts    # WebSocket 连接与消息处理
│   │   ├── useLocalParser.ts  # 前端本地解析（模块级 Worker/句柄管理）
│   │   ├── useMarketIndex.ts  # 大盘指数计算
│   │   └── useShortcuts.ts    # 键盘快捷键
│   ├── context/
│   │   └── AppContext.tsx     # 全局状态（Context + Reducer）
│   ├── lib/
│   │   ├── types.ts           # TypeScript 类型定义
│   │   ├── backend.ts         # 后端地址 / token / API 请求封装
│   │   ├── kline-core.ts      # shared/kline-core 的类型化入口
│   │   ├── kline-data.ts      # shared/stock-builder 的入口 + 缓存规范化
│   │   ├── chart-config.ts    # 图表配色与 K 线样式常量
│   │   ├── chart-data.ts      # 图表时间轴去重等辅助
│   │   ├── git-core.ts        # Git 对象读取（loose + packfile 回退）与行级 diff
│   │   ├── git-worker.ts      # Web Worker（git 解析不阻塞 UI）
│   │   ├── cache.ts           # IndexedDB 缓存
│   │   └── export.ts          # 数据导出
│   ├── App.tsx / main.tsx
│   └── index.css              # Tailwind v4 + ex-* design tokens
├── shared/                    # 前后端共享唯一实现
│   ├── kline-core.js          # K 线/股票代码/行数统计
│   └── stock-builder.js       # buildFileStocks / applyCommitsToStocks
├── scripts/
│   ├── build-electron.js      # Electron 构建脚本
│   └── gen-ico.js             # 图标生成
├── public/                    # 静态资源（favicon）
├── .github/workflows/ci.yml   # CI（lint / typecheck / test / build）
├── vite.config.ts             # Vite + React + Tailwind + /api 代理
├── vitest.config.ts           # 测试配置
├── tsconfig.json              # Project references（app + node）
├── eslint.config.js
└── package.json
```

***

## API 概览

### HTTP 端点

| 路径                             | 方法     | 说明                      |
| ------------------------------ | ------ | ----------------------- |
| `/api/health`                  | GET    | 健康检查（不要求 token）          |
| `/api/logs?limit=N`            | GET    | 查询服务端最近日志（仅回环或已通过 token 鉴权） |
| `/api/discover?path=<dir>&refresh=1` | GET | 扫描常见目录（或指定目录）的 Git 仓库，结果缓存 30s |
| `/api/log?path=<repo>&limit=N` | GET    | 获取仓库提交列表                |
| `/api/cache/stats`             | GET    | 查看缓存统计信息                |
| `/api/cache?path=<repo>`       | DELETE | 清除指定仓库缓存（不传 path 则清除全部） |

> 服务默认仅监听 `127.0.0.1`；Electron 启动时会注入随机 `CODEK_AUTH_TOKEN`，HTTP 需携带 `X-CodeK-Token`，WebSocket 需携带 `?token=`。
> 日志级别可通过 `CODEK_LOG_LEVEL=debug|info|warn|error` 控制（默认 `info`），`GET /api/logs` 可读取最近日志。

### WebSocket（浏览器开发：`ws://127.0.0.1:3001`；Electron：主进程分配的动态端口）

**客户端 → 服务端：**

* `start_parse` `{ repoPath, repoName, maxCommits? }` — 启动解析；同一仓库的任务在多个客户端间共享，重复请求只订阅不打断（同一连接支持多仓库并发）

* `stop_parse` `{ repoPath? }` — 退订指定仓库解析（不传则退订该连接全部任务）；仅当最后一个订阅者离开时才真正中断任务

* `request_diff` `{ repoPath, commitHash, filePath }` — 请求 diff 详情

**服务端 → 客户端：**

* `parse_started` / `parse_stopped` `{ repoId }` — 生命周期

* `progress` `{ phase, current, total, message, estimatedTimeRemaining? }` — 进度（ETA 单位：秒）

* `partial_delta` `{ commits, baselineLines? }` — 每 10 个 commit 推送增量，前端增量合并

* `complete` — 最终结果（缓存命中时带 `fromCache: true`）

* `diff_detail` `{ oldContent, newContent, additions, deletions, isBinary?, error? }` — 文件 diff 详情（真实内容与增删行数）

* `error`

完整类型定义见 [src/lib/types.ts](./src/lib/types.ts)。

***

## 常用脚本

| 命令                       | 说明                      |
| ------------------------ | ----------------------- |
| `npm run dev`            | 启动 Vite 开发服务器（端口 5173）  |
| `npm run server`         | 启动 Node 后端（端口 3001）     |
| `npm run dev:all`        | 同时启动前后端（推荐）             |
| `npm run build`          | TypeScript 类型检查 + 生产构建  |
| `npm run typecheck`      | 前端 + Electron 类型检查       |
| `npm run lint`           | 运行 ESLint（含 server/shared） |
| `npm run test`           | 运行 Vitest 单元/集成测试       |
| `npm run test:watch`     | 以监听模式运行测试              |
| `npm run verify`         | lint + typecheck + test 一键校验 |
| `npm run preview`        | 预览生产构建                  |
| `npm run build:electron` | 构建 Electron 主进程与后端单文件（开发配置） |
| `npm run build:electron:prod` | 同上，使用生产配置         |
| `npm run electron:dev`   | Electron 开发模式           |
| `npm run electron:preview` | 生产构建后以未打包模式预览     |
| `npm run electron:build` | 打包 Electron Portable 应用 |

***

## 已知限制

* 仅支持本地 Git 仓库（远程仓库未支持）

* 默认最多分析 300 次 commit；缓存会记录解析范围，范围变化时自动失效

* 前端本地解析模式需浏览器支持 `showDirectoryPicker`（Firefox / Safari 暂不支持）；loose object 走自研快速路径，packfile 通过 isomorphic-git 回退读取

* 大仓库首次解析可能较慢（`buildFileStocks` 单线程同步执行），后续打开有缓存加速

* 行情列表仅包含窗口内发生过变更的文件；未变更文件暂不生成股票，但窗口内文件的当前行数已按起点基线修正为绝对值

* 本地解析模式的重命名识别基于“旧/新文件 blob 完全一致”；带内容修改的重命名会表现为删除 + 新增，后端模式由 git 自身识别

* 本地 IndexedDB 缓存不保存 diff 全文（控制配额）；从缓存重新打开仓库后，查看历史 diff 需点击刷新重新解析

* 后端缓存持久化在文件系统（Electron 为 `userData/cache`，可用 `CODEK_CACHE_DIR` 覆盖），前端缓存使用 IndexedDB，两者独立，且都会校验 HEAD 后才复用

* 后端默认仅监听 `127.0.0.1`；Electron 会注入随机 token。如需局域网访问，请显式设置 `CODEK_HOST` 与 `CODEK_ALLOWED_ORIGINS`

* 仓库发现为异步扫描且有预算（深度 2、单根约 3 秒 / 8000 条目 / 500 个仓库），结果缓存 30 秒；特别大的 home 目录可能只返回部分结果，可用 `/api/discover?path=<dir>` 精确扫描

***

## 开发规约

* 提交前请运行 `npm run verify`（lint + typecheck + test），确保类型、代码风格与测试通过

* 新增 UI 颜色请使用 `index.css` 中已定义的 `ex-*` design tokens

* K 线与股票聚合逻辑统一位于 [shared](./shared)，前后端只允许从这里导入，禁止再复制副本；修改后请运行 `npm run verify`

* 测试文件与源文件同目录，命名为 `*.test.ts` / `*.test.js`

