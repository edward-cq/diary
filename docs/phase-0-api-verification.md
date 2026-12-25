# 阶段 0：技术预研与最小脚手架 · 核对记录

> 日期：2026-12-25
> 状态：阶段 0 已完成，等待确认后进入阶段 1
> 对应计划：[dsh-diary-plugin-plan.md](../dsh-diary-plugin-plan.md)

## 1. 环境与版本

| 项目 | 结果 |
| --- | --- |
| DSH 版本 | `@deepseek-ai/dsh@0.3.0-rc.4`（npm `latest`；另有 `next` 0.3.0-rc.5、`alpha` 0.4.0-alpha.1） |
| DSH 的 Node 要求 | `^24.22.3 || >=26.13.1` |
| 本机默认 Node | `v22.16.0`，不满足要求 |
| 本次使用的 Node | `v26.15.1`（通过 nvm 安装到 `~/.nvm/versions/node/v26.15.1`） |
| 包管理器 | 系统 pnpm 8.14.0 执行 `dsh plugin add` 失败（`ERR_PNPM_ADDING_TO_ROOT`）；改用 pnpm 10.34.10 后成功 |
| 测试用 DSH_HOME | 临时目录，不触碰用户真实 `~/.dsh` |
| 插件 engines.dsh | `>=0.3.0-rc.4 <0.4.0` |

> 后续开发/运行 DSH 插件时，需要先把 Node 26 加入 PATH，并使用 pnpm 10+。

## 2. 已生成的最小工程

```text
/Users/qimu/ai/ai-chat/
├── dsh-diary-plugin-plan.md          # 已确认的定稿与阶段计划
├── package.json                      # dsh.bundle + dsh.client 清单
├── cordis.patch.yml                  # 插入 dsh-diary-plugin 的 patch 层
├── index.js 不存在                    # Host 入口在 src/host/index.js
├── src/
│   ├── host/index.js                 # Host 插件：/diary 命令占位 + 本地 API 路由
│   └── client/index.jsx              # Client 插件：侧边栏入口 + 主面板 + 会话面板占位
├── scripts/build-client.mjs          # esbuild 打包为 DSH Client Module
├── client.js                         # 构建产物（window.__ModuleLoader__.load 包装）
├── locale/{zh,en}.json               # 插件展示元信息
├── tests/host.test.js                # Host 路由、命令注册、存储冒烟单测
└── docs/phase-0-api-verification.md  # 本文件
```

### 2.1 构建与测试命令

```sh
export PATH="$HOME/.nvm/versions/node/v26.15.1/bin:$PATH"

# 构建 Client 产物
npm run build

# 校验 client.js 为最新构建
npm run check

# Host 单测
npm test
```

本次结果：`npm run build`、`npm run check` 通过；`npm test` 4/4 通过。

### 2.2 本地加载到 DSH

```sh
export PATH="$HOME/.nvm/versions/node/v26.15.1/bin:$PATH"
export DSH_HOME=/path/to/your/dsh-home   # 建议开发时使用独立目录

npx -y @deepseek-ai/dsh@0.3.0-rc.4 plugin --profile web add /Users/qimu/ai/ai-chat
npx -y @deepseek-ai/dsh@0.3.0-rc.4 web --no-open --port 3987
```

已验证：`plugin add` 把 `dsh-diary-plugin` 写入 profile 的 `dsh.profile.bundles`，启动后插件被加载。

重要发现：

- `dsh web --patch /Users/qimu/ai/ai-chat/cordis.patch.yml` 单独使用会失败：
  `ModuleNotFoundError: Cannot find package 'dsh-diary-plugin'`。
  因为 patch 行按包名解析，而该包还没安装到 profile。本地开发应使用上面的 `plugin add` 安装路径；或使用 `--patch` 时把插件行写成绝对文件路径。
- 安装时报 `engines.dsh` 校验，当前范围与 0.3.0-rc.4 兼容。

## 3. 已核对的插件 API

### 3.1 组合包与 Client Module

- 组合包清单：`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`，patch 只插入一行 `id: dsh-diary-plugin`、`name: dsh-diary-plugin`。
- Client 清单：`package.json` 的 `dsh.client`（`platform: 'web'`、`immediately: true`、`inject` 列出 `ui-sidebar`、`ui-layout`、`locale`），并导出 `./client` 指向 `client.js`。
- Client 产物格式（经真实 DSH 启动校验）：

```js
window.__ModuleLoader__.load({
  id: 'dsh-diary-plugin',          // 必须等于 package.json 的 name
  factory(require) {
    var module = { exports: {} };
    var exports = module.exports;
    // esbuild 产出的 CJS 代码；require('react') 由宿主模块表提供
    return module.exports;         // { name, inject, apply }
  },
});
```

