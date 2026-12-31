# agy-feishu

将本地 **Antigravity App** 会话接入飞书 / Lark，实现团队多人协作管理同一个 Antigravity 会话的原生插件。

## 核心特性

- **多机器人长连接管理（无需公网 IP）**：基于 `@larksuiteoapi/node-sdk` WebSocket 长连接；内置 App 可视化控制台支持同时管理多个飞书机器人实例，独立启停、独立权限隔离；`App Secret` 存入 macOS Keychain（Linux/无头环境降级为 `0600` 本地文件），对大模型完全不可见。
- **Antigravity App 内置管理台（MCP App）**：同时注册左侧导航栏（`global`）与对话侧边栏（`aux_pane`）入口，一站式管理机器人凭据（含飞书开放平台权限 JSON 一键复制向导）、会话绑定、成员权限与实时队列。
- **混合模式会话绑定**：支持群级绑定、话题级覆盖（Thread 优先于 Chat），以及直接把本机已有的 Antigravity 会话挂载到飞书群协作。
- **默认开启桌面端双向同步**：你在 Mac 上 Antigravity App 界面直接发起的问答，结束后会自动以 `💻 桌面端同步` 卡片同步到绑定的飞书群/话题（防回环，不重复触发）。
- **三级权限（RBAC）+ 飞书自然语言 `@` 授权**：
  - **Owner**：全权管理，可在 App 内与飞书管理 Admin/Collaborator。
  - **Admin**：可新建/绑定/切换会话、打断与终止清空、回答任意问答卡片、在飞书通过自然语言 `@` 授权/撤销 Collaborator。
  - **Collaborator**：可 `@机器人` 对话排队、取消自己的排队项、**仅可回答自己发起的轮次所触发的问答卡片**。
  - 后端按飞书真实 `sender.open_id` 强校验身份，防止提示词注入越权。
- **串行排队 + 严格区分「打断」与「终止并清空」**：
  - 同一会话独立 FIFO 持久化队列，避免多人同时发言冲突。
  - 运行中收到 Owner/Admin 的 `@` 消息时，经过 **L1 秒判规则 + L2 Antigravity `flash_lite` 归档轻量会话意图分类**，精准区分：
    - `INTERRUPT`（仅打断当前轮，保留队列，支持带新指令优先插队）
    - `ABORT_AND_CLEAR`（中止当前轮并清空所有排队，通知受影响成员）
- **飞书流式交互卡片**：监听 `transcript.jsonl` / `transcript_full.jsonl`，节流 `PATCH` 同一张卡片（含工具执行步骤折叠面板与底部打断/终止按钮），超长回复自动补发 `.md` 附件。
- **问答组件双通道同步**：优先通过 `feishu_ask_question` 工具、并辅以 `PreToolUse(ask_question)` Hook 兜底，将单选/多选问题渲染为飞书交互表单卡片，严格按发起人/管理员权限校验作答。
- **尊重原生工具权限**：不另建冗余白名单，完全沿用你在 Antigravity App 中选择的权限策略（`Request Review` / `Auto` / `Turbo`）。

## 架构概览

```text
飞书群/话题 (@机器人 / 卡片点击)
        │  WebSocket 长连接 (无需公网域名)
        ▼
Sidecar 守护进程 (dist/daemon/index.js)
  ├── 多机器人 WSClient 连接池 & 热重载
  ├── 混合路由 / RBAC 鉴权 / FIFO 队列 / L1+L2(flash_lite) 意图分类
  ├── agentapi new-conversation / send-message --as-user
  └── Transcript 增量监听 -> 飞书流式卡片 & 问答卡片回调
        │
        ├── Unix Socket IPC + SQLite (~/.gemini/antigravity/agy-feishu/)
        │
        ├── MCP Server + App UI (dist/mcp/index.js + dist/ui/console.html)
        │     ├── global & aux_pane 可视化管理控制台 (App-only 工具保护凭据)
        │     └── 模型工具: feishu_manage_permission / feishu_ask_question / feishu_send_file
        │
        └── Lifecycle Hooks (dist/hooks/index.js)
              ├── PreToolUse: 协同打断 + ask_question 兜底同步
              ├── PreInvocation / PostInvocation: 协同打断终止
              └── Stop: 流式卡片定稿 + 桌面端双向同步 + 自动出队下一条
```

## 快速开始

### 1. 构建并安装到 Antigravity App

需要 Node.js >= 22（或使用 Antigravity 自带的 `agy-node`）与 `pnpm`：

```bash
git clone https://github.com/DikkooXie/agy-feishu.git
cd agy-feishu
pnpm install
pnpm run install-plugin
```

该命令会构建后端产物、单文件前端控制台 `dist/ui/console.html`，并在 `~/.gemini/config/plugins/agy-feishu` 创建指向本仓库的符号链接。

> 如果 Antigravity 桌面端左侧栏尚未立刻显示 **agy-feishu** 入口，刷新界面或重启一次 Antigravity App 即可（同时会自动拉起 `agy-feishu daemon` Sidecar）。

### 2. 在 App 内扫码一键创建飞书机器人（推荐，10 秒搞定）

1. 在 Antigravity App 左侧边栏打开 **`agy-feishu`**（或在对话中说「打开 agy-feishu 管理控制台」）。
2. 在「🤖 机器人」页签点击 **「+ 新建机器人」**，默认即进入 **「📱 扫码一键创建」**，点击 **「生成飞书扫码创建二维码」**。
3. 用**手机飞书扫一扫**（或点击「在浏览器中打开」）并确认创建，飞书官方设备注册流程会自动创建机器人并下发 `App ID` / `App Secret`，插件会：
   - 自动将密钥安全存入 macOS Keychain；
   - 自动把扫码人设为该机器人的 **Owner**（无需手动复制 `open_id`）；
   - 自动热启该机器人的 WebSocket 长连接。
4. 如果你已有现成的飞书自建应用，也可切换到「🔑 已有凭据手动填入」直接绑定（内置权限 JSON 一键复制指引）。

### 3. 飞书内常用命令（均需 `@机器人`）

- `/help` — 查看命令与自然语言授权说明
- `/status` — 查看当前群/话题绑定的 Antigravity 会话与队列状态
- `/new [标题]` — （Admin/Owner）新建 Antigravity 会话并绑定到当前群/话题
- `/bind <conversation_id>` — （Admin/Owner）绑定本机已有的 Antigravity 会话
- `/unbind` — （Admin/Owner）解除当前群/话题绑定
- `/stop [新指令]` — （Admin/Owner）仅打断当前正在执行的轮次，保留队列（可附带新指令插队）
- `/clear` — （Admin/Owner）终止当前执行并清空全部排队
- `/sync on|off` — （Admin/Owner）开关桌面端双向同步
- 自然语言授权（Admin/Owner）：`@机器人 给 @张三 开协作者权限`、`@机器人 把 @李四 设为管理员`

## 开发与测试

```bash
pnpm run typecheck   # TypeScript 类型检查
pnpm run build       # 构建 daemon / mcp / hooks 与单文件 UI
pnpm test            # 运行 Vitest 单元与 IPC 集成测试
```

## License

MIT
