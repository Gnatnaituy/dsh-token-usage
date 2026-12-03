# dsh-token-usage

DeepSeek Harness 的 Token 用量统计插件：在**右侧边栏**新增一个 **Token 用量** 标签页（与 上下文 / Git / 浏览器 同一处），展示

- **总用量**：跨所有模型供应商、所有模型的 token 汇总（今日 / 近 7 日 / 近 30 日 / 全部），
  以及输入、输出、缓存读、缓存写、推理的分项；
- **用量日历**：GitHub 贡献图风格的热力图，每天一格，悬停查看当日 token 明细与请求数；
- **按供应商分组的模型用量**：每个供应商一张表，列出每个模型今日、近 7 日、近 30 日的用量与占比。

数据来自 Harness 自己的会话日志（`assistant/message` 事件的 provider 上报用量），
另外通过 `session/event` 实时记录，无需任何模型调用或第三方计费接口。

## 安装

本机开发安装（软链 + 热挂载，无需重启）：

```sh
node tools/install-into-profile.mjs            # 安装
node tools/install-into-profile.mjs --dry-run  # 只看会做什么
node tools/install-into-profile.mjs --uninstall
```

脚本会做三件事（幂等）：

1. 把本仓库软链进 profile 的 `node_modules/dsh-token-usage`；
2. 在 profile 的 `package.json` 里登记 `link:` 依赖，并把包加进 `dsh.profile.bundles`
   （排在 `@deepseek-ai/dsh-web-app` 之后）；
3. 清扫旧版本脚本可能留在 profile `cordis.patch.yml` 里的手写 `token-usage` 行。

装完等一两秒，刷新浏览器页面，点开右侧边栏（会话头部右上角的展开按钮）。
如果新会话默认打开的是侧边栏引导页，点 **Token 用量** 卡片即可；已经开着别的标签页时，
点标签条上的 **+** 打开引导页再选它。

> 旧版本的「设置 → Token 用量」入口已移除：页面只存在于右侧边栏。

### 为什么是 bundle 挂载

要挂的那一行由包自己的 `cordis.patch.yml` 声明（`package.json` 的 `dsh.bundle.patch`
指向它），装进 `dsh.profile.bundles` 就完事；再往 profile 的 `cordis.patch.yml` 里手写
一行 `insert`，会是同一个 entry id 的第二次挂载，Loader 会报 `duplicate loader entry id`。
`dsh-sidebar-browser` 与 `dsh-sidebar-chat` 都是这个放法，三个插件一致。

profile 的 `bundles` 列表与 `cordis.patch.yml` 都会被热重载。

想临时停用而不卸载，在 profile 的 `cordis.patch.yml` 里加一条（脚本的安装路径不会动它）：

```yaml
- id: token-usage
  name: dsh-token-usage
  disabled: true
```

## 数据存放

插件只写自己的目录 `<harness home>/dsh-token-usage/`：

| 文件 | 内容 |
|---|---|
| `records.jsonl` | 追加式 JSONL 账本，一行一条用量记录（去重键 `sessionId:seq`） |
| `scan-cache.json` | 每个会话日志的 `{size, mtimeMs, offset, head, sessionId, ambient}`：增量重扫只读新增的字节 |

账本只追加、从不删改，页面数字直接来自它；会话日志只在账本缺记录时用于回填。
`scan-cache.json` 里的 `offset` 停在**帧边界**，所以增长中的会话只解码新帧；`head`
是文件头 32 字节的指纹，日志被替换/压缩重写时会退回全量读取。缓存只有在账本**变短**
或**首条记录变了**时才作废 —— 账本只会变长，实时事件追加几条不该让下次启动重扫全量。

首次打开标签页（或挂载 20 秒后的空闲预热）才扫描 `<home>/sessions` 下所有
`*.jsonl.zstd`（多帧 Zstandard 结构扫描，正在写入的撕裂尾帧也能容错读取），与实时
事件流汇入同一账本，天然幂等去重。解码和解析跑在 worker 线程里，主线程只接收小批量
记录，所以扫描期间会话流式输出和页面请求都不会被顶住。

### 性能

本机 350 个会话日志（242 MB 压缩 / 975 MB 解出 / 27 万事件）的实测：

| 场景 | 改动前 | 改动后 |
|---|---|---|
| 常态重启 | 5.6 s（缓存计数与账本不等，全量重扫） | 45 ms（0 个文件重读） |
| 全量重扫 | 5.6 s，事件循环 p99 91 ms / max 114 ms | 6.0 s，p99 6 ms / max 7 ms（worker） |
| 单个 5 MB 会话增长 | 110 ms（整文件重解码） | 1.1 ms（只看新帧） |
| 汇总刷新（3.9 万条） | 33–64 ms，每条 live 记录后作废 | 0.8 ms（只折叠新增记录） |

账本加载仍与历史条数线性相关（3.9 万条约 40 ms）。去重索引按 `sessionId` 存数字
`seq`、重复的会话/供应商/模型字符串做驻留：同样 3.88 万条记录，常驻堆从 **22.8 MB**
降到 **9.4 MB**。这没有改变“全部”窗口的语义 —— 历史明细不会被裁剪。

## 架构

