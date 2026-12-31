import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

interface BotItem {
  id: string;
  name: string;
  appId: string;
  domain: 'feishu' | 'lark';
  botOpenId: string | null;
  botName: string | null;
  enabled: boolean;
  defaultModel: string;
  status: string;
  lastError: string | null;
  hasSecret: boolean;
  maskedSecret: string;
}

interface BindingItem {
  id: string;
  botId: string;
  chatId: string;
  threadId: string | null;
  conversationId: string;
  title: string | null;
  bidirectionalSync: boolean;
  triggerMode: 'mention' | 'all';
}

interface PermissionItem {
  id: string;
  botId: string;
  scopeType: 'global' | 'chat' | 'binding';
  scopeId: string;
  openId: string;
  displayName: string | null;
  role: 'owner' | 'admin' | 'collaborator';
}

interface ActiveTurnItem {
  conversationId: string;
  source: string;
  initiatorName: string | null;
  interruptMode: string;
  startedAt: string;
}

interface QueueItem {
  id: string;
  conversationId: string;
  senderName: string;
  content: string;
  status: string;
  priority: number;
  createdAt: string;
}

interface RecentUserItem {
  botId: string;
  openId: string;
  name: string;
  chatId: string;
  lastSeenAt: string;
}

interface ConversationSummary {
  id: string;
  title: string;
  runState: string;
  updateTime: string;
}

interface DashboardState {
  initialTab?: string;
  startQrCreate?: boolean;
  daemonOnline: boolean;
  secretsBackend: string;
  bots: BotItem[];
  bindings: BindingItem[];
  permissions: PermissionItem[];
  activeTurns: ActiveTurnItem[];
  pendingQueue: QueueItem[];
  recentUsers: RecentUserItem[];
  conversations: ConversationSummary[];
  setupGuide: {
    steps: string[];
    events: Array<{ key: string; description: string }>;
    permissionsJson: string;
  };
}

interface QrWizardSession {
  sessionId: string;
  userCode: string;
  verificationUriComplete: string;
  qrSvg: string;
  interval: number;
  domain: 'feishu' | 'lark';
  statusText: string;
}

let state: DashboardState | null = null;
let currentTab: 'bots' | 'bindings' | 'permissions' | 'queue' = 'bots';
let editingBotId: string | null = null;
let showBotWizard = false;
let wizardMode: 'qr' | 'manual' = 'qr';
let qrSession: QrWizardSession | null = null;
let qrPollTimer: number | null = null;
let qrLoading = false;
let toastMsg = '';
let toastKind: 'info' | 'success' | 'error' = 'info';

function stopQrPolling(): void {
  if (qrPollTimer !== null) {
    window.clearTimeout(qrPollTimer);
    qrPollTimer = null;
  }
}

function scheduleQrPoll(delayMs: number): void {
  stopQrPolling();
  if (!qrSession) return;
  const activeSessionId = qrSession.sessionId;
  qrPollTimer = window.setTimeout(async () => {
    if (!qrSession || qrSession.sessionId !== activeSessionId) return;
    const res = await callTool<{
      status: string;
      error?: string;
      createdBotName?: string;
      autoOwnerOpenId?: string | null;
      dashboard?: DashboardState;
    }>('app_qr_register_poll', { sessionId: activeSessionId });

    if (!qrSession || qrSession.sessionId !== activeSessionId) return;
    if (!res) {
      scheduleQrPoll(5000);
      return;
    }

    if (res.status === 'completed') {
      stopQrPolling();
      qrSession = null;
      showBotWizard = false;
      if (res.dashboard) state = res.dashboard;
      const ownerNote = res.autoOwnerOpenId ? '，已自动将你设为 Owner' : '';
      showToast(`🎉 机器人「${res.createdBotName || '新机器人'}」创建并上线成功${ownerNote}！`, 'success');
      return;
    }

    if (res.status === 'pending') {
      qrSession.statusText = '⏳ 等待手机飞书扫码确认中…';
      render();
      scheduleQrPoll(qrSession.interval * 1000);
      return;
    }

    if (res.status === 'slow_down') {
      qrSession.interval = Math.min(15, qrSession.interval + 3);
      scheduleQrPoll(qrSession.interval * 1000);
      return;
    }

    // expired / denied / error
    stopQrPolling();
    qrSession.statusText = `⚠️ ${res.error || '创建未完成，请重新生成二维码。'}`;
    render();
  }, delayMs);
}

const app = new App({ name: 'agy-feishu', version: '0.1.0' }, {});

function showToast(msg: string, kind: 'info' | 'success' | 'error' = 'info'): void {
  toastMsg = msg;
  toastKind = kind;
  render();
  setTimeout(() => {
    if (toastMsg === msg) {
      toastMsg = '';
      render();
    }
  }, 4000);
}

function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function callTool<T = DashboardState>(
  name: string,
  args: Record<string, unknown> = {},
): Promise<T | null> {
  try {
    const res = await app.callServerTool({ name, arguments: args });
    if (res.isError) {
      const txt =
        res.content?.find((c): c is { type: 'text'; text: string } => c.type === 'text')?.text ||
        'Tool call failed';
      showToast(txt, 'error');
      return null;
    }
    return (res.structuredContent as T) || null;
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), 'error');
    return null;
  }
}

async function refresh(): Promise<void> {
  const next = await callTool<DashboardState>('app_get_dashboard');
  if (next) {
    state = next;
    render();
  }
}

function renderStatusBadge(status: string): string {
  const map: Record<string, { label: string; cls: string }> = {
    connected: { label: '已连接', cls: 'badge-success' },
    connecting: { label: '连接中', cls: 'badge-info' },
    disconnected: { label: '已停用', cls: 'badge-muted' },
    error: { label: '异常', cls: 'badge-danger' },
  };
  const m = map[status] || { label: status, cls: 'badge-muted' };
  return `<span class="badge ${m.cls}">${esc(m.label)}</span>`;
}

function renderBotsTab(s: DashboardState): string {
  const editingBot = editingBotId ? s.bots.find((b) => b.id === editingBotId) || null : null;

  const listHtml =
    s.bots.length === 0
      ? `<div class="empty-box">还没有配置飞书机器人。点击右上角「+ 新建机器人」添加第一个机器人（后续可随时添加多个机器人按权限隔离）。</div>`
      : s.bots
          .map(
            (b) => `
        <div class="card">
          <div class="card-row">
            <div>
              <div class="card-title">${esc(b.name)} ${renderStatusBadge(b.status)}</div>
              <div class="meta">
                App ID: <code>${esc(b.appId)}</code> · 平台: <code>${esc(b.domain)}</code>
                ${b.defaultModel ? ` · 新建会话模型: <code>${esc(b.defaultModel)}</code>` : ''}
                ${b.botOpenId ? ` · Bot OpenID: <code>${esc(b.botOpenId)}</code>` : ''}
              </div>
              <div class="meta">App Secret: <code>${esc(b.maskedSecret)}</code></div>
              ${b.lastError ? `<div class="error-text">最近错误：${esc(b.lastError)}</div>` : ''}
            </div>
            <div class="actions">
              <button class="btn" data-action="test-bot" data-id="${esc(b.id)}">测试连接</button>
              <button class="btn" data-action="toggle-bot" data-id="${esc(b.id)}">${b.enabled ? '停用' : '启用'}</button>
              <button class="btn" data-action="edit-bot" data-id="${esc(b.id)}">编辑</button>
              <button class="btn btn-danger" data-action="delete-bot" data-id="${esc(b.id)}">删除</button>
            </div>
          </div>
        </div>`,
          )
          .join('');

  const qrPaneHtml = `
    <div class="qr-box">
      <p class="sub" style="margin-bottom: 10px;">
        无需手动登录飞书开放平台填权限——点击下方按钮生成二维码，用<strong>手机飞书扫一扫确认</strong>，即可自动创建机器人、下发凭据并自动设你为 <strong>Owner</strong>。
      </p>
      ${
        qrSession
          ? `
        <div class="qr-stage">
          <div class="qr-svg-wrap">${qrSession.qrSvg}</div>
          <div class="qr-info">
            <div class="qr-status">${esc(qrSession.statusText)}</div>
            <div class="meta">确认码：<code>${esc(qrSession.userCode)}</code></div>
            <div class="actions" style="margin-top: 10px;">
              <button type="button" class="btn btn-primary" data-action="open-qr-link">在浏览器中打开</button>
              <button type="button" class="btn" data-action="copy-qr-link">复制链接</button>
              <button type="button" class="btn" data-action="reset-qr">重新生成</button>
            </div>
          </div>
        </div>`
          : `
        <form id="qr-bot-form" class="grid-form">
          <div class="grid-2">
            <label>
              <span>机器人备注名（可选，留空自动用飞书名）</span>
              <input name="name" placeholder="例如：研发助手 / 运维助手" />
            </label>
            <label>
              <span>服务区域</span>
              <select name="domain">
                <option value="feishu" selected>飞书国内版 (feishu.cn)</option>
                <option value="lark">Lark 国际版 (larksuite.com)</option>
              </select>
            </label>
          </div>
          <details class="guide-box">
            <summary>⚙️ 高级选项（可选）</summary>
            <div class="guide-body">
              <label>
                <span>仅 <code>/new</code> 新建会话时的默认模型（挂载已有会话始终跟随原会话模型，不做覆盖）</span>
                <select name="defaultModel">
                  <option value="" selected>跟随 Antigravity 默认</option>
                  <option value="flash">flash（均衡快速）</option>
                  <option value="pro">pro（强推理）</option>
                  <option value="flash_lite">flash_lite（极速轻量）</option>
                </select>
              </label>
            </div>
          </details>
          <div class="actions">
            <button type="submit" class="btn btn-primary" ${qrLoading ? 'disabled' : ''}>
              ${qrLoading ? '正在生成二维码…' : '📱 生成飞书扫码创建二维码'}
            </button>
          </div>
        </form>`
      }
    </div>
  `;

  const manualPaneHtml = `
    <details class="guide-box">
      <summary>📘 手动在飞书开放平台配置指引（可选展开，支持一键复制权限 JSON）</summary>
      <div class="guide-body">
        ${s.setupGuide.steps.map((st) => `<div>${esc(st)}</div>`).join('')}
        <div class="copy-header">
          <span>批量导入权限 JSON</span>
          <button class="btn btn-sm" data-action="copy-perms-json">复制 JSON</button>
        </div>
        <pre class="code-box">${esc(s.setupGuide.permissionsJson)}</pre>
      </div>
    </details>

    <form id="bot-form" class="grid-form">
      <input type="hidden" name="id" value="${esc(editingBot?.id || '')}" />
      <label>
        <span>机器人名称（用于区分用途与权限）</span>
        <input name="name" required placeholder="例如：研发协作机器人 / 运维值守机器人" value="${esc(editingBot?.name || '')}" />
      </label>
      <label>
        <span>App ID</span>
        <input name="appId" required placeholder="cli_xxxxxxxxxxxx" value="${esc(editingBot?.appId || '')}" />
      </label>
      <label>
        <span>App Secret（存入 ${esc(s.secretsBackend)}，对大模型完全不可见）</span>
        <input name="appSecret" type="password" ${editingBot ? '' : 'required'} placeholder="${editingBot ? '留空表示保持原 Secret 不变' : '输入飞书 App Secret'}" />
      </label>
      <div class="grid-2">
        <label>
          <span>服务区域</span>
          <select name="domain">
            <option value="feishu" ${(editingBot?.domain || 'feishu') === 'feishu' ? 'selected' : ''}>飞书国内版 (feishu.cn)</option>
            <option value="lark" ${editingBot?.domain === 'lark' ? 'selected' : ''}>Lark 国际版 (larksuite.com)</option>
          </select>
        </label>
        <label>
          <span>新建会话模型（挂载已有会话不覆盖）</span>
          <select name="defaultModel">
            ${[
              { v: '', l: '跟随 Antigravity 默认' },
              { v: 'flash', l: 'flash' },
              { v: 'pro', l: 'pro' },
              { v: 'flash_lite', l: 'flash_lite' },
            ]
              .map(
                (m) =>
                  `<option value="${m.v}" ${(editingBot?.defaultModel || '') === m.v ? 'selected' : ''}>${m.l}</option>`,
              )
              .join('')}
          </select>
        </label>
      </div>
      <label class="checkbox-row">
        <input type="checkbox" name="enabled" ${(editingBot?.enabled ?? true) ? 'checked' : ''} />
        <span>保存后立即启用长连接</span>
      </label>
      <div class="actions">
        <button type="button" class="btn" data-action="test-bot-form">测试凭据</button>
        <button type="submit" class="btn btn-primary">保存机器人</button>
      </div>
    </form>
  `;

  const wizardHtml =
    showBotWizard || editingBot
      ? `
      <div class="card form-card">
        <div class="card-row" style="margin-bottom: 12px;">
          <div class="card-title">${editingBot ? `编辑机器人：${esc(editingBot.name)}` : '新建飞书机器人'}</div>
          <button class="btn" data-action="close-bot-form">取消</button>
        </div>

        ${
          editingBot
            ? manualPaneHtml
            : `
          <div class="mode-switch">
            <button type="button" class="tab ${wizardMode === 'qr' ? 'active' : ''}" data-action="wizard-mode-qr">📱 扫码一键创建（推荐）</button>
            <button type="button" class="tab ${wizardMode === 'manual' ? 'active' : ''}" data-action="wizard-mode-manual">🔑 已有凭据手动填入</button>
          </div>
          ${wizardMode === 'qr' ? qrPaneHtml : manualPaneHtml}
        `
        }
      </div>`
      : '';

  return `
    <div class="section-header">
      <div>
        <h2>多机器人管理</h2>
        <p class="sub">每个机器人独立持有凭据、长连接和权限边界，可随时增删扩充。</p>
      </div>
      <button class="btn btn-primary" data-action="open-bot-wizard">+ 新建机器人</button>
    </div>
    ${wizardHtml}
    ${listHtml}
  `;
}

function renderBindingsTab(s: DashboardState): string {
  const botOptions = s.bots
    .map((b) => `<option value="${esc(b.id)}">${esc(b.name)} (${esc(b.appId)})</option>`)
    .join('');

  const convOptions = s.conversations
    .map(
      (c) =>
        `<option value="${esc(c.id)}">${esc(c.title)} [${esc(c.id.slice(0, 8))}] (${esc(c.runState.replace('RUN_STATE_', ''))})</option>`,
    )
    .join('');

  const rows =
    s.bindings.length === 0
      ? `<div class="empty-box">暂无会话绑定。你可以在下方绑定本机已有 Antigravity 会话，或在飞书群内 @机器人 发送 <code>/new</code> 自动创建。</div>`
      : s.bindings
          .map((b) => {
            const botName = s.bots.find((x) => x.id === b.botId)?.name || b.botId;
            return `
              <div class="card">
                <div class="card-row">
                  <div>
                    <div class="card-title">
                      ${b.threadId ? '🧵 话题级绑定' : '💬 群级绑定'} · ${esc(b.title || b.conversationId.slice(0, 8))}
                    </div>
                    <div class="meta">
                      机器人: <strong>${esc(botName)}</strong> · Chat ID: <code>${esc(b.chatId)}</code>
                      ${b.threadId ? ` · Thread ID: <code>${esc(b.threadId)}</code>` : ''}
                    </div>
                    <div class="meta">
                      Antigravity 会话: <code>${esc(b.conversationId)}</code> · 桌面端双向同步: <strong>${b.bidirectionalSync ? '开启' : '关闭'}</strong> · 触发方式: <code>${b.triggerMode === 'mention' ? '仅 @ 触发' : '全部消息'}</code>
                    </div>
                  </div>
                  <div class="actions">
                    <button class="btn" data-action="toggle-sync" data-id="${esc(b.id)}">${b.bidirectionalSync ? '关闭同步' : '开启同步'}</button>
                    <button class="btn btn-danger" data-action="delete-binding" data-id="${esc(b.id)}">解绑</button>
                  </div>
                </div>
              </div>`;
          })
          .join('');

  return `
    <div class="section-header">
      <div>
        <h2>混合模式会话绑定</h2>
        <p class="sub">话题级绑定优先于群级绑定；支持把本机已有的 Antigravity 会话直接挂载到飞书群。</p>
      </div>
    </div>
    <div class="card form-card">
      <div class="card-title" style="margin-bottom: 10px;">绑定飞书群/话题到 Antigravity 会话</div>
      <form id="binding-form" class="grid-form">
        <div class="grid-2">
          <label>
            <span>选择机器人</span>
            <select name="botId" required>${botOptions || '<option value="">请先创建机器人</option>'}</select>
          </label>
          <label>
            <span>选择本机 Antigravity 会话</span>
            <select name="conversationSelect" id="conv-select">
              <option value="">-- 手动填写或从列表选择 --</option>
              ${convOptions}
            </select>
          </label>
        </div>
        <div class="grid-2">
          <label>
            <span>Antigravity Conversation ID</span>
            <input name="conversationId" id="conv-id-input" required placeholder="UUID，可从上方下拉选择自动填入" />
          </label>
          <label>
            <span>备注标题（可选）</span>
            <input name="title" placeholder="例如：核心后端重构协作会话" />
          </label>
        </div>
        <div class="grid-2">
          <label>
            <span>飞书群 Chat ID (oc_xxx)</span>
            <input name="chatId" required placeholder="oc_xxxxxxxxxxxx" />
          </label>
          <label>
            <span>飞书话题 Thread ID（留空则为群级绑定）</span>
            <input name="threadId" placeholder="可选：om_xxx 或 omt_xxx" />
          </label>
        </div>
        <div class="grid-2">
          <label class="checkbox-row">
            <input type="checkbox" name="bidirectionalSync" checked />
            <span>默认开启桌面端双向同步</span>
          </label>
          <label>
            <span>触发方式</span>
            <select name="triggerMode">
              <option value="mention" selected>仅 @机器人 触发（推荐）</option>
              <option value="all">无需 @ 直接触发</option>
            </select>
          </label>
        </div>
        <div class="actions">
          <button type="submit" class="btn btn-primary" ${s.bots.length === 0 ? 'disabled' : ''}>保存绑定</button>
        </div>
      </form>
    </div>
    ${rows}
  `;
}

function renderPermissionsTab(s: DashboardState): string {
  const botOptions = s.bots
    .map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`)
    .join('');

  const recentBox =
    s.recentUsers.length > 0
      ? `
      <div class="card">
        <div class="card-title" style="margin-bottom: 8px;">👀 最近在飞书 @ 过机器人的成员（一键快速授权）</div>
        <div class="recent-list">
          ${s.recentUsers
            .map(
              (u) => `
            <div class="recent-row">
              <div>
                <strong>${esc(u.name)}</strong> <code>${esc(u.openId)}</code>
                <span class="meta"> · 群 <code>${esc(u.chatId)}</code></span>
              </div>
              <div class="actions">
                <button class="btn btn-sm" data-action="quick-grant" data-bot="${esc(u.botId)}" data-openid="${esc(u.openId)}" data-name="${esc(u.name)}" data-role="owner">设为 Owner</button>
                <button class="btn btn-sm" data-action="quick-grant" data-bot="${esc(u.botId)}" data-openid="${esc(u.openId)}" data-name="${esc(u.name)}" data-role="admin">设为 Admin</button>
                <button class="btn btn-sm" data-action="quick-grant" data-bot="${esc(u.botId)}" data-openid="${esc(u.openId)}" data-name="${esc(u.name)}" data-role="collaborator">设为 Collaborator</button>
              </div>
            </div>`,
            )
            .join('')}
        </div>
      </div>`
      : '';

  const permRows =
    s.permissions.length === 0
      ? `<div class="empty-box">暂未配置成员权限。建议先添加自己的飞书 Open ID 为 <strong>Owner</strong>，之后也可以直接在飞书群里通过自然语言 <code>@机器人 给 @同事 开协作者权限</code>。</div>`
      : s.permissions
          .map((p) => {
            const botName = s.bots.find((b) => b.id === p.botId)?.name || p.botId;
            return `
              <div class="card">
                <div class="card-row">
                  <div>
                    <div class="card-title">
                      ${esc(p.displayName || p.openId)}
                      <span class="badge ${p.role === 'owner' ? 'badge-success' : p.role === 'admin' ? 'badge-info' : 'badge-muted'}">${esc(p.role.toUpperCase())}</span>
                    </div>
                    <div class="meta">
                      机器人: <strong>${esc(botName)}</strong> · Open ID: <code>${esc(p.openId)}</code> · 范围: <code>${esc(p.scopeType)}:${esc(p.scopeId)}</code>
                    </div>
                  </div>
                  <div class="actions">
                    <button class="btn btn-danger" data-action="delete-perm" data-id="${esc(p.id)}">移除</button>
                  </div>
                </div>
              </div>`;
          })
          .join('');

  return `
    <div class="section-header">
      <div>
        <h2>成员与权限分级</h2>
        <p class="sub">Owner（全权） / Admin（管会话、打断、授协作者、答全部问答） / Collaborator（对话排队、答自己发起的问答）。</p>
      </div>
    </div>
    ${recentBox}
    <div class="card form-card">
      <div class="card-title" style="margin-bottom: 10px;">手动添加或更新权限</div>
      <form id="perm-form" class="grid-form">
        <div class="grid-2">
          <label>
            <span>机器人</span>
            <select name="botId" required>${botOptions || '<option value="">请先创建机器人</option>'}</select>
          </label>
          <label>
            <span>角色</span>
            <select name="role">
              <option value="owner">Owner（所有者）</option>
              <option value="admin">Admin（管理员）</option>
              <option value="collaborator" selected>Collaborator（协作者）</option>
            </select>
          </label>
        </div>
        <div class="grid-2">
          <label>
            <span>飞书用户 Open ID (ou_xxx)</span>
            <input name="openId" required placeholder="ou_xxxxxxxxxxxx" />
          </label>
          <label>
            <span>姓名备注（可选）</span>
            <input name="displayName" placeholder="例如：张三" />
          </label>
        </div>
        <div class="grid-2">
          <label>
            <span>生效范围</span>
            <select name="scopeType">
              <option value="global" selected>全局（该机器人所有群）</option>
              <option value="chat">指定飞书群 (chat_id)</option>
              <option value="binding">指定会话绑定 (binding_id)</option>
            </select>
          </label>
          <label>
            <span>范围 ID（全局填 *）</span>
            <input name="scopeId" value="*" placeholder="* 或 oc_xxx" />
          </label>
        </div>
        <div class="actions">
          <button type="submit" class="btn btn-primary" ${s.bots.length === 0 ? 'disabled' : ''}>保存权限</button>
        </div>
      </form>
    </div>
    ${permRows}
  `;
}

function renderQueueTab(s: DashboardState): string {
  const turnsHtml =
    s.activeTurns.length === 0
      ? `<div class="empty-box">当前没有正在运行的绑定会话。</div>`
      : s.activeTurns
          .map(
            (t) => `
          <div class="card">
            <div class="card-row">
              <div>
                <div class="card-title">🟡 运行中：<code>${esc(t.conversationId)}</code></div>
                <div class="meta">来源: <code>${esc(t.source)}</code> · 发起人: <strong>${esc(t.initiatorName || '桌面端')}</strong> · 打断状态: <code>${esc(t.interruptMode)}</code></div>
              </div>
              <div class="actions">
                <button class="btn" data-action="interrupt-turn" data-conv="${esc(t.conversationId)}">🛑 打断当前</button>
                <button class="btn btn-danger" data-action="abort-turn" data-conv="${esc(t.conversationId)}">⛔ 终止并清空</button>
              </div>
            </div>
          </div>`,
          )
          .join('');

  const qHtml =
    s.pendingQueue.length === 0
      ? `<div class="empty-box">当前没有等待中的排队消息。</div>`
      : s.pendingQueue
          .map(
            (q, i) => `
          <div class="card">
            <div class="card-title">#${i + 1} · ${esc(q.senderName)} → <code>${esc(q.conversationId.slice(0, 8))}</code> ${q.priority > 0 ? '<span class="badge badge-info">优先插队</span>' : ''}</div>
            <div class="meta">${esc(q.content.slice(0, 160))}</div>
          </div>`,
          )
          .join('');

  return `
    <div class="section-header">
      <div>
        <h2>运行状态与串行队列</h2>
        <p class="sub">实时查看各会话执行进度，可在此直接触发「打断当前」或「终止并清空」。</p>
      </div>
    </div>
    <h3>正在执行</h3>
    ${turnsHtml}
    <h3 style="margin-top: 16px;">排队中（${s.pendingQueue.length}）</h3>
    ${qHtml}
  `;
}

function render(): void {
  const root = document.getElementById('root');
  if (!root) return;

  if (!state) {
    root.innerHTML = `<div class="loading">正在加载 agy-feishu 控制台…</div>`;
    return;
  }

  const tabBody =
    currentTab === 'bots'
      ? renderBotsTab(state)
      : currentTab === 'bindings'
        ? renderBindingsTab(state)
        : currentTab === 'permissions'
          ? renderPermissionsTab(state)
          : renderQueueTab(state);

  root.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="brand">
          <h1>agy-feishu</h1>
          <span class="badge ${state.daemonOnline ? 'badge-success' : 'badge-danger'}">
            Sidecar ${state.daemonOnline ? '运行中' : '未连接'}
          </span>
        </div>
        <button class="btn" data-action="refresh">刷新状态</button>
      </header>

      ${toastMsg ? `<div class="toast toast-${toastKind}">${esc(toastMsg)}</div>` : ''}

      <nav class="tabs">
        <button class="tab ${currentTab === 'bots' ? 'active' : ''}" data-tab="bots">🤖 机器人 (${state.bots.length})</button>
        <button class="tab ${currentTab === 'bindings' ? 'active' : ''}" data-tab="bindings">🔗 会话绑定 (${state.bindings.length})</button>
        <button class="tab ${currentTab === 'permissions' ? 'active' : ''}" data-tab="permissions">🛡️ 权限 (${state.permissions.length})</button>
        <button class="tab ${currentTab === 'queue' ? 'active' : ''}" data-tab="queue">⚡ 队列 (${state.activeTurns.length}/${state.pendingQueue.length})</button>
      </nav>

      <main class="content">${tabBody}</main>
    </div>
  `;

  bindDomEvents();
}

