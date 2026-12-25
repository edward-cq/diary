# 阶段 1：核心闭环 · 实现与验证记录

> 日期：2026-12-25
> 状态：阶段 1 已完成，等待确认后进入阶段 2（侧边栏日志列表与预览）
> 对应计划：[dsh-diary-plugin-plan.md](../dsh-diary-plugin-plan.md)
> 前序记录：[phase-0-api-verification.md](./phase-0-api-verification.md)

## 1. 本阶段交付范围

对应计划中的「阶段 1：核心闭环——手动唤起、复盘面板、保存与取消」：

- 存储层：日志 ID、frontmatter、目录/文件名规则、原子写入、草稿自动落盘与恢复、同一会话 upsert 同一条目。
- `/diary` 命令：打开或聚焦面板；未开启时读取当前会话全部**可见对话**生成草稿；`/diary rebuild` 触发重新生成确认。
- 聊天旁复盘面板：标题输入、正文编辑（Markdown 文本）、状态显示、底部保存/取消按钮。
- 草稿态状态机：有未保存修改时保存/取消二次确认；无修改时保存直接成功、取消直接关闭。
- 手动编辑与标题锁定基础逻辑：用户修改标题后 `titleLocked: true`，`/diary rebuild` 时保留锁定标题。
- 长会话分块总结、进度显示、失败提示与重试。
- 草稿与已保存日志的 upsert 验证（同一会话不产生多篇）。

本阶段按计划**不包含**：新会话首轮提示、每轮自动更新、持续自动写回、左侧边栏日志列表与预览（阶段 2/3）。

## 2. 代码结构与职责

```text
src/
├── host/
│   ├── index.js          # Host 入口：/diary 命令、HTTP 路由、服务装配
│   ├── diary-service.js  # 会话状态机、生成任务、draft/save/cancel/rebuild
│   ├── storage.js        # Markdown + frontmatter、路径/文件名、原子写、upsert
│   ├── summary.js        # 提示词、ctx.llm 调用、分块总结、输出归一化
│   └── transcript.js     # 仅提取用户/助手可见文字、分块、回退标题
└── client/
    └── index.jsx         # 侧边栏入口/占位主页、DiaryDock、DiaryOverlay、确认弹框
scripts/build-client.mjs  # esbuild 打包 client.js（react / react-dom 外部化）
tests/                    # Node 单测（33 个用例）
```

## 3. 关键实现说明

### 3.1 聊天旁面板的挂载方式

阶段 0 的占位分栏（`conversation.session.panel.section`）已移除，阶段 1 改为：

- 在 `conversation.composer.dock` 注册 session 作用域的 `DiaryDock`。该插槽在 Chat 视图中常驻挂载，能拿到当前 `sessionId`。
- `DiaryDock` 在面板关闭时轮询该会话的复盘状态（800ms）；发现 `open: true` 时通过 `react-dom` 的 `createPortal` 在 `document.body` 渲染浮动的 `DiaryOverlay`。
- `DiaryOverlay` 打开后自己接管状态轮询（生成中 450ms，否则 900ms），并带请求代次保护：本地变更开始前发出的轮询响应会被丢弃，避免旧状态覆盖正在编辑的内容。
- 面板固定在聊天右侧（`top: 64px; right: 16px; bottom: 96px; width: min(430px, calc(100vw - 32px))`），窄屏（≤900px）改为底部浮层。阶段 1 不做拖拽改宽/折叠，留到阶段 4 打磨。
- 会话切换或离开 Chat 时，插槽自动卸载，轮询随 effect 清理。

### 3.2 `/diary` 命令

命令定义：

```js
{
  name: 'diary',
  description: '复盘日志：打开或根据当前会话生成复盘（/diary rebuild 重新生成）',
  input: { hint: '可选：rebuild 重新生成' },
  handler: async (invocation) => service.handleCommand(invocation, rawInput),
}
```

- 必须声明 `input.hint`：否则组合框把 `/diary` 当作无参命令，选中后立即执行；声明后组合框保留命令令牌，才允许输入 `rebuild` 参数。此问题在真实 DSH 端到端测试中发现并修正。
- `/diary`（无参数）：
  - 已有草稿或已保存日志 → 只打开/聚焦面板，不重新生成。
  - 尚未开启 → 读取当前会话可见对话并启动生成任务；无可见消息或找不到可用模型时直接返回错误文本。
- `/diary rebuild`：
  - 已有内容 → 只打开面板并设置 `pendingRebuild: true`，由面板弹出确认框，用户确认后才重新生成。
  - 尚无内容 → 直接启动生成。
- `/diary smoke` 保留为存储冒烟探测。

### 3.3 状态与确认规则