```
lib/index.js          host 半（Cordis 插件）
  ├─ session/event 监听 → 实时记录 assistant/message 用量
  ├─ UsageStore（lib/store.js）  账本：加载 / 去重 / 追加 / 增量回扫 / 汇总增量折叠
  ├─ 路由  GET  /dsh-token-usage/summary   汇总快照（JSON）
  │        GET  /dsh-token-usage/status     账本状态（含上次扫描的 read/bytesRead）
  │        POST /dsh-token-usage/rescan     强制全量重扫
lib/core.js           纯聚合：事件折叠、窗口（今日/7/30/全部）、日历、按供应商分组
lib/session-scan.js   多帧 Zstandard 帧扫描 + 会话日志解码
lib/artifact-scan.js  按字节偏移增量读取会话日志（帧边界 / 头部指纹 / 撕裂尾帧）
lib/scan-worker.js    扫描 worker：主线程之外解码与解析
lib/client.js         browser 半：右侧边栏标签页（模块加载器 CJS 格式，无构建步骤）
tools/install-into-profile.mjs   安装 / 卸载
test/                 纯逻辑 / 存储 / 增量扫描单元测试 + client 冒烟测试（无浏览器、无 harness）
```

汇总不是每次请求都从账本重算：`lib/core.js` 把聚合拆成
`createAggregate` / `foldRecord` / `finalizeSummary`，host 半保留聚合体，每次只折叠
`recordsSince(folded)` 返回的新增记录。窗口按本地日历日划分，跨过午夜会重建一次。

页面只读 host 的汇总路由，不自己做任何统计，所以页面与账本永不分叉；
页面上的「重新扫描」按钮对应 `POST /rescan`。

浏览器半按右侧边栏的两段式注册接入：`ctx.sidebarRightTabs.register({ id, kind, title, guide })`
声明标签类型与引导页入口，`sidebar.right.pane.tab` / `sidebar.right.pane.tab.title`
两个 keyed slot 提供正文与标签标题。`guide` 卡片是唯一的入口：侧边栏的引导页
（标签条 **+**）里选择 **Token 用量**，标签页就会在会话旁打开。

## 开发

```sh
npm test                  # node --test test/（core + session-scan + store + client 冒烟）
node tools/install-into-profile.mjs --dry-run
```

改 `lib/client.js` 后通常会被 `dsh-client-hmr` 热替换（Host 每 500ms 轮询 bundle 的
mtime/size，重建后推给打开的页面），不必刷新；若热替换失败（页面出现同步错误，
或右侧边栏变空白），**刷新页面**或重启 DSH Desktop 即可回到干净的一版 —— HMR 的失败
策略是拆掉旧 fiber 后不恢复旧 bundle，只有重新加载才能清掉半截注册。

> 注册进侧边栏的文案 thunk（`title` / `description`）不能在渲染时再读 `ctx.locale`：
> 热替换会先拆掉旧 fiber，之后的渲染里 `ctx.locale` 会抛
> `cannot get required service "locale" in inactive context`，整块 guide 正文会被
> slot 的 error boundary 清空（表现为侧边栏空白）。apply 时 `ctx.locale.bind(NS)`
> 拿到稳定 reader，之后只用它。

> client 半要守 React 的 hook 规则：`CalendarCard` 自己用 hook，所以必须写
> `h(CalendarCard, props)` 挂载，不能写成 `CalendarCard(props)`。后者会把它的 hook
> 追加到 `TokenUsagePanel` 的 hook 链表上——第一次渲染（loading 占位）看不出来，
> 等 fetch 回来第二次渲染就抛 React error #310，整个标签页内容变空白。
> `test/client-smoke.test.mjs` 里的严格 hook 调度器按 React 的规则比较同一组件前后
> 两次渲染的 hook 数量，会复现这个错误。

改 host 半（`lib/index.js` 等）后需要**重启 DSH Desktop**：模块热重载默认关闭
（`@deepseek-ai/dsh-hmr` 的行是 `root: []`，只监视 profile 配置），本包通过软链挂在
profile 之外，文件事件也不会被监视到。想让 host 半也热重载，可在 profile 补丁里把
`hmr` 行的 `config.root` 指到本仓库路径。

### harness home 的判定

新的 DSH Desktop 把用户数据放在 `~/.dsh`，旧的 Electron 版放在
`~/Library/Application Support/dsh-desktop/harness`。插件按下面的顺序取第一个**存在
`sessions` 目录**的候选作为 harness home，所以同一台机器上装了两套 DSH 也不会读错账本：

1. `ctx.get('dshHomePath')()` —— harness 自己的 home 解析服务（与 harness 完全同源）；
2. `$DSH_HOME`；
3. `~/.dsh`；
4. 旧 Electron 目录（`~/Library/Application Support/dsh-desktop/harness`）。

前三个都不存在 `sessions` 时才退回第 4 个，因此老部署依旧可用；判定结果可在
`GET /dsh-token-usage/status` 的 `ledgerPath` / `sessionsRoot` 里核对。

## 隐私与边界

- 只读 `<home>/sessions` 里的会话日志，只写插件自己的目录；从不删除或改写任何数据。
- 汇总口径与 DSH 持久日志一致：只有 provider 上报了 usage 的 `assistant/message`
  才计为一条；`assistant/attempt`、重试事件不带 usage，不重复计数。
- 没有供应商目录信息时，供应商 id 会做标题化显示；归属不明的记录归到「未标注」。
- 日历配色跟随当前主题（深色/浅色自适应）。