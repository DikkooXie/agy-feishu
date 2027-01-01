import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

interface FeishuConsoleUrls {
  home: string;
  appHome: string;
}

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
  consoleUrls: FeishuConsoleUrls;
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
  initialTab?: string | null;
  startQrCreate?: boolean;
  detectedConversationId?: string | null;
  compact?: boolean;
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

interface FeishuChatItem {
  chatId: string;
  name: string;
  description: string;
  chatMode: string;
}

interface FeishuThreadItem {
  threadId: string;
  messageId: string;
  preview: string;
  createTime: string;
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

// ---- Crisp Uniform SVG Icons (1.65px stroke) ----
const ICONS = {
  brand: `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3L3 8l9 5 9-5-9-5z"/><path d="M3 16l9 5 9-5"/><path d="M3 12l9 5 9-5"/></svg>`,
  bot: `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="12" rx="3"/><path d="M12 4v4"/><circle cx="9" cy="14" r="1"/><circle cx="15" cy="14" r="1"/></svg>`,
  link: `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`,
  shield: `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 4v5c0 5-3.5 8.5-7 9-3.5-.5-7-4-7-9V7l7-4z"/></svg>`,
  activity: `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>`,
  external: `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3h7v7"/><path d="M10 14L21 3"/><path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"/></svg>`,
  refresh: `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>`,
  plus: `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`,
  qr: `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14v3h-3M14 20h7"/></svg>`,
  key: `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="15.5" r="4.5"/><path d="M21 2l-9.6 9.6"/><path d="M15.5 7.5l3 3"/></svg>`,
  group: `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
  thread: `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`,
  stop: `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>`,
  chevron: `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>`,
};

let state: DashboardState | null = null;
let isInConversationPane = false;
let currentTab: 'bots' | 'bindings' | 'permissions' | 'queue' = 'bindings';
let editingBotId: string | null = null;
let showBotWizard = false;
let wizardMode: 'qr' | 'manual' = 'qr';
let qrSession: QrWizardSession | null = null;
let qrPollTimer: number | null = null;
let qrLoading = false;
let showAddPermForm = false;

// Visual Binding Picker State
let bindBotId = '';
let bindConvId = '';
let bindChatId = '';
let bindScope: 'chat' | 'thread' = 'chat';
let bindThreadId = '';
let bindSync = true;
let bindTrigger: 'mention' | 'all' = 'mention';
let chatSearchQuery = '';
let showCreateGroupBox = false;
let creatingGroup = false;
let feishuChatsByBot: Record<
  string,
  { loading: boolean; loaded: boolean; chats: FeishuChatItem[]; error?: string }
> = {};
let feishuThreadsByChat: Record<
  string,
  { loading: boolean; loaded: boolean; threads: FeishuThreadItem[]; error?: string }
> = {};

let toastMsg = '';
let toastKind: 'info' | 'success' | 'error' = 'info';

const app = new App({ name: 'agy-feishu', version: '0.1.0' }, {});

function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg: string, kind: 'info' | 'success' | 'error' = 'info'): void {
  toastMsg = msg;
  toastKind = kind;
  render();
  window.setTimeout(() => {
    if (toastMsg === msg) {
      toastMsg = '';
      render();
    }
  }, 4000);
}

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
      const ownerNote = res.autoOwnerOpenId ? '，并已自动设你为 Owner' : '';
      showToast(`机器人「${res.createdBotName || '新机器人'}」已上线${ownerNote}`, 'success');
      return;
    }

    if (res.status === 'pending') {
      qrSession.statusText = '等待手机飞书扫码确认…';
      render();
      scheduleQrPoll(qrSession.interval * 1000);
      return;
    }

    if (res.status === 'slow_down') {
      qrSession.interval = Math.min(15, qrSession.interval + 3);
      scheduleQrPoll(qrSession.interval * 1000);
      return;
    }

    stopQrPolling();
    qrSession.statusText = res.error || '创建未完成，请重新生成二维码。';
    render();
  }, delayMs);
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
        '操作失败';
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
    ensureBindingDefaults(next);
    render();
  }
}

function ensureBindingDefaults(s: DashboardState): void {
  if (!bindBotId || !s.bots.some((b) => b.id === bindBotId)) {
    const preferred = s.bots.find((b) => b.enabled) || s.bots[0];
    bindBotId = preferred?.id || '';
  }
  if (!bindConvId || !s.conversations.some((c) => c.id === bindConvId)) {
    bindConvId = s.detectedConversationId || s.conversations[0]?.id || '';
  }
}

async function loadFeishuChats(botId: string, force = false): Promise<void> {
  if (!botId) return;
  const existing = feishuChatsByBot[botId];
  if (existing?.loading) return;
  if (existing?.loaded && !force) return;

  feishuChatsByBot[botId] = {
    loading: true,
    loaded: Boolean(existing?.loaded),
    chats: existing?.chats || [],
  };
  render();

  const res = await callTool<{ ok: boolean; chats: FeishuChatItem[]; error?: string }>(
    'app_list_feishu_chats',
    { botId },
  );
  if (res) {
    feishuChatsByBot[botId] = {
      loading: false,
      loaded: true,
      chats: res.chats || [],
      error: res.ok ? undefined : res.error,
    };
    if (!bindChatId && res.chats?.length === 1) {
      bindChatId = res.chats[0].chatId;
    }
  } else {
    feishuChatsByBot[botId] = {
      loading: false,
      loaded: true,
      chats: [],
      error: '拉取飞书群列表失败',
    };
  }
  render();
}

async function loadFeishuThreads(botId: string, chatId: string, force = false): Promise<void> {
  if (!botId || !chatId) return;
  const key = `${botId}:${chatId}`;
  const existing = feishuThreadsByChat[key];
  if (existing?.loading) return;
  if (existing?.loaded && !force) return;

  feishuThreadsByChat[key] = {
    loading: true,
    loaded: Boolean(existing?.loaded),
    threads: existing?.threads || [],
  };
  render();

  const res = await callTool<{ ok: boolean; threads: FeishuThreadItem[]; error?: string }>(
    'app_list_feishu_threads',
    { botId, chatId },
  );
  feishuThreadsByChat[key] = res
    ? { loading: false, loaded: true, threads: res.threads || [], error: res.ok ? undefined : res.error }
    : { loading: false, loaded: true, threads: [], error: '拉取话题失败' };
  render();
}

function renderStatusBadge(status: string): string {
  const map: Record<string, { label: string; cls: string }> = {
    connected: { label: '在线', cls: 'badge-success' },
    connecting: { label: '连接中', cls: 'badge-info' },
    disconnected: { label: '已停用', cls: 'badge-muted' },
    error: { label: '异常', cls: 'badge-danger' },
  };
  const m = map[status] || { label: status, cls: 'badge-muted' };
  return `<span class="badge ${m.cls}">${esc(m.label)}</span>`;
}

// ---- Tab 1: Bindings ----
function renderBindingsTab(s: DashboardState): string {
  ensureBindingDefaults(s);

  if (s.bots.length === 0) {
    return `
      <div class="empty">
        <div class="empty-title">还没有接入飞书机器人</div>
        <div class="empty-desc">先通过手机飞书扫码创建一个机器人，即可在这里直接点选群聊并挂载 Antigravity 会话。</div>
        <div style="margin-top: 14px;">
          <button class="btn btn-primary" data-action="go-create-bot">${ICONS.qr} 扫码新建机器人</button>
        </div>
      </div>
    `;
  }

  const selectedBot = s.bots.find((b) => b.id === bindBotId) || s.bots[0];
  const chatCache = feishuChatsByBot[selectedBot.id];
  const allChats = chatCache?.chats || [];
  const filteredChats = chatSearchQuery.trim()
    ? allChats.filter(
        (c) =>
          c.name.toLowerCase().includes(chatSearchQuery.trim().toLowerCase()) ||
          c.description.toLowerCase().includes(chatSearchQuery.trim().toLowerCase()),
      )
    : allChats;

  const selectedChat = allChats.find((c) => c.chatId === bindChatId) || null;
  const selectedConv = s.conversations.find((c) => c.id === bindConvId) || null;

  const botOptions = s.bots
    .map(
      (b) =>
        `<option value="${esc(b.id)}" ${b.id === selectedBot.id ? 'selected' : ''}>${esc(b.name)}${b.botName ? ` (${esc(b.botName)})` : ''}</option>`,
    )
    .join('');

  const convOptions = s.conversations
    .map((c, idx) => {
      const prefix =
        s.detectedConversationId && c.id === s.detectedConversationId
          ? '当前会话 · '
          : idx === 0
            ? '最近活跃 · '
            : '';
      return `<option value="${esc(c.id)}" ${c.id === bindConvId ? 'selected' : ''}>${prefix}${esc(c.title)}</option>`;
    })
    .join('');

  let groupListHtml = '';
  if (chatCache?.loading) {
    groupListHtml = `
      <div class="panel-plain form-stack" style="gap: 10px;">
        <div class="skeleton" style="width: 48%;"></div>
        <div class="skeleton" style="width: 72%;"></div>
        <div class="skeleton" style="width: 38%;"></div>
      </div>`;
  } else if (chatCache?.error) {
    groupListHtml = `
      <div class="empty">
        <div class="empty-title">拉取群列表失败</div>
        <div class="empty-desc">${esc(chatCache.error)}</div>
        <div style="margin-top: 10px;">
          <button type="button" class="btn btn-sm" data-action="refresh-chats">${ICONS.refresh} 重试</button>
        </div>
      </div>`;
  } else if (allChats.length === 0) {
    groupListHtml = `
      <div class="empty">
        <div class="empty-title">机器人「${esc(selectedBot.botName || selectedBot.name)}」尚未加入群聊</div>
        <div class="empty-desc">在飞书把该机器人拉进已有群后点「刷新」，或直接点击「新建协作群」。</div>
      </div>`;
  } else {
    groupListHtml = `
      ${
        allChats.length > 5
          ? `<input id="chat-search-input" class="input" style="margin-bottom: 8px;" placeholder="搜索飞书群名称…" value="${esc(chatSearchQuery)}" />`
          : ''
      }
      <div class="picker-list">
        ${filteredChats
          .map((c) => {
            const isSelected = c.chatId === bindChatId;
            const existingBind = s.bindings.find(
              (b) => b.botId === selectedBot.id && b.chatId === c.chatId && !b.threadId,
            );
            return `
              <button type="button" class="picker-row ${isSelected ? 'selected' : ''}" data-action="pick-chat" data-chatid="${esc(c.chatId)}">
                <div class="picker-left">
                  <span class="radio-ring"></span>
                  <div style="min-width: 0; flex: 1;">
                    <div class="picker-name">${esc(c.name)}</div>
                    ${c.description ? `<div class="picker-desc">${esc(c.description)}</div>` : ''}
                  </div>
                </div>
                <div class="actions" style="flex-shrink: 0;">
                  ${c.chatMode === 'topic' ? '<span class="badge badge-muted">话题群</span>' : ''}
                  ${existingBind ? '<span class="badge badge-success">已绑定</span>' : ''}
                </div>
              </button>`;
          })
          .join('')}
      </div>`;
  }

  const threadKey = `${selectedBot.id}:${bindChatId}`;
  const threadCache = feishuThreadsByChat[threadKey];
  let threadHtml = '';
  if (bindChatId && bindScope === 'thread') {
    if (threadCache?.loading) {
      threadHtml = `<div class="skeleton" style="width: 60%;"></div>`;
    } else if (threadCache?.error) {
      threadHtml = `<div class="error-text">${esc(threadCache.error)}</div>`;
    } else if ((threadCache?.threads || []).length === 0) {
      threadHtml = `<div class="section-sub">该群暂无可选话题，可先在群内发一条消息后刷新，或改为绑定整个群。</div>`;
    } else {
      threadHtml = `
        <div class="picker-list">
          ${(threadCache?.threads || [])
            .map(
              (t) => `
              <button type="button" class="picker-row ${bindThreadId === t.threadId ? 'selected' : ''}" data-action="pick-thread" data-threadid="${esc(t.threadId)}">
                <div class="picker-left">
                  <span class="radio-ring"></span>
                  <div class="picker-name">${esc(t.preview)}</div>
                </div>
                <span class="mono">${esc(t.threadId.slice(0, 12))}</span>
              </button>`,
            )
            .join('')}
        </div>`;
    }
  }

  const canSubmit =
    Boolean(selectedBot?.id) &&
    Boolean(bindConvId) &&
    Boolean(bindChatId) &&
    (bindScope === 'chat' || Boolean(bindThreadId));

  const boundRows =
    s.bindings.length === 0
      ? `<div class="empty"><div class="empty-desc">暂无已绑定会话。在上方选好 Antigravity 会话与飞书群后点「确认绑定」即可。</div></div>`
      : `
        <div class="list">
          ${s.bindings
            .map((b) => {
              const botName = s.bots.find((x) => x.id === b.botId)?.name || b.botId;
              const convTitle =
                s.conversations.find((c) => c.id === b.conversationId)?.title ||
                b.conversationId.slice(0, 8);
              const chatName =
                feishuChatsByBot[b.botId]?.chats.find((c) => c.chatId === b.chatId)?.name ||
                b.title ||
                b.chatId;
              return `
                <div class="list-row">
                  <div class="row-main">
                    <div class="row-title">
                      <span>${esc(chatName)}</span>
                      <span style="color: var(--fg-muted); font-weight: 400;">↔</span>
                      <span>${esc(convTitle)}</span>
                    </div>
                    <div class="row-meta">
                      <span>机器人 ${esc(botName)}</span>
                      <span>·</span>
                      <span>${b.threadId ? '话题级绑定' : '群级绑定'}</span>
                      <span>·</span>
                      <span>${b.bidirectionalSync ? '双向同步已开' : '双向同步已关'}</span>
                    </div>
                  </div>
                  <div class="actions">
                    <button class="btn btn-sm btn-ghost" data-action="toggle-sync" data-id="${esc(b.id)}">${b.bidirectionalSync ? '关闭同步' : '开启同步'}</button>
                    <button class="btn btn-sm btn-danger-ghost" data-action="delete-binding" data-id="${esc(b.id)}">解绑</button>
                  </div>
                </div>`;
            })
            .join('')}
        </div>`;

  return `
    <div class="section">
      <div class="panel form-stack">
        <div class="field-grid">
          <label class="field">
            <span class="field-label">Antigravity 会话</span>
            <select id="visual-conv-select" class="select">${convOptions || '<option value="">暂无本地会话</option>'}</select>
          </label>
          <label class="field">
            <span class="field-label">飞书机器人</span>
            <select id="visual-bot-select" class="select">${botOptions}</select>
          </label>
        </div>

        <div>
          <div class="picker-toolbar">
            <span class="field-label">目标飞书群</span>
            <div class="actions">
              <button type="button" class="btn btn-sm btn-ghost" data-action="refresh-chats">${ICONS.refresh} 刷新</button>
              <button type="button" class="btn btn-sm" data-action="toggle-create-group">${ICONS.plus} 新建协作群</button>
            </div>
          </div>

          ${
            showCreateGroupBox
              ? `
            <form id="create-chat-form" class="inline-create">
              <input name="groupName" class="input" required placeholder="输入新飞书群名称…" value="${esc(selectedConv ? `AGY · ${selectedConv.title.slice(0, 18)}` : 'Antigravity 协作群')}" />
              <button type="submit" class="btn btn-primary btn-sm" ${creatingGroup ? 'disabled' : ''}>${creatingGroup ? '创建中…' : '创建并选中'}</button>
              <button type="button" class="btn btn-sm btn-ghost" data-action="toggle-create-group">取消</button>
            </form>`
              : ''
          }

          ${groupListHtml}
        </div>

        ${
          bindChatId
            ? `
          <div class="opt-row">
            <div class="segmented">
              <button type="button" class="seg-btn ${bindScope === 'chat' ? 'active' : ''}" data-action="bind-scope-chat">${ICONS.group} 整个群</button>
              <button type="button" class="seg-btn ${bindScope === 'thread' ? 'active' : ''}" data-action="bind-scope-thread">${ICONS.thread} 指定话题</button>
            </div>
            <div class="actions">
              <label class="checkbox-inline">
                <input type="checkbox" id="visual-sync-check" ${bindSync ? 'checked' : ''} />
                <span>桌面端双向同步</span>
              </label>
              <select id="visual-trigger-select" class="select" style="width: auto; height: 28px; font-size: 12px;">
                <option value="mention" ${bindTrigger === 'mention' ? 'selected' : ''}>仅 @ 触发</option>
                <option value="all" ${bindTrigger === 'all' ? 'selected' : ''}>全部消息</option>
              </select>
            </div>
          </div>
          ${threadHtml}`
            : ''
        }

        <div class="action-bar">
          <button type="button" class="btn btn-primary" data-action="save-visual-binding" ${canSubmit ? '' : 'disabled'}>
            ${ICONS.link} ${selectedChat ? `绑定到「${esc(selectedChat.name)}」` : '请先选择飞书群'}
          </button>
        </div>

        <details class="disclosure" style="margin: 0;">
          <summary>${ICONS.chevron} 手动输入 ID</summary>
          <form id="binding-form" class="disclosure-body form-stack">
            <input type="hidden" name="botId" value="${esc(selectedBot.id)}" />
            <div class="field-grid">
              <label class="field">
                <span class="field-label">Conversation ID</span>
                <input name="conversationId" class="input mono" required value="${esc(bindConvId)}" />
              </label>
              <label class="field">
                <span class="field-label">Chat ID (oc_xxx)</span>
                <input name="chatId" class="input mono" required value="${esc(bindChatId)}" />
              </label>
            </div>
            <div class="field-grid">
              <label class="field">
                <span class="field-label">Thread ID（可选）</span>
                <input name="threadId" class="input mono" value="${esc(bindThreadId)}" />
              </label>
              <label class="field">
                <span class="field-label">备注名（可选）</span>
                <input name="title" class="input" />
              </label>
            </div>
            <input type="hidden" name="bidirectionalSync" value="on" />
            <input type="hidden" name="triggerMode" value="mention" />
            <div><button type="submit" class="btn btn-sm">保存手动绑定</button></div>
          </form>
        </details>
      </div>
    </div>

    <div class="section">
      <div class="section-head">
        <h2 class="section-title">已绑定会话（${s.bindings.length}）</h2>
      </div>
      ${boundRows}
    </div>
  `;
}

// ---- Tab 2: Bots ----
function renderBotsTab(s: DashboardState): string {
  const editingBot = editingBotId ? s.bots.find((b) => b.id === editingBotId) || null : null;

  const qrPaneHtml = qrSession
    ? `
      <div class="qr-layout">
        <div class="qr-frame">${qrSession.qrSvg}</div>
        <div class="qr-copy">
          <div class="qr-headline">${esc(qrSession.statusText)}</div>
          <div class="row-meta" style="margin-bottom: 12px;">
            <span>确认码</span>
            <span class="badge badge-muted mono">${esc(qrSession.userCode)}</span>
          </div>
          <div class="actions">
            <button type="button" class="btn btn-primary btn-sm" data-action="open-qr-link">${ICONS.external} 浏览器打开</button>
            <button type="button" class="btn btn-sm" data-action="copy-qr-link">复制链接</button>
            <button type="button" class="btn btn-sm btn-ghost" data-action="reset-qr">重新生成</button>
          </div>
        </div>
      </div>`
    : `
      <form id="qr-bot-form" class="form-stack">
        <div class="field-grid">
          <label class="field">
            <span class="field-label">备注名（可选，默认使用飞书机器人名）</span>
            <input name="name" class="input" placeholder="例如：研发助手" />
          </label>
          <label class="field">
            <span class="field-label">服务区域</span>
            <select name="domain" class="select">
              <option value="feishu" selected>飞书国内版 (feishu.cn)</option>
              <option value="lark">Lark 国际版 (larksuite.com)</option>
            </select>
          </label>
        </div>

        <details class="disclosure">
          <summary>${ICONS.chevron} 高级选项</summary>
          <div class="disclosure-body">
            <label class="field">
              <span class="field-label">新建会话默认模型（挂载已有会话时始终跟随原会话模型）</span>
              <select name="defaultModel" class="select">
                <option value="" selected>跟随 Antigravity 默认</option>
                <option value="flash">flash</option>
                <option value="pro">pro</option>
                <option value="flash_lite">flash_lite</option>
              </select>
            </label>
          </div>
        </details>

        <div>
          <button type="submit" class="btn btn-primary" ${qrLoading ? 'disabled' : ''}>
            ${ICONS.qr} ${qrLoading ? '正在生成二维码…' : '生成飞书扫码创建二维码'}
          </button>
        </div>
      </form>`;

  const manualPaneHtml = `
    <form id="bot-form" class="form-stack">
      <input type="hidden" name="id" value="${esc(editingBot?.id || '')}" />
      <div class="field-grid">
        <label class="field">
          <span class="field-label">机器人名称</span>
          <input name="name" class="input" required placeholder="例如：研发协作机器人" value="${esc(editingBot?.name || '')}" />
        </label>
        <label class="field">
          <span class="field-label">App ID</span>
          <input name="appId" class="input mono" required placeholder="cli_xxxxxxxxxxxx" value="${esc(editingBot?.appId || '')}" />
        </label>
      </div>
      <div class="field-grid">
        <label class="field">
          <span class="field-label">App Secret（存入系统钥匙串，对模型不可见）</span>
          <input name="appSecret" class="input" type="password" ${editingBot ? '' : 'required'} placeholder="${editingBot ? '留空保持不变' : '输入飞书 App Secret'}" />
        </label>
        <label class="field">
          <span class="field-label">服务区域</span>
          <select name="domain" class="select">
            <option value="feishu" ${(editingBot?.domain || 'feishu') === 'feishu' ? 'selected' : ''}>飞书国内版</option>
            <option value="lark" ${editingBot?.domain === 'lark' ? 'selected' : ''}>Lark 国际版</option>
          </select>
        </label>
      </div>
      <div class="opt-row">
        <label class="checkbox-inline">
          <input type="checkbox" name="enabled" ${(editingBot?.enabled ?? true) ? 'checked' : ''} />
          <span>保存后立即启用长连接</span>
        </label>
        <div class="actions">
          <button type="button" class="btn btn-sm" data-action="test-bot-form">测试连接</button>
          <button type="submit" class="btn btn-primary btn-sm">保存机器人</button>
        </div>
      </div>
      <details class="disclosure">
        <summary>${ICONS.chevron} 手动配置权限 JSON 模板</summary>
        <div class="disclosure-body">
          <div class="picker-toolbar">
            <span class="section-sub">在飞书开放平台 → 权限管理 → 批量导入权限</span>
            <button type="button" class="btn btn-sm" data-action="copy-perms-json">复制 JSON</button>
          </div>
          <pre class="code-block">${esc(s.setupGuide.permissionsJson)}</pre>
        </div>
      </details>
    </form>`;

  const wizardSection =
    showBotWizard || editingBot
      ? `
      <div class="section">
        <div class="panel form-stack">
          <div class="section-head" style="margin-bottom: 0;">
            <div class="section-title">${editingBot ? `编辑「${esc(editingBot.name)}」` : '新建飞书机器人'}</div>
            <button type="button" class="btn btn-sm btn-ghost" data-action="close-bot-form">取消</button>
          </div>
          ${
            editingBot
              ? manualPaneHtml
              : `
            <div class="segmented" style="align-self: flex-start;">
              <button type="button" class="seg-btn ${wizardMode === 'qr' ? 'active' : ''}" data-action="wizard-mode-qr">${ICONS.qr} 扫码一键创建</button>
              <button type="button" class="seg-btn ${wizardMode === 'manual' ? 'active' : ''}" data-action="wizard-mode-manual">${ICONS.key} 已有凭据接入</button>
            </div>
            ${wizardMode === 'qr' ? qrPaneHtml : manualPaneHtml}`
          }
        </div>
      </div>`
      : '';

  const botRows =
    s.bots.length === 0
      ? `
        <div class="empty">
          <div class="empty-title">暂无飞书机器人</div>
          <div class="empty-desc">支持接入多个机器人并按团队/项目分别管理权限，点击右上角「新建机器人」开始。</div>
        </div>`
      : `
        <div class="list">
          ${s.bots
            .map(
              (b) => `
            <div class="list-row">
              <div class="row-main">
                <div class="row-title">
                  <span>${esc(b.name)}</span>
                  ${renderStatusBadge(b.status)}
                  ${b.botName && b.botName !== b.name ? `<span class="badge badge-muted">${esc(b.botName)}</span>` : ''}
                </div>
                <div class="row-meta">
                  <span class="mono">${esc(b.appId)}</span>
                  <span>·</span>
                  <span>${b.domain === 'lark' ? 'Lark' : '飞书'}</span>
                  <span>·</span>
                  <span class="mono">${esc(b.maskedSecret)}</span>
                </div>
                ${b.lastError ? `<div class="error-text">${esc(b.lastError)}</div>` : ''}
              </div>
              <div class="actions">
                <button class="btn btn-sm btn-ghost" data-action="sync-slash" data-id="${esc(b.id)}" title="同步飞书客户端 / 命令补全菜单">同步 / 菜单</button>
                <button class="btn btn-sm btn-ghost" data-action="open-url" data-url="${esc(b.consoleUrls.appHome)}">${ICONS.external} 应用后台</button>
                <button class="btn btn-sm btn-ghost" data-action="test-bot" data-id="${esc(b.id)}">测试</button>
                <button class="btn btn-sm btn-ghost" data-action="toggle-bot" data-id="${esc(b.id)}">${b.enabled ? '停用' : '启用'}</button>
                <button class="btn btn-sm btn-ghost" data-action="edit-bot" data-id="${esc(b.id)}">编辑</button>
                <button class="btn btn-sm btn-danger-ghost" data-action="delete-bot" data-id="${esc(b.id)}">删除</button>
              </div>
            </div>`,
            )
            .join('')}
        </div>`;

  return `
    <div class="section">
      <div class="section-head">
        <div>
          <h2 class="section-title">已接入机器人</h2>
          <p class="section-sub">每个机器人独立维护长连接与成员权限，支持多机器人隔离。</p>
        </div>
        ${
          !showBotWizard && !editingBot
            ? `<button class="btn btn-primary btn-sm" data-action="open-bot-wizard">${ICONS.plus} 新建机器人</button>`
            : ''
        }
      </div>
      ${wizardSection}
      ${botRows}
    </div>
  `;
}

// ---- Tab 3: Permissions ----
function renderPermissionsTab(s: DashboardState): string {
  const botOptions = s.bots
    .map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`)
    .join('');

  const recentSection =
    s.recentUsers.length > 0
      ? `
      <div class="section">
        <div class="section-head">
          <div>
            <h2 class="section-title">最近来访成员</h2>
            <p class="section-sub">在飞书 @ 过机器人的成员会自动出现在这里，一键赋予角色。</p>
          </div>
        </div>
        <div class="list">
          ${s.recentUsers
            .map(
              (u) => `
            <div class="list-row">
              <div class="row-main">
                <div class="row-title">${esc(u.name)}</div>
                <div class="row-meta"><span class="mono">${esc(u.openId)}</span></div>
              </div>
              <div class="actions">
                <button class="btn btn-sm btn-ghost" data-action="quick-grant" data-bot="${esc(u.botId)}" data-openid="${esc(u.openId)}" data-name="${esc(u.name)}" data-role="collaborator">协作者</button>
                <button class="btn btn-sm btn-ghost" data-action="quick-grant" data-bot="${esc(u.botId)}" data-openid="${esc(u.openId)}" data-name="${esc(u.name)}" data-role="admin">Admin</button>
                <button class="btn btn-sm" data-action="quick-grant" data-bot="${esc(u.botId)}" data-openid="${esc(u.openId)}" data-name="${esc(u.name)}" data-role="owner">Owner</button>
              </div>
            </div>`,
            )
            .join('')}
        </div>
      </div>`
      : '';