- 本次实测：页面 `window.__DSH_BOOT__` 的 entries 包含 `dsh-diary-plugin`，Client 资源经 `/plugins/??dsh-diary-plugin/client.js&rev=...` 返回 200；浏览器加载后无 console / page error。

### 3.2 Host 插件与路由

- Host 入口：`src/host/index.js`，导出 `name`、`inject = ['webServer']`、`apply(ctx)`。
- 路由注册：`ctx.webServer.register({ kind: 'prefix', path: '/api/dsh-diary', handler })`，handler 为 Node 风格 `(req, res) => Promise<void>`。
- 路由鉴权：默认需要鉴权。浏览器同源 `fetch` 会携带 Connection 凭据；用 curl 调试时需要用启动打印的 token URL 登录并携带 cookie，同时带 `Origin` / `Referer` 头，否则会被拒绝。
- 命令注册：`ctx.inject(['commands'], (inner) => inner.effect(() => inner.commands.register(definition)))`，`definition.name` 为不带斜杠的小写名 `diary`，handler 返回 `{ kind: 'success', text }` / `{ kind: 'error', text }`。
- 命令可选依赖用 `ctx.inject(['commands'], ...)` 而不是把 `commands` 放进对象级 `inject`，这样命令服务缺失时不会阻塞整个插件加载。
- `$DSH_HOME` 解析：优先环境变量 `DSH_HOME`，否则 `~/.dsh`；当前按定稿落在 `$DSH_HOME/diaries/`。

### 3.3 Client 插槽（Slots）

已实测可用：

| 插槽 | 用法 | 结果 |
| --- | --- | --- |
| `sidebar.panellist` | `ctx.slots.register({ name: 'sidebar.panellist', id: 'retro-diary', order: 30, label, locale }, Icon)` | 左侧栏出现「复盘日志」入口，折叠/宽栏均正常 |
| `main`（keyed） | `ctx.slots.register({ name: 'main', key: 'retro-diary', locale, inject }, Panel)` | 点击侧边栏入口后显示复盘日志主面板；`ctx.layout.selectPanel(null)` 返回会话 |
| `conversation.session.panel.section` | `ctx.slots.register({ name: 'conversation.session.panel.section', id: 'retro-diary', order: 60, label, locale }, Section)` | 已按文档与源码注册；受 Session 作用域限制，尚未在活跃会话中做可视化验证（见待验证项） |

其他确认：

- `ctx.locale.register(NS, { zh, en })` + 注册项 `locale: NS` 可让组件收到 `t`，并让侧边栏 label 随语言解析。
- `sidebar.panellist` 的每行由 DSH 侧边栏自己绘制为按钮（图标 + label），插件只提供图标组件和元数据；点击后由 `main` 同 key 面板响应。
- 已确认的左侧边栏插槽集合（ui-sidebar 0.3.0-rc.4）：`sidebar.panellist`、`sidebar.panellist.trailing`、`sidebar.panellist.actions`、`sidebar.workspaces`、`sidebar.settings`、`sidebar.footer.action`、`sidebar.session.action`。

## 4. 关键发现与待确认决策

### 4.1 D-1：左侧边栏「日志列表」的落点

**发现**：官方没有给第三方插件预留「向左侧边栏列中注入任意列表」的插槽。

- `sidebar.panellist` 只能提供导航行（图标 + label），点击切换到 `main` 全局面板。
- `sidebar.workspaces` 是 `single` 插槽，由官方 ui-workspace 独占（整个工作区/会话浏览区）；第三方占用它会替换掉会话列表，风险高且升级脆弱。
- `sidebar.footer.action` 只能放底部动作按钮，不适合放日志预览列表。

**建议（默认按此进入阶段 2）**：

- 左侧边栏保留「复盘日志」全局入口。
- 点击后进入 `main` 的 `retro-diary` 面板，面板内采用**左侧日志列表 + 右侧 Markdown 预览**的主从布局；行为上等价于「在左侧看列表并预览」。
- 不使用替换 `sidebar.workspaces` 的侵入方案。

请确认是否接受这个落点；如果坚持列表必须嵌在 DSH 左侧边栏列内，需要改方案或推动上游提供插槽。

### 4.2 D-2：日志存储目录

- 当前按定稿实现为 `$DSH_HOME/diaries/`（阶段 0 冒烟文件 `_smoke.md` 已实测读写成功）。
- 官方 `@deepseek-ai/dsh-home-paths` 文档建议新数据按类别放置，例如 `dshPath('data', '<plugin>', ...)` → `$DSH_HOME/data/<plugin>/`（用户成果用 `data`，状态/日志/索引用 `state`）。
- 默认继续遵守定稿 `$DSH_HOME/diaries/`；如果希望改为官方推荐的分区路径，请在阶段 0 验收时提出，越早改成本越低。