function bindDomEvents(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.onclick = () => {
      currentTab = btn.dataset.tab as typeof currentTab;
      render();
    };
  });

  document.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((btn) => {
    btn.onclick = async () => {
      const action = btn.dataset.action;
      if (action === 'refresh') {
        await refresh();
      } else if (action === 'open-bot-wizard') {
        editingBotId = null;
        showBotWizard = true;
        wizardMode = 'qr';
        render();
      } else if (action === 'close-bot-form') {
        stopQrPolling();
        qrSession = null;
        editingBotId = null;
        showBotWizard = false;
        render();
      } else if (action === 'wizard-mode-qr') {
        wizardMode = 'qr';
        render();
      } else if (action === 'wizard-mode-manual') {
        stopQrPolling();
        wizardMode = 'manual';
        render();
      } else if (action === 'reset-qr') {
        stopQrPolling();
        qrSession = null;
        render();
      } else if (action === 'open-qr-link' && qrSession) {
        try {
          await app.openLink({ url: qrSession.verificationUriComplete });
        } catch {
          showToast('请直接用手机飞书扫码，或点击「复制链接」在浏览器打开', 'info');
        }
      } else if (action === 'copy-qr-link' && qrSession) {
        try {
          await navigator.clipboard.writeText(qrSession.verificationUriComplete);
          showToast('已复制创建链接', 'success');
        } catch {
          showToast(qrSession.verificationUriComplete, 'info');
        }
      } else if (action === 'edit-bot') {
        editingBotId = btn.dataset.id || null;
        showBotWizard = false;
        render();
      } else if (action === 'copy-perms-json' && state) {
        try {
          await navigator.clipboard.writeText(state.setupGuide.permissionsJson);
          showToast('已复制飞书批量权限 JSON', 'success');
        } catch {
          showToast('请手动选中上方代码块复制', 'info');
        }
      } else if (action === 'test-bot') {
        const res = await callTool<{ ok: boolean; botName?: string; botOpenId?: string; error?: string }>(
          'app_test_bot',
          { botId: btn.dataset.id },
        );
        if (res) {
          showToast(
            res.ok
              ? `连接成功：${res.botName || 'Bot'} (${res.botOpenId || ''})`
              : `连接失败：${res.error}`,
            res.ok ? 'success' : 'error',
          );
          if (res.ok) await refresh();
        }
      } else if (action === 'test-bot-form') {
        const form = document.getElementById('bot-form') as HTMLFormElement | null;
        if (!form) return;
        const fd = new FormData(form);
        const res = await callTool<{ ok: boolean; botName?: string; botOpenId?: string; error?: string }>(
          'app_test_bot',
          {
            botId: String(fd.get('id') || '') || undefined,
            appId: String(fd.get('appId') || ''),
            appSecret: String(fd.get('appSecret') || ''),
            domain: String(fd.get('domain') || 'feishu'),
          },
        );
        if (res) {
          showToast(
            res.ok
              ? `凭据有效：${res.botName || 'Bot'} (${res.botOpenId || ''})`
              : `验证失败：${res.error}`,
            res.ok ? 'success' : 'error',
          );
        }
      } else if (action === 'toggle-bot' && state) {
        const bot = state.bots.find((b) => b.id === btn.dataset.id);
        if (!bot) return;
        const next = await callTool<DashboardState>('app_save_bot', {
          id: bot.id,
          name: bot.name,
          appId: bot.appId,
          domain: bot.domain,
          defaultModel: bot.defaultModel,
          enabled: !bot.enabled,
        });
        if (next) {
          state = next;
          showToast(bot.enabled ? '已停用机器人' : '已启用机器人', 'success');
        }
      } else if (action === 'delete-bot') {
        const next = await callTool<DashboardState>('app_delete_bot', { botId: btn.dataset.id });
        if (next) {
          state = next;
          showToast('已删除机器人', 'success');
        }
      } else if (action === 'toggle-sync' && state) {
        const b = state.bindings.find((x) => x.id === btn.dataset.id);
        if (!b) return;
        const next = await callTool<DashboardState>('app_save_binding', {
          id: b.id,
          botId: b.botId,
          chatId: b.chatId,
          threadId: b.threadId || undefined,
          conversationId: b.conversationId,
          title: b.title || undefined,
          bidirectionalSync: !b.bidirectionalSync,
          triggerMode: b.triggerMode,
        });
        if (next) {
          state = next;
          showToast('已更新双向同步设置', 'success');
        }
      } else if (action === 'delete-binding') {
        const next = await callTool<DashboardState>('app_delete_binding', {
          bindingId: btn.dataset.id,
        });
        if (next) {
          state = next;
          showToast('已解除绑定', 'success');
        }
      } else if (action === 'quick-grant') {
        const next = await callTool<DashboardState>('app_save_permission', {
          botId: btn.dataset.bot,
          scopeType: 'global',
          scopeId: '*',
          openId: btn.dataset.openid,
          displayName: btn.dataset.name,
          role: btn.dataset.role,
        });
        if (next) {
          state = next;
          showToast(`已将 ${btn.dataset.name} 设为 ${btn.dataset.role}`, 'success');
        }
      } else if (action === 'delete-perm') {
        const next = await callTool<DashboardState>('app_delete_permission', {
          permissionId: btn.dataset.id,
        });
        if (next) {
          state = next;
          showToast('已移除权限', 'success');
        }
      } else if (action === 'interrupt-turn') {
        const next = await callTool<DashboardState>('app_control_turn', {
          conversationId: btn.dataset.conv,
          mode: 'interrupt',
        });
        if (next) {
          state = next;
          showToast('已发送打断信号', 'info');
        }
      } else if (action === 'abort-turn') {
        const next = await callTool<DashboardState>('app_control_turn', {
          conversationId: btn.dataset.conv,
          mode: 'abort_and_clear',
        });
        if (next) {
          state = next;
          showToast('已触发终止并清空队列', 'info');
        }
      }
    };
  });

  const convSelect = document.getElementById('conv-select') as HTMLSelectElement | null;
  const convInput = document.getElementById('conv-id-input') as HTMLInputElement | null;
  if (convSelect && convInput) {
    convSelect.onchange = () => {
      if (convSelect.value) convInput.value = convSelect.value;
    };
  }

  const qrBotForm = document.getElementById('qr-bot-form') as HTMLFormElement | null;
  if (qrBotForm) {
    qrBotForm.onsubmit = async (e) => {
      e.preventDefault();
      if (qrLoading) return;
      const fd = new FormData(qrBotForm);
      qrLoading = true;
      render();
      const res = await callTool<{
        sessionId: string;
        userCode: string;
        verificationUriComplete: string;
        qrSvg: string;
        interval: number;
        domain: 'feishu' | 'lark';
      }>('app_qr_register_begin', {
        name: String(fd.get('name') || '') || undefined,
        domain: String(fd.get('domain') || 'feishu'),
        defaultModel: String(fd.get('defaultModel') || ''),
      });
      qrLoading = false;
      if (res?.sessionId) {
        qrSession = {
          ...res,
          statusText: '📱 请使用手机飞书扫描左侧二维码并点击确认…',
        };
        render();
        scheduleQrPoll(res.interval * 1000);
      } else {
        render();
      }
    };
  }

  const botForm = document.getElementById('bot-form') as HTMLFormElement | null;
  if (botForm) {
    botForm.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(botForm);
      const next = await callTool<DashboardState>('app_save_bot', {
        id: String(fd.get('id') || '') || undefined,
        name: String(fd.get('name') || ''),
        appId: String(fd.get('appId') || ''),
        appSecret: String(fd.get('appSecret') || '') || undefined,
        domain: String(fd.get('domain') || 'feishu'),
        defaultModel: String(fd.get('defaultModel') || ''),
        enabled: fd.get('enabled') === 'on',
      });
      if (next) {
        state = next;
        editingBotId = null;
        showBotWizard = false;
        showToast('机器人配置已保存', 'success');
      }
    };
  }

  const bindingForm = document.getElementById('binding-form') as HTMLFormElement | null;
  if (bindingForm) {
    bindingForm.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(bindingForm);
      const next = await callTool<DashboardState>('app_save_binding', {
        botId: String(fd.get('botId') || ''),
        chatId: String(fd.get('chatId') || ''),
        threadId: String(fd.get('threadId') || '') || undefined,
        conversationId: String(fd.get('conversationId') || ''),
        title: String(fd.get('title') || '') || undefined,
        bidirectionalSync: fd.get('bidirectionalSync') === 'on',
        triggerMode: String(fd.get('triggerMode') || 'mention'),
      });
      if (next) {
        state = next;
        showToast('会话绑定已保存', 'success');
      }
    };
  }

  const permForm = document.getElementById('perm-form') as HTMLFormElement | null;
  if (permForm) {
    permForm.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(permForm);
      const next = await callTool<DashboardState>('app_save_permission', {
        botId: String(fd.get('botId') || ''),
        scopeType: String(fd.get('scopeType') || 'global'),
        scopeId: String(fd.get('scopeId') || '*'),
        openId: String(fd.get('openId') || ''),
        displayName: String(fd.get('displayName') || '') || undefined,
        role: String(fd.get('role') || 'collaborator'),
      });
      if (next) {
        state = next;
        showToast('成员权限已保存', 'success');
      }
    };
  }
}

app.ontoolresult = (result) => {
  if (result.structuredContent) {
    state = result.structuredContent as unknown as DashboardState;
    if (
      state.initialTab &&
      ['bots', 'bindings', 'permissions', 'queue'].includes(state.initialTab)
    ) {
      currentTab = state.initialTab as typeof currentTab;
    }
    if (state.startQrCreate) {
      currentTab = 'bots';
      showBotWizard = true;
      wizardMode = 'qr';
    }
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot(): Promise<void> {
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (!state) {
    await refresh();
  }
}

void boot();