| 场景 | 行为 |
| --- | --- |
| 首次 `/diary` 生成完成 | 写入 `.drafts/<sessionKey>.md`，`status: draft`、`dirty: true`、`open: true` |
| 用户编辑标题/正文 | 本地立即视为 dirty；650ms 防抖自动保存草稿到 `.drafts` |
| 有未保存修改点保存 | 弹出「保存复盘日志？」确认框，确认后写入正式文件并删除草稿 |
| 无未保存修改点保存 | 不弹确认框，直接保存成功 |
| 有未保存修改点取消 | 弹出确认框：纯草稿提示「取消记录？…草稿将被丢弃」；已保存过的条目提示「放弃未保存的修改？…已保存的复盘日志不会被删除」 |
| 无未保存修改点取消 | 不弹确认框，直接关闭面板（已保存条目按钮文案为「关闭」） |
| 生成中取消 | 中止任务，不写入/不恢复草稿；已保存条目保持不变 |
| `/diary rebuild` | 打开面板并弹出重新生成确认；取消则保持原内容 |
| 重新生成完成 | 结果先写入草稿（即使已有保存条目）；保存前正式文件不变；标题锁定时保留原标题 |
| 保存 / 生成结果 | 同一会话固定一条已保存日志，重复保存更新原文件，不产生重复文件 |

### 3.4 存储

- 已保存日志：`$DSH_HOME/diaries/YYYY/MM/YYYY-MM-DD-<slug>-<shortId>.md`
- 草稿 / 待保存修改：`$DSH_HOME/diaries/.drafts/<sessionKey>.md`
- 文件名 slug 保留 Unicode 字母数字（中文标题可直接出现在文件名中），其余替换为 `-`；`sessionKey` 非法字符会被替换并追加短哈希。
- 正式文件 frontmatter 字段：`id`、`sessionId`、`title`、`titleLocked`、`createdAt`、`updatedAt`、`workspace`、`messageWatermark`、`recording`、`mode`、`template`、`schemaVersion`。
- 阶段 1 写入 `recording: false`、`mode: "manual"`、`template: "retrospective-v1"`；阶段 3 会自动更新这些字段。
- 写入使用「临时文件 + rename」原子替换；同一会话再次保存时复用原文件路径、`id` 与 `createdAt`。
- 草稿与已保存条目内容完全一致时视为无修改（`dirty: false`），自动清理草稿文件。

### 3.5 总结范围与模型调用

- 只读取 `user/message` 中 `source.kind === 'user'` 的文字块，以及 `assistant/message` 中 `message.content` 的 `type: 'text'` 块。
- 排除：系统提示、注入的 user-role 上下文（计划任务/提醒等）、助手思考块、工具调用与工具结果。
- 模型选择顺序：插件配置覆盖（`provider`/`model`）→ `agent.model.current()` → `session.requestHeader().config` → `agent.options` → `ctx.agentDefaultModel.currentSelection()`。
- 调用方式：`ctx.llm.stream({ provider, model, system, messages, temperature, maxTokens, signal, purpose: 'dsh-diary-summary' })`，流式收集 `text-delta`（兼容仅有 `block-end` 的实现），识别 `finish` 错误/中止；默认单次超时 120 秒。
- 提示词要求模型输出 JSON：`{"title":"...","body":"..."}`；正文强制归一化为 `## 概述`、`## 关键进展`、`## 结论 / 决定`、`## 待办 / 未决` 四节，缺失填「无」，兼容代码块包裹与纯 Markdown 回退。
- 长会话：超过 `chunkChars`（默认 8000 字符）时先按片段提炼要点，再合并生成最终复盘；进度分别上报 `summarizing` / `merging` / `done`。
- 标题锁定：提示词中明确要求保持锁定标题，服务端同时强制覆盖为锁定标题。

### 3.6 会话 HTTP API

所有路由位于 `/api/dsh-diary/sessions/<encodeURIComponent(sessionId)>/` 下，受 DSH 同源鉴权保护：

| 方法与路径 | 说明 |
| --- | --- |
| `GET .../state` | 返回当前状态：`open`、`status`、`generating`、`dirty`、`content`、`file`、`draftFile`、`progress`、`error`、`pendingRebuild` |
| `POST .../open` | 打开面板（不触发生成） |
| `POST .../draft` | 自动保存草稿，body：`{ title, body, titleLocked }` |
| `POST .../save` | 保存正式条目，body 同上；同一会话 upsert |
| `POST .../cancel` | 中止任务、丢弃草稿/待保存修改并关闭面板；已保存条目保留 |
| `POST .../rebuild-request` | 要求面板弹出重新生成确认框 |
| `POST .../rebuild-dismiss` | 取消由命令触发的重新生成确认 |
| `POST .../rebuild` | 实际启动重新生成任务（保留锁定标题） |

原有 `GET /api/dsh-diary/health`、`GET/POST /api/dsh-diary/smoke` 保留。

## 4. 验证记录

### 4.1 单元测试

`npm test`：**33 个用例全部通过**，覆盖：