  const addPermSection = showAddPermForm
    ? `
      <div class="section">
        <form id="perm-form" class="panel form-stack">
          <div class="section-head" style="margin-bottom: 0;">
            <span class="section-title">添加成员权限</span>
            <button type="button" class="btn btn-sm btn-ghost" data-action="toggle-add-perm">取消</button>
          </div>
          <div class="field-grid">
            <label class="field">
              <span class="field-label">机器人</span>
              <select name="botId" class="select" required>${botOptions}</select>
            </label>
            <label class="field">
              <span class="field-label">角色</span>
              <select name="role" class="select">
                <option value="collaborator" selected>Collaborator（对话与回答自己发起的问答）</option>
                <option value="admin">Admin（管会话、打断、授协作者、答全部问答）</option>
                <option value="owner">Owner（全部权限）</option>
              </select>
            </label>
          </div>
          <div class="field-grid">
            <label class="field">
              <span class="field-label">飞书 Open ID</span>
              <input name="openId" class="input mono" required placeholder="ou_xxxxxxxxxxxx" />
            </label>
            <label class="field">
              <span class="field-label">姓名备注（可选）</span>
              <input name="displayName" class="input" placeholder="例如：张三" />
            </label>
          </div>
          <div class="field-grid">
            <label class="field">
              <span class="field-label">生效范围</span>
              <select name="scopeType" class="select">
                <option value="global" selected>全局（该机器人所有群）</option>
                <option value="chat">指定群 (chat_id)</option>
                <option value="binding">指定绑定 (binding_id)</option>
              </select>
            </label>
            <label class="field">
              <span class="field-label">范围 ID</span>
              <input name="scopeId" class="input mono" value="*" />
            </label>
          </div>
          <div>
            <button type="submit" class="btn btn-primary btn-sm" ${s.bots.length === 0 ? 'disabled' : ''}>保存权限</button>
          </div>
        </form>
      </div>`
    : '';

  const roleBadge = (role: string) =>
    role === 'owner'
      ? '<span class="badge badge-success">Owner</span>'
      : role === 'admin'
        ? '<span class="badge badge-info">Admin</span>'
        : '<span class="badge badge-muted">Collaborator</span>';

  const permRows =
    s.permissions.length === 0
      ? `
        <div class="empty">
          <div class="empty-title">暂未配置成员权限</div>
          <div class="empty-desc">扫码创建机器人会自动将你设为 Owner；也可以在飞书群里直接 @机器人 用自然语言授权其他同事。</div>
        </div>`
      : `
        <div class="list">
          ${s.permissions
            .map((p) => {
              const botName = s.bots.find((b) => b.id === p.botId)?.name || p.botId;
              return `
                <div class="list-row">
                  <div class="row-main">
                    <div class="row-title">
                      <span>${esc(p.displayName || p.openId)}</span>
                      ${roleBadge(p.role)}
                    </div>
                    <div class="row-meta">
                      <span>${esc(botName)}</span>
                      <span>·</span>
                      <span class="mono">${esc(p.openId)}</span>
                      <span>·</span>
                      <span>${p.scopeType === 'global' ? '全局' : `${p.scopeType}:${p.scopeId}`}</span>
                    </div>
                  </div>
                  <div class="actions">
                    <button class="btn btn-sm btn-danger-ghost" data-action="delete-perm" data-id="${esc(p.id)}">移除</button>
                  </div>
                </div>`;
            })
            .join('')}
        </div>`;