### 4.3 聊天旁复盘框的挂载方式（阶段 1 决定）

阶段 0 先按 `conversation.session.panel.section` 放置占位分栏，即挂在 DSH 内置的「会话面板」内（用户可从会话标题栏开关打开）。阶段 1 原型时需要在两种方式中确定一种：

1. 继续使用内置会话面板的分栏，并解决「记录时自动打开面板」的问题（需核对是否有公开控制入口，避免依赖 DOM hack）。
2. 用 `shell.overlay` 注册独立的聊天旁悬浮面板，完全控制自动打开、宽度、折叠，也更容易接入保存/取消按钮。

阶段 0 未修改此决策，留到阶段 1 首次联调时确认。

## 5. 阶段 0 实际验证记录

### 5.1 Host 单测

`npm test`：

- `resolveDshHome`：环境变量优先、空白回退 `~/.dsh`、`~/` 展开。
- `writeSmokeDiary`：写入 `$DSH_HOME/diaries/_smoke.md` 并读回一致。
- Web 路由：`GET /api/dsh-diary/health`、`POST/GET /api/dsh-diary/smoke`、404/405 处理。
- `apply`：注册 prefix 路由；`commands` 可用时注册 `/diary`，占位响应与 `/diary smoke` 均返回成功。

### 5.2 真实 DSH 启动验证

- 用独立 `DSH_HOME` 安装并启动：`dsh web --no-open --port 3987`，启动无警告。
- 登录后首页 `window.__DSH_BOOT__` 包含 `dsh-diary-plugin`；`/plugins/??dsh-diary-plugin/client.js&rev=...` 返回 200。
- `curl` 携带登录 cookie 调用 `GET /api/dsh-diary/health` 返回 200，包含 `dshHome` 与 `diariesDir`。
- `POST /api/dsh-diary/smoke` 返回 `{ ok: true, roundTrip: true }`，磁盘生成 `$DSH_HOME/diaries/_smoke.md`（176 字节），内容与响应一致。

### 5.3 浏览器端到端验证（Playwright + 系统 Chrome）

在真实 DSH Web UI 中完成：

1. 左侧栏出现「复盘日志」入口。
2. 点击后打开复盘日志主面板，占位内容正常渲染。
3. 点击「检查 Host 接口」：页面显示 `ok: true` 及 `diariesDir`。
4. 点击「写入测试复盘」：页面显示 `roundTrip: true`，磁盘 `_smoke.md` 更新。
5. 点击「返回会话」：回到会话首页。
6. 全程 `console error/warning` 为 0，`pageerror` 为 0。
7. 在输入框输入 `/diary`：斜杠菜单出现「diary · 复盘日志：记录当前会话（阶段 0 占位）」；触发后会话日志 `session.v4.jsonl.zstd` 中记录了 `command/run` 与 `command/done`（`kind: success`，占位文本）。无模型配置时未观察到命令结果在聊天视图中的可视化气泡，留作阶段 1 在活跃会话中复测。

## 6. 阶段 0 验收对照

| 验收项 | 状态 | 说明 |
| --- | --- | --- |
| DSH 可加载插件、无报错 | 通过 | 真实 `dsh web` 启动无警告 |
| `/diary` 有占位响应 | 部分通过 | 菜单可见；会话日志记录 `command/done` success 与占位文本；活跃会话 UI 渲染待阶段 1 复测 |
| 聊天旁显示占位面板 | 已实现，待可视化复测 | 已注册 `conversation.session.panel.section`；无模型时未进入活跃会话截图 |
| 左侧边栏显示占位入口 | 通过 | 「复盘日志」行已显示并可点击进入主面板 |
| 向 `$DSH_HOME/diaries/` 写入并读回测试 MD | 通过 | 单测 + 真实 DSH 路由 + 浏览器按钮均验证 |

## 7. 进入阶段 1 前需要你确认

1. D-1：左侧「复盘日志」采用「侧边栏入口 + 主面板内左侧列表/右侧预览」的主从方案，可以接受吗？
2. D-2：继续用 `$DSH_HOME/diaries/`，还是改为官方分区路径 `$DSH_HOME/data/dsh-diary-plugin/`？
3. 阶段 1 是否允许安装/配置一个可用模型（或本地假模型端点）用于验证 `/diary` 回填与总结？如果不方便提供真实模型，我会先用可注入的假模型做自动化测试。
4. 聊天旁复盘框：阶段 1 先做哪种方式的原型？（建议先验证内置会话面板自动打开；不可行则改用 `shell.overlay` 独立悬浮框。）