- `tests/storage.test.js`：`$DSH_HOME` 解析、slug/ID/sessionKey 安全、frontmatter 特殊字符回环、路径规则、upsert 更新原文件、目标重名避让、草稿隔离、损坏条目跳过。
- `tests/summary.test.js`：可见消息过滤、长消息分块、五段式归一化、JSON/代码块/Markdown/锁定标题解析、模型流式调用与失败映射、短会话单次调用、长会话分块合并、空消息与中止。
- `tests/diary-service.test.js`：`/diary` 生成草稿、重复 `/diary` 不重生成、保存 upsert、标题锁定、草稿回滚/放弃/关闭、生成中取消不复活草稿、`/diary rebuild` 确认与锁定标题保留、未锁定标题重建后编辑正文不误锁、错误与失败重试、生成中拒绝写入（409）、模型缺省路径、重启后草稿/已保存恢复。
- `tests/host.test.js`：健康检查与冒烟路由、编码 sessionId 的 REST 路由、错误 JSON/方法/载荷校验、`apply` 路由与命令注册。

构建检查：`npm run build`、`npm run check` 通过，`client.js` 为最新产物。

### 4.2 真实 DSH 端到端验证（Playwright + 系统 Chrome）

环境：`@deepseek-ai/dsh@0.3.0-rc.4`、Node `v26.15.1`、独立临时 `DSH_HOME`、本地假 OpenAI 兼容模型端点（提供 `fake-retro` 并设为默认模型，不依赖真实模型额度）。

已验证的完整流程（全部通过，浏览器 console error/warning 为 0，pageerror 为 0）：

1. 新建会话发送首轮消息并收到假模型回复；输入 `/diary` 后聊天旁浮出复盘面板，显示进度并生成草稿；标题 `本地假模型复盘`，正文包含四节模板；磁盘生成 `.drafts/<sessionId>.md`，frontmatter 含 `recording: false`、`mode: manual`、`template: retrospective-v1`、正确 `messageWatermark` 与 `workspace`。
2. 重新加载页面并点开已有会话：草稿面板从磁盘恢复（草稿恢复在真实 UI 中验证）。
3. 修改标题与正文：650ms 后自动保存草稿，磁盘草稿内容更新；标题锁定。
4. 点「保存」：弹出保存确认框；点取消不写文件；再次保存并确认后写入 `$DSH_HOME/diaries/2026/12/2026-12-25-我的复盘标题-<shortId>.md`，草稿删除，状态变为「已保存」，按钮文案变为「关闭」。
5. 无修改点「关闭」：无确认框，直接关闭面板；已保存文件保留。
6. 再次输入 `/diary`：面板打开并展示已保存内容，未调用模型重新生成。
7. 输入 `/diary rebuild`：弹出「重新生成复盘日志？」确认框；点取消后弹出框关闭、原内容保留、无模型调用。
8. 点面板右上角「重新生成」并确认：调用模型重新生成草稿；锁定标题保持「我的复盘标题」；正文替换为新生成内容；保存文件在再次保存前保持旧正文。
9. 点「取消」：弹出「放弃未保存的修改？」确认框；确认后草稿删除、面板关闭、已保存条目不变。
10. 重新 `/diary` 打开已保存条目，修改正文后取消并确认：临时修改不写入正式文件，草稿清理，已保存条目保持原样。

同时验证 `/diary` 斜杠菜单项显示正确描述，命令执行在会话日志中留下成功结果。

### 4.3 阶段 1 验收对照

| 验收项 | 状态 |
| --- | --- |
| 已有会话 `/diary` 打开面板并生成五段式草稿，长会话有进度 | 通过（短会话端到端；长会话逻辑单测） |
| 再次 `/diary` 只聚焦不重生成/不覆盖 | 通过 |
| 编辑后刷新/重开可恢复草稿 | 通过（真实 UI 重开恢复 + 单测） |
| 有未保存修改时保存弹出确认，确认后写入 `$DSH_HOME/diaries`；再次保存更新同一文件 | 通过 |
| 无未保存修改时保存不弹确认框 | 实现并通过单测；UI 端到端覆盖无修改关闭场景 |
| 有未保存修改时取消弹出确认并丢弃草稿；无修改时直接关闭 | 通过 |
| 总结只包含可见对话 | 通过（端到端假模型请求日志 + 单测） |
| 模型调用失败不崩溃不丢草稿，可重试 | 通过（单测；重试按钮端到端未单独触发） |
| 日志格式与 frontmatter 符合约定 | 通过（磁盘文件检查 + 单测） |

## 5. 已知限制与阶段 2 入口

- 阶段 1 未做每轮自动更新、新会话技能提示与持续写回（计划阶段 3）。
- 复盘面板固定宽度且不可拖动/折叠；窄屏有基础降级，细节打磨留到阶段 4。
- 侧边栏「复盘日志」主面板目前仍是阶段 1 占位页（健康检查、冒烟按钮）；阶段 2 将替换为日志列表 + Markdown 预览。
- 真实模型提供方未用于本轮端到端测试；使用本地假 OpenAI 兼容端点验证了完整调用链。真实模型的提示词质量与超时行为建议在阶段 2/3 用实际 provider 再走一遍。
- 阶段 2 需确认 D-1：左侧「复盘日志」是否采用「侧边栏入口 + 主面板内左侧列表/右侧预览」的主从方案（官方无直接向侧边栏列注入任意列表的插槽）。
- 存储路径仍按定稿使用 `$DSH_HOME/diaries/`。