  return `
    ${recentSection}
    <div class="section">
      <div class="section-head">
        <div>
          <h2 class="section-title">成员与角色</h2>
          <p class="section-sub">也可在飞书群内直接 @机器人 说「给 @张三 开协作者权限」。</p>
        </div>
        ${
          !showAddPermForm && s.bots.length > 0
            ? `<button class="btn btn-sm" data-action="toggle-add-perm">${ICONS.plus} 添加成员</button>`
            : ''
        }
      </div>
      ${addPermSection}
      ${permRows}
    </div>
  `;
}

// ---- Tab 4: Queue ----
function renderQueueTab(s: DashboardState): string {
  const convName = (id: string) =>
    s.conversations.find((c) => c.id === id)?.title || id.slice(0, 8);

  const turnsHtml =
    s.activeTurns.length === 0
      ? `<div class="empty"><div class="empty-desc">当前没有正在运行的绑定会话。</div></div>`
      : `
        <div class="list">
          ${s.activeTurns
            .map(
              (t) => `
            <div class="list-row">
              <div class="row-main">
                <div class="row-title">
                  <span class="dot dot-pulse"></span>
                  <span>${esc(convName(t.conversationId))}</span>
                  <span class="badge badge-info">${t.source === 'feishu' ? '飞书触发' : '桌面端'}</span>
                </div>
                <div class="row-meta">
                  <span>发起人 ${esc(t.initiatorName || '桌面端')}</span>
                  ${t.interruptMode !== 'none' ? `<span>·</span><span class="badge badge-warn">中止中 (${esc(t.interruptMode)})</span>` : ''}
                </div>
              </div>
              <div class="actions">
                <button class="btn btn-sm" data-action="interrupt-turn" data-conv="${esc(t.conversationId)}">${ICONS.stop} 打断当前</button>
                <button class="btn btn-sm btn-danger" data-action="abort-turn" data-conv="${esc(t.conversationId)}">终止并清空</button>
              </div>
            </div>`,
            )
            .join('')}
        </div>`;

  const qHtml =
    s.pendingQueue.length === 0
      ? `<div class="empty"><div class="empty-desc">当前没有等待中的排队消息。</div></div>`
      : `
        <div class="list">
          ${s.pendingQueue
            .map(
              (q, i) => `
            <div class="list-row">
              <div class="row-main">
                <div class="row-title">
                  <span class="mono">#${i + 1}</span>
                  <span>${esc(q.senderName)}</span>
                  <span style="color: var(--fg-muted); font-weight: 400;">→</span>
                  <span>${esc(convName(q.conversationId))}</span>
                  ${q.priority > 0 ? '<span class="badge badge-info">插队</span>' : ''}
                </div>
                <div class="row-meta">${esc(q.content.slice(0, 120))}</div>
              </div>
            </div>`,
            )
            .join('')}
        </div>`;

  return `
    <div class="section">
      <div class="section-head">
        <h2 class="section-title">运行中（${s.activeTurns.length}）</h2>
      </div>
      ${turnsHtml}
    </div>
    <div class="section">
      <div class="section-head">
        <h2 class="section-title">排队中（${s.pendingQueue.length}）</h2>
      </div>
      ${qHtml}
    </div>
  `;
}

// ---- Root Render ----
function render(): void {
  const root = document.getElementById('root');
  if (!root) return;

  if (!state) {
    root.innerHTML = `
      <div class="shell" style="padding-top: 24px;">
        <div class="form-stack">
          <div class="skeleton" style="width: 180px; height: 22px;"></div>
          <div class="skeleton" style="width: 100%; height: 120px; border-radius: 10px;"></div>
          <div class="skeleton" style="width: 100%; height: 64px; border-radius: 10px;"></div>
        </div>
      </div>`;
    return;
  }

  const activeBot =
    state.bots.find((b) => b.id === bindBotId) || state.bots.find((b) => b.enabled) || state.bots[0];
  const appHome = activeBot?.consoleUrls?.appHome || 'https://open.feishu.cn/app';

  const tabBody =
    currentTab === 'bindings'
      ? renderBindingsTab(state)
      : currentTab === 'bots'
        ? renderBotsTab(state)
        : currentTab === 'permissions'
          ? renderPermissionsTab(state)
          : renderQueueTab(state);

  root.innerHTML = `
    <div class="shell">
      <header class="header">
        <div class="header-top">
          <div class="brand">
            <span class="brand-mark">${ICONS.brand}</span>
            <span class="brand-name">agy-feishu</span>
            <span class="status-pill">
              <span class="dot ${state.daemonOnline ? 'dot-online' : 'dot-offline'}"></span>
              ${state.daemonOnline ? '服务运行中' : '服务离线'}
            </span>
          </div>
          <div class="header-actions">
            <button class="btn btn-sm btn-ghost" data-action="open-url" data-url="${esc(appHome)}" title="打开飞书应用管理后台首页">
              ${ICONS.external} 飞书应用后台
            </button>
            <button class="btn btn-sm btn-ghost" data-action="refresh" title="刷新状态">
              ${ICONS.refresh}
            </button>
          </div>
        </div>

        <nav class="tabs" role="tablist">
          <button class="tab ${currentTab === 'bindings' ? 'active' : ''}" data-tab="bindings" role="tab">
            ${ICONS.link} 会话绑定 <span class="tab-count">${state.bindings.length}</span>
          </button>
          <button class="tab ${currentTab === 'bots' ? 'active' : ''}" data-tab="bots" role="tab">
            ${ICONS.bot} 机器人 <span class="tab-count">${state.bots.length}</span>
          </button>
          <button class="tab ${currentTab === 'permissions' ? 'active' : ''}" data-tab="permissions" role="tab">
            ${ICONS.shield} 权限 <span class="tab-count">${state.permissions.length}</span>
          </button>
          <button class="tab ${currentTab === 'queue' ? 'active' : ''}" data-tab="queue" role="tab">
            ${ICONS.activity} 队列 <span class="tab-count">${state.activeTurns.length + state.pendingQueue.length}</span>
          </button>
        </nav>
      </header>

      ${toastMsg ? `<div class="toast toast-${toastKind}">${esc(toastMsg)}</div>` : ''}

      <main class="main">${tabBody}</main>
    </div>
  `;

  bindDomEvents();
}

function bindDomEvents(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.onclick = () => {
      currentTab = btn.dataset.tab as typeof currentTab;
      if (currentTab === 'bindings' && state) {
        ensureBindingDefaults(state);
        if (bindBotId) void loadFeishuChats(bindBotId);
      }
      render();
    };
  });

  document.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((btn) => {
    btn.onclick = async () => {
      const action = btn.dataset.action;
      if (action === 'refresh') {
        await refresh();
        if (currentTab === 'bindings' && bindBotId) {
          void loadFeishuChats(bindBotId, true);
        }
      } else if (action === 'open-url') {
        const url = btn.dataset.url;
        if (url) {
          try {
            await app.openLink({ url });
          } catch {
            try {
              await navigator.clipboard.writeText(url);
              showToast(`已复制链接：${url}`, 'info');
            } catch {
              showToast(url, 'info');
            }
          }
        }
      } else if (action === 'go-create-bot') {
        currentTab = 'bots';
        showBotWizard = true;
        wizardMode = 'qr';
        render();
      } else if (action === 'refresh-chats' && bindBotId) {
        void loadFeishuChats(bindBotId, true);
      } else if (action === 'toggle-create-group') {
        showCreateGroupBox = !showCreateGroupBox;
        render();
      } else if (action === 'toggle-add-perm') {
        showAddPermForm = !showAddPermForm;
        render();
      } else if (action === 'pick-chat') {
        bindChatId = btn.dataset.chatid || '';
        bindThreadId = '';
        render();
        if (bindScope === 'thread' && bindBotId && bindChatId) {
          void loadFeishuThreads(bindBotId, bindChatId);
        }
      } else if (action === 'bind-scope-chat') {
        bindScope = 'chat';
        bindThreadId = '';
        render();
      } else if (action === 'bind-scope-thread') {
        bindScope = 'thread';
        render();
        if (bindBotId && bindChatId) {
          void loadFeishuThreads(bindBotId, bindChatId);
        }
      } else if (action === 'pick-thread') {
        bindThreadId = btn.dataset.threadid || '';
        render();
      } else if (action === 'save-visual-binding' && state) {
        const chatObj = feishuChatsByBot[bindBotId]?.chats.find((c) => c.chatId === bindChatId);
        const next = await callTool<DashboardState>('app_save_binding', {
          botId: bindBotId,
          chatId: bindChatId,
          threadId: bindScope === 'thread' ? bindThreadId || undefined : undefined,
          conversationId: bindConvId,
          title: chatObj?.name || undefined,
          bidirectionalSync: bindSync,
          triggerMode: bindTrigger,
        });
        if (next) {
          state = next;
          showToast(`已绑定到「${chatObj?.name || bindChatId}」`, 'success');
        }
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
          showToast('请直接用手机飞书扫码，或复制链接打开', 'info');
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
          showToast('已复制权限 JSON', 'success');
        } catch {
          showToast('请手动复制代码块', 'info');
        }
      } else if (action === 'sync-slash') {
        const res = await callTool<{
          ok: boolean;
          created?: number;
          updated?: number;
          total?: number;
          error?: string;
        }>('app_sync_slash_commands', { botId: btn.dataset.id });
        if (res) {
          showToast(
            res.ok
              ? `已同步 ${res.total || 7} 条飞书 / 快捷指令（新增 ${res.created || 0}，更新 ${res.updated || 0}，飞书客户端约几分钟内生效）`
              : `同步 / 菜单失败：${res.error}`,
            res.ok ? 'success' : 'error',
          );
        }
      } else if (action === 'test-bot') {
        const res = await callTool<{ ok: boolean; botName?: string; botOpenId?: string; error?: string }>(
          'app_test_bot',
          { botId: btn.dataset.id },
        );
        if (res) {
          showToast(
            res.ok ? `连接正常：${res.botName || 'Bot'}` : `连接失败：${res.error}`,
            res.ok ? 'success' : 'error',
          );
          if (res.ok) await refresh();
        }
      } else if (action === 'test-bot-form') {
        const form = document.getElementById('bot-form') as HTMLFormElement | null;
        if (!form) return;
        const fd = new FormData(form);
        const res = await callTool<{ ok: boolean; botName?: string; error?: string }>(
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
            res.ok ? `凭据有效：${res.botName || 'Bot'}` : `验证失败：${res.error}`,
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
          showToast('已触发终止并清空', 'info');
        }
      }
    };
  });

  const visualConvSelect = document.getElementById('visual-conv-select') as HTMLSelectElement | null;
  if (visualConvSelect) {
    visualConvSelect.onchange = () => {
      bindConvId = visualConvSelect.value;
      render();
    };
  }

  const visualBotSelect = document.getElementById('visual-bot-select') as HTMLSelectElement | null;
  if (visualBotSelect) {
    visualBotSelect.onchange = () => {
      bindBotId = visualBotSelect.value;
      bindChatId = '';
      bindThreadId = '';
      render();
      void loadFeishuChats(bindBotId);
    };
  }

  const chatSearchInput = document.getElementById('chat-search-input') as HTMLInputElement | null;
  if (chatSearchInput) {
    chatSearchInput.oninput = () => {
      chatSearchQuery = chatSearchInput.value;
      render();
      const el = document.getElementById('chat-search-input') as HTMLInputElement | null;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    };
  }

  const visualSyncCheck = document.getElementById('visual-sync-check') as HTMLInputElement | null;
  if (visualSyncCheck) {
    visualSyncCheck.onchange = () => {
      bindSync = visualSyncCheck.checked;
    };
  }

  const visualTriggerSelect = document.getElementById('visual-trigger-select') as HTMLSelectElement | null;
  if (visualTriggerSelect) {
    visualTriggerSelect.onchange = () => {
      bindTrigger = visualTriggerSelect.value === 'all' ? 'all' : 'mention';
    };
  }

  const createChatForm = document.getElementById('create-chat-form') as HTMLFormElement | null;
  if (createChatForm) {
    createChatForm.onsubmit = async (e) => {
      e.preventDefault();
      if (creatingGroup || !bindBotId) return;
      const fd = new FormData(createChatForm);
      const groupName = String(fd.get('groupName') || '').trim();
      if (!groupName) return;
      creatingGroup = true;
      render();
      const res = await callTool<{ ok: boolean; chat?: FeishuChatItem; error?: string }>(
        'app_create_feishu_chat',
        { botId: bindBotId, name: groupName },
      );
      creatingGroup = false;
      if (res?.ok && res.chat) {
        const existing = feishuChatsByBot[bindBotId]?.chats || [];
        feishuChatsByBot[bindBotId] = {
          loading: false,
          loaded: true,
          chats: [res.chat, ...existing.filter((c) => c.chatId !== res.chat!.chatId)],
        };
        bindChatId = res.chat.chatId;
        bindScope = 'chat';
        showCreateGroupBox = false;
        showToast(`已创建飞书群「${res.chat.name}」并自动选中`, 'success');
      } else {
        showToast(res?.error || '创建群失败', 'error');
        render();
      }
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
          statusText: '请使用手机飞书扫描左侧二维码并确认',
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
        showAddPermForm = false;
        showToast('成员权限已保存', 'success');
      }
    };
  }
}

function applyInitialTab(s: DashboardState): void {
  ensureBindingDefaults(s);
  if (s.initialTab && ['bots', 'bindings', 'permissions', 'queue'].includes(s.initialTab)) {
    currentTab = s.initialTab as typeof currentTab;
  } else if (s.bots.length === 0) {
    currentTab = 'bots';
  } else {
    currentTab = 'bindings';
  }
  if (s.startQrCreate) {
    currentTab = 'bots';
    showBotWizard = true;
    wizardMode = 'qr';
  }
}

app.ontoolresult = (result) => {
  if (result.structuredContent) {
    state = result.structuredContent as unknown as DashboardState;
    applyInitialTab(state);
    render();
    if (currentTab === 'bindings' && bindBotId) {
      void loadFeishuChats(bindBotId);
    }
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot(): Promise<void> {
  render();
  await app.connect();
  const caps = app.getHostCapabilities();
  isInConversationPane = Boolean(caps?.message);
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (!state) {
    await refresh();
    const loaded = state as DashboardState | null;
    if (loaded) {
      applyInitialTab(loaded);
      render();
      if (currentTab === 'bindings' && bindBotId) {
        void loadFeishuChats(bindBotId);
      }
    }
  } else if (isInConversationPane && state.bots.length > 0 && !state.initialTab) {
    currentTab = 'bindings';
    render();
    if (bindBotId) void loadFeishuChats(bindBotId);
  }
}

void boot();
