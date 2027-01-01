import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import util from 'node:util';
import * as lark from '@larksuiteoapi/node-sdk';

// CRITICAL for MCP Stdio servers: redirect ALL console output to stderr so no third-party
// SDK logger (such as @larksuiteoapi/node-sdk) can ever write non-JSON-RPC bytes to stdout.
const writeStderr = (...args: unknown[]) => {
  process.stderr.write(`${util.format(...args)}\n`);
};
console.log = writeStderr;
console.info = writeStderr;
console.warn = writeStderr;
console.debug = writeStderr;
console.error = writeStderr;
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { AntigravityClient } from '../daemon/agentapi.js';
import { canGrantOrRevokeInChat, resolveEffectiveRole } from '../daemon/rbac.js';
import { AgyFeishuDB } from '../shared/db.js';
import {
  FEISHU_EVENTS_REQUIRED,
  FEISHU_PERMISSIONS_IMPORT_JSON,
  FEISHU_SETUP_STEPS,
  getFeishuConsoleUrls,
} from '../shared/feishu-permissions.js';
import {
  beginFeishuQrRegistration,
  pollFeishuQrRegistration,
  type FeishuBrand,
} from '../shared/feishu-registration.js';
import {
  createFeishuCollabChat,
  listBotFeishuChats,
  listChatFeishuThreads,
} from '../shared/feishu-chats.js';
import { syncBotSlashCommands } from '../shared/feishu-slash-commands.js';
import { callDaemonIpc, isDaemonReachable } from '../shared/ipc.js';
import {
  deleteSecret,
  getSecretsBackendInfo,
  loadSecret,
  maskSecret,
  saveSecret,
} from '../shared/keychain.js';
import type { LocalConversationSummary, Role, ScopeType } from '../shared/types.js';

const APP_URI = 'ui://agy-feishu/console.html';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveConsoleHtml(): string {
  const candidates = [
    process.env.AGY_FEISHU_UI_HTML,
    path.resolve(__dirname, '../ui/console.html'),
    path.resolve(__dirname, '../../dist/ui/console.html'),
  ].filter((p): p is string => Boolean(p));

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, 'utf8');
    }
  }
  return `<!doctype html><html><body><h3>agy-feishu console UI bundle not found. Run <code>pnpm run build</code>.</h3></body></html>`;
}

async function testFeishuCredentials(input: {
  appId: string;
  appSecret: string;
  domain: 'feishu' | 'lark';
}): Promise<{ ok: boolean; botOpenId?: string; botName?: string; error?: string }> {
  try {
    const client = new lark.Client({
      appId: input.appId,
      appSecret: input.appSecret,
      domain: input.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu,
      loggerLevel: lark.LoggerLevel.error,
      logger: {
        error: writeStderr,
        warn: writeStderr,
        info: () => undefined,
        debug: () => undefined,
        trace: () => undefined,
      },
    });
    const resp = (await client.request({
      method: 'GET',
      url: '/open-apis/bot/v3/info',
    })) as {
      code?: number;
      msg?: string;
      bot?: { open_id?: string; app_name?: string };
    };
    if (resp?.code && resp.code !== 0) {
      return { ok: false, error: resp.msg || `Feishu error code ${resp.code}` };
    }
    return {
      ok: true,
      botOpenId: resp?.bot?.open_id,
      botName: resp?.bot?.app_name,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function buildDashboardSnapshot(db: AgyFeishuDB, agy: AntigravityClient) {
  const daemonOnline = await isDaemonReachable();
  let recentUsers: unknown[] = [];
  let conversations: LocalConversationSummary[] = [];

  if (daemonOnline) {
    try {
      const status = await callDaemonIpc<{ recentUsers?: unknown[] }>('daemon.status');
      recentUsers = status?.recentUsers || [];
    } catch {
      // ignore
    }
    try {
      conversations = await callDaemonIpc<LocalConversationSummary[]>('conversations.list', {
        pageSize: 40,
      });
    } catch {
      conversations = await agy.listLocalConversations(40);
    }
  } else {
    conversations = await agy.listLocalConversations(40);
  }

  const bots = db.listBots().map((b) => ({
    ...b,
    hasSecret: Boolean(loadSecret(b.secretKey)),
    maskedSecret: maskSecret(loadSecret(b.secretKey)),
    consoleUrls: getFeishuConsoleUrls(b.appId, b.domain),
  }));

  return {
    daemonOnline,
    secretsBackend: getSecretsBackendInfo(),
    bots,
    bindings: db.listBindings(),
    permissions: db.listPermissions(),
    activeTurns: db.listActiveTurns(),
    pendingQueue: db.listPendingQueue(),
    recentUsers,
    conversations,
    setupGuide: {
      steps: FEISHU_SETUP_STEPS,
      events: FEISHU_EVENTS_REQUIRED,
      permissionsJson: JSON.stringify(FEISHU_PERMISSIONS_IMPORT_JSON, null, 2),
    },
  };
}

async function main(): Promise<void> {
  const db = new AgyFeishuDB();
  const agy = new AntigravityClient();
  const qrSessions = new Map<
    string,
    {
      deviceCode: string;
      domain: FeishuBrand;
      customName?: string;
      defaultModel: string;
      expiresAt: number;
    }
  >();

  const server = new McpServer({
    name: 'agy-feishu',
    version: '0.1.0',
  });

  // ---- 1. UI Resource ----
  server.registerResource(
    'agy-feishu-console',
    APP_URI,
    {
      title: 'agy-feishu Management Console',
      description: 'Manage Feishu bots, session bindings, RBAC permissions, and live queues.',
      mimeType: 'text/html;profile=mcp-app',
      _meta: {
        ui: { prefersBorder: false },
      },
    },
    async () => ({
      contents: [
        {
          uri: APP_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: resolveConsoleHtml(),
        },
      ],
    }),
  );

  // ---- 2. Entrypoint Tool (Global sidebar + Aux pane) ----
  server.registerTool(
    'open_console',
    {
      title: 'agy-feishu',
      description:
        'Open the agy-feishu management console to configure Feishu bots, conversation bindings, member permissions, and active queues.',
      inputSchema: {
        tab: z.enum(['bots', 'bindings', 'permissions', 'queue']).optional(),
        startQrCreate: z.boolean().optional(),
        conversationId: z
          .string()
          .optional()
          .describe('Pass the current Antigravity conversation ID when opening from an active chat so binding pre-selects it.'),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'global', title: 'agy-feishu' },
            { type: 'aux_pane', title: 'agy-feishu', hideFloatingComposer: true },
          ],
        },
      },
    },
    async (args, extra) => {
      const snapshot = await buildDashboardSnapshot(db, agy);
      const metaObj = (extra?._meta || {}) as Record<string, unknown>;
      const detectedConversationId =
        args.conversationId?.trim() ||
        (typeof metaObj.conversationId === 'string' ? metaObj.conversationId : '') ||
        (typeof metaObj['com.google.antigravity/conversationId'] === 'string'
          ? String(metaObj['com.google.antigravity/conversationId'])
          : '') ||
        process.env.ANTIGRAVITY_CONVERSATION_ID ||
        null;

      return {
        content: [
          {
            type: 'text',
            text: `Opened agy-feishu console (daemon=${snapshot.daemonOnline ? 'online' : 'offline'}, bots=${snapshot.bots.length}, bindings=${snapshot.bindings.length}).`,
          },
        ],
        structuredContent: {
          initialTab: args.tab || null,
          startQrCreate: Boolean(args.startQrCreate),
          detectedConversationId,
          compact: false,
          ...snapshot,
        },
      };
    },
  );

  server.registerTool(
    'feishu_quick_actions',
    {
      title: 'Feishu Quick Actions Card',
      description:
        'Render a compact inline quick-action card directly inside the conversation to bind the current session to a Feishu group and jump straight to Feishu Open Platform settings (permissions, events, publish).',
      inputSchema: {
        conversationId: z.string().optional(),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
      },
    },
    async (args, extra) => {
      const snapshot = await buildDashboardSnapshot(db, agy);
      const metaObj = (extra?._meta || {}) as Record<string, unknown>;
      const detectedConversationId =
        args.conversationId?.trim() ||
        (typeof metaObj.conversationId === 'string' ? metaObj.conversationId : '') ||
        process.env.ANTIGRAVITY_CONVERSATION_ID ||
        null;

      return {
        content: [
          {
            type: 'text',
            text: `Rendered inline agy-feishu quick actions card (bots=${snapshot.bots.length}, bindings=${snapshot.bindings.length}).`,
          },
        ],
        structuredContent: {
          initialTab: snapshot.bots.length > 0 ? 'bindings' : 'bots',
          detectedConversationId,
          compact: true,
          ...snapshot,
        },
      };
    },
  );

  // ---- 3. App-Only Management Tools (Hidden from LLM) ----
  const APP_ONLY_META = { ui: { visibility: ['app'] } };

  server.registerTool(
    'app_get_dashboard',
    {
      title: 'Get Dashboard State',
      description: 'App-only tool returning current agy-feishu configuration and runtime state.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const snapshot = await buildDashboardSnapshot(db, agy);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: snapshot,
      };
    },
  );

  server.registerTool(
    'app_qr_register_begin',
    {
      title: 'Start Feishu One-Click QR Bot Registration',
      description:
        'App-only tool to initiate official Feishu/Lark QR code app creation without manually visiting the developer console.',
      inputSchema: {
        domain: z.enum(['feishu', 'lark']).default('feishu'),
        name: z.string().optional(),
        defaultModel: z.string().default(''),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const reg = await beginFeishuQrRegistration(args.domain);
      const sessionId = `qr_${crypto.randomBytes(8).toString('hex')}`;
      qrSessions.set(sessionId, {
        deviceCode: reg.deviceCode,
        domain: reg.domain,
        customName: args.name?.trim() || undefined,
        defaultModel: args.defaultModel.trim(),
        expiresAt: Date.now() + reg.expiresIn * 1000,
      });

      // Prune expired sessions
      const now = Date.now();
      for (const [k, v] of qrSessions) {
        if (v.expiresAt < now) qrSessions.delete(k);
      }

      return {
        content: [{ type: 'text', text: 'QR registration session started' }],
        structuredContent: {
          sessionId,
          userCode: reg.userCode,
          verificationUriComplete: reg.verificationUriComplete,
          qrSvg: reg.qrSvg,
          interval: reg.interval,
          expiresIn: reg.expiresIn,
          domain: reg.domain,
        },
      };
    },
  );

  server.registerTool(
    'app_qr_register_poll',
    {
      title: 'Poll Feishu One-Click QR Bot Registration',
      description:
        'App-only tool to poll Feishu QR registration status; automatically saves credentials to Keychain, sets scanner as Owner, and hot-starts the bot.',
      inputSchema: {
        sessionId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const session = qrSessions.get(args.sessionId);
      if (!session) {
        return {
          content: [{ type: 'text', text: 'Session expired' }],
          structuredContent: { status: 'expired', error: '会话不存在或已过期，请重新生成二维码。' },
        };
      }

      const poll = await pollFeishuQrRegistration(session.deviceCode, session.domain);
      if (poll.status !== 'completed') {
        if (poll.status === 'expired' || poll.status === 'denied') {
          qrSessions.delete(args.sessionId);
        }
        return {
          content: [{ type: 'text', text: poll.status }],
          structuredContent: { status: poll.status, error: poll.error },
        };
      }

      qrSessions.delete(args.sessionId);
      const finalDomain = poll.tenantBrand || session.domain;
      const appId = poll.clientId!;
      const appSecret = poll.clientSecret!;

      const info = await testFeishuCredentials({ appId, appSecret, domain: finalDomain });
      const displayName = session.customName || info.botName || `飞书机器人 ${appId.slice(-6)}`;

      let bot = db.getBotByAppId(appId);
      if (bot) {
        bot = db.updateBot(bot.id, {
          name: displayName,
          domain: finalDomain,
          botOpenId: info.botOpenId ?? bot.botOpenId,
          botName: info.botName ?? bot.botName,
          defaultModel: session.defaultModel,
          enabled: true,
        });
      } else {
        bot = db.createBot({
          name: displayName,
          appId,
          domain: finalDomain,
          defaultModel: session.defaultModel,
          enabled: true,
        });
        if (bot && (info.botOpenId || info.botName)) {
          bot = db.updateBot(bot.id, {
            botOpenId: info.botOpenId ?? null,
            botName: info.botName ?? null,
          });
        }
      }

      if (!bot) {
        throw new Error('Failed to create bot record from QR registration');
      }

      saveSecret(bot.secretKey, appSecret);

      // Automatically set the scanner as Owner so zero manual open_id copy-paste is needed!
      let autoOwnerOpenId: string | null = null;
      if (poll.userOpenId) {
        db.upsertPermission({
          botId: bot.id,
          scopeType: 'global',
          scopeId: '*',
          openId: poll.userOpenId,
          displayName: 'Owner (扫码创建者)',
          role: 'owner',
          grantedBy: 'qr_registration',
        });
        autoOwnerOpenId = poll.userOpenId;
      }

      if (await isDaemonReachable()) {
        await callDaemonIpc('bot.reload', { botId: bot.id }).catch(() => undefined);
      }

      const snapshot = await buildDashboardSnapshot(db, agy);
      return {
        content: [{ type: 'text', text: `Created bot ${bot.name}` }],
        structuredContent: {
          status: 'completed',
          createdBotName: bot.name,
          autoOwnerOpenId,
          dashboard: snapshot,
        },
      };
    },
  );

  server.registerTool(
    'app_save_bot',
    {
      title: 'Create or Update Feishu Bot',
      description: 'App-only tool to create or update a Feishu bot and store its secret securely.',
      inputSchema: {
        id: z.string().optional(),
        name: z.string().min(1),
        appId: z.string().min(1),
        appSecret: z.string().optional(),
        domain: z.enum(['feishu', 'lark']).default('feishu'),
        defaultModel: z.string().default(''),
        enabled: z.boolean().default(true),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      let bot = args.id ? db.getBot(args.id) : null;
      if (bot) {
        bot = db.updateBot(bot.id, {
          name: args.name.trim(),
          appId: args.appId.trim(),
          domain: args.domain,
          defaultModel: args.defaultModel.trim(),
          enabled: args.enabled,
        });
      } else {
        bot = db.createBot({
          name: args.name.trim(),
          appId: args.appId.trim(),
          domain: args.domain,
          defaultModel: args.defaultModel.trim(),
          enabled: args.enabled,
        });
      }

      if (!bot) {
        throw new Error('Failed to save bot record');
      }

      if (args.appSecret && args.appSecret.trim()) {
        saveSecret(bot.secretKey, args.appSecret.trim());
      }

      if (await isDaemonReachable()) {
        await callDaemonIpc('bot.reload', { botId: bot.id }).catch(() => undefined);
      }

      const snapshot = await buildDashboardSnapshot(db, agy);
      return {
        content: [{ type: 'text', text: `Saved bot ${bot.name}` }],
        structuredContent: { savedBotId: bot.id, ...snapshot },
      };
    },
  );

  server.registerTool(
    'app_delete_bot',
    {
      title: 'Delete Feishu Bot',
      description: 'App-only tool to delete a bot and its stored secret.',
      inputSchema: {
        botId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const bot = db.getBot(args.botId);
      if (bot) {
        deleteSecret(bot.secretKey);
        db.deleteBot(bot.id);
        if (await isDaemonReachable()) {
          await callDaemonIpc('bot.sync').catch(() => undefined);
        }
      }
      const snapshot = await buildDashboardSnapshot(db, agy);
      return {
        content: [{ type: 'text', text: 'Deleted bot' }],
        structuredContent: snapshot,
      };
    },
  );

  server.registerTool(
    'app_sync_slash_commands',
    {
      title: 'Sync Feishu Native Slash Command Menu',
      description:
        'App-only tool to register agy-feishu slash commands (/list, /new, /archive, /status, /stop, /clear, /menu) on a Feishu bot.',
      inputSchema: {
        botId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const bot = db.getBot(args.botId);
      if (!bot) {
        return {
          content: [{ type: 'text', text: 'Bot not found' }],
          structuredContent: { ok: false, error: '找不到该机器人' },
        };
      }
      const secret = loadSecret(bot.secretKey);
      if (!secret) {
        return {
          content: [{ type: 'text', text: 'Missing secret' }],
          structuredContent: { ok: false, error: '缺少 App Secret' },
        };
      }
      const client = new lark.Client({
        appId: bot.appId,
        appSecret: secret,
        domain: bot.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu,
        loggerLevel: lark.LoggerLevel.error,
        logger: {
          error: writeStderr,
          warn: writeStderr,
          info: () => undefined,
          debug: () => undefined,
          trace: () => undefined,
        },
      });
      const res = await syncBotSlashCommands(client);
      return {
        content: [{ type: 'text', text: res.ok ? `Synced ${res.total} slash commands` : res.error || 'Failed' }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'app_test_bot',
    {
      title: 'Test Feishu Bot Credentials',
      description: 'App-only tool to test Feishu appId & appSecret connectivity.',
      inputSchema: {
        botId: z.string().optional(),
        appId: z.string().optional(),
        appSecret: z.string().optional(),
        domain: z.enum(['feishu', 'lark']).default('feishu'),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      let appId = args.appId?.trim() || '';
      let appSecret = args.appSecret?.trim() || '';
      let domain: 'feishu' | 'lark' = args.domain;

      if (args.botId) {
        const bot = db.getBot(args.botId);
        if (bot) {
          appId = appId || bot.appId;
          appSecret = appSecret || loadSecret(bot.secretKey) || '';
          domain = bot.domain;
        }
      }

      if (!appId || !appSecret) {
        return {
          content: [{ type: 'text', text: 'Missing App ID or App Secret' }],
          structuredContent: { ok: false, error: '请先填写 App ID 和 App Secret' },
        };
      }

      const result = await testFeishuCredentials({ appId, appSecret, domain });
      if (result.ok && args.botId) {
        db.updateBot(args.botId, {
          botOpenId: result.botOpenId ?? null,
          botName: result.botName ?? null,
        });
      }
      return {
        content: [{ type: 'text', text: result.ok ? 'Connection OK' : result.error || 'Failed' }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    'app_list_feishu_chats',
    {
      title: 'List Feishu Groups for Bot',
      description: 'App-only tool to fetch all Feishu groups that the selected bot has joined.',
      inputSchema: {
        botId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const bot = db.getBot(args.botId);
      if (!bot) {
        return {
          content: [{ type: 'text', text: 'Bot not found' }],
          structuredContent: { ok: false, chats: [], error: '找不到该机器人配置' },
        };
      }
      const secret = loadSecret(bot.secretKey);
      if (!secret) {
        return {
          content: [{ type: 'text', text: 'Missing secret' }],
          structuredContent: { ok: false, chats: [], error: '缺少 App Secret，请先编辑保存机器人凭据' },
        };
      }
      const res = await listBotFeishuChats({
        appId: bot.appId,
        appSecret: secret,
        domain: bot.domain,
      });
      return {
        content: [{ type: 'text', text: res.ok ? `Found ${res.chats.length} chats` : res.error || 'Failed' }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'app_list_feishu_threads',
    {
      title: 'List Recent Threads in Feishu Group',
      description: 'App-only tool to list recent topics/messages in a Feishu group for thread-level binding.',
      inputSchema: {
        botId: z.string().min(1),
        chatId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const bot = db.getBot(args.botId);
      if (!bot) {
        return {
          content: [{ type: 'text', text: 'Bot not found' }],
          structuredContent: { ok: false, threads: [], error: '找不到该机器人配置' },
        };
      }
      const secret = loadSecret(bot.secretKey);
      if (!secret) {
        return {
          content: [{ type: 'text', text: 'Missing secret' }],
          structuredContent: { ok: false, threads: [], error: '缺少 App Secret' },
        };
      }
      const res = await listChatFeishuThreads({
        appId: bot.appId,
        appSecret: secret,
        domain: bot.domain,
        chatId: args.chatId,
      });
      return {
        content: [{ type: 'text', text: res.ok ? `Found ${res.threads.length} threads` : res.error || 'Failed' }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'app_create_feishu_chat',
    {
      title: 'Create Feishu Collaboration Group',
      description: 'App-only tool to create a new Feishu group with the bot and its Owner(s) automatically added.',
      inputSchema: {
        botId: z.string().min(1),
        name: z.string().min(1),
        description: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const bot = db.getBot(args.botId);
      if (!bot) {
        return {
          content: [{ type: 'text', text: 'Bot not found' }],
          structuredContent: { ok: false, error: '找不到该机器人配置' },
        };
      }
      const secret = loadSecret(bot.secretKey);
      if (!secret) {
        return {
          content: [{ type: 'text', text: 'Missing secret' }],
          structuredContent: { ok: false, error: '缺少 App Secret' },
        };
      }
      const ownerIds = db
        .listPermissions({ botId: bot.id })
        .filter((p) => p.role === 'owner' || p.role === 'admin')
        .map((p) => p.openId);
      const uniqueOwners = [...new Set(ownerIds)];
      const res = await createFeishuCollabChat({
        appId: bot.appId,
        appSecret: secret,
        domain: bot.domain,
        name: args.name,
        description: args.description,
        memberOpenIds: uniqueOwners,
      });
      return {
        content: [{ type: 'text', text: res.ok ? 'Created group' : res.error || 'Failed' }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'app_save_binding',
    {
      title: 'Save Conversation Binding',
      description: 'App-only tool to bind a Feishu chat/thread to an Antigravity conversation.',
      inputSchema: {
        id: z.string().optional(),
        botId: z.string().min(1),
        chatId: z.string().min(1),
        threadId: z.string().optional(),
        conversationId: z.string().min(1),
        title: z.string().optional(),
        bidirectionalSync: z.boolean().default(true),
        triggerMode: z.enum(['mention', 'all']).default('mention'),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      if (args.id && db.getBinding(args.id)) {
        db.updateBinding(args.id, {
          conversationId: args.conversationId.trim(),
          title: args.title?.trim() || null,
          bidirectionalSync: args.bidirectionalSync,
          triggerMode: args.triggerMode,
        });
      } else {
        db.upsertBinding({
          botId: args.botId,
          chatId: args.chatId.trim(),
          threadId: args.threadId?.trim() || null,
          conversationId: args.conversationId.trim(),
          title: args.title?.trim() || null,
          bidirectionalSync: args.bidirectionalSync,
          triggerMode: args.triggerMode,
          createdBy: 'app_console',
        });
      }
      const snapshot = await buildDashboardSnapshot(db, agy);
      return {
        content: [{ type: 'text', text: 'Saved binding' }],
        structuredContent: snapshot,
      };
    },
  );

  server.registerTool(
    'app_delete_binding',
    {
      title: 'Delete Conversation Binding',
      description: 'App-only tool to remove a binding.',
      inputSchema: { bindingId: z.string().min(1) },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      db.deleteBinding(args.bindingId);
      const snapshot = await buildDashboardSnapshot(db, agy);
      return {
        content: [{ type: 'text', text: 'Deleted binding' }],
        structuredContent: snapshot,
      };
    },
  );

  server.registerTool(
    'app_save_permission',
    {
      title: 'Save Member Permission',
      description: 'App-only tool to grant or update Owner/Admin/Collaborator permission.',
      inputSchema: {
        botId: z.string().min(1),
        scopeType: z.enum(['global', 'chat', 'binding']).default('global'),
        scopeId: z.string().default('*'),
        openId: z.string().min(1),
        displayName: z.string().optional(),
        role: z.enum(['owner', 'admin', 'collaborator']),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      db.upsertPermission({
        botId: args.botId,
        scopeType: args.scopeType,
        scopeId: args.scopeType === 'global' ? '*' : args.scopeId.trim() || '*',
        openId: args.openId.trim(),
        displayName: args.displayName?.trim() || null,
        role: args.role,
        grantedBy: 'app_console',
      });
      const snapshot = await buildDashboardSnapshot(db, agy);
      return {
        content: [{ type: 'text', text: 'Saved permission' }],
        structuredContent: snapshot,
      };
    },
  );

  server.registerTool(
    'app_delete_permission',
    {
      title: 'Delete Member Permission',
      description: 'App-only tool to delete a permission entry.',
      inputSchema: { permissionId: z.string().min(1) },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      db.deletePermissionById(args.permissionId);
      const snapshot = await buildDashboardSnapshot(db, agy);
      return {
        content: [{ type: 'text', text: 'Deleted permission' }],
        structuredContent: snapshot,
      };
    },
  );

  server.registerTool(
    'app_control_turn',
    {
      title: 'Control Active Turn',
      description: 'App-only tool to interrupt or abort-and-clear an active conversation.',
      inputSchema: {
        conversationId: z.string().min(1),
        mode: z.enum(['interrupt', 'abort_and_clear']),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      if (await isDaemonReachable()) {
        await callDaemonIpc(
          args.mode === 'abort_and_clear' ? 'turn.abortAndClear' : 'turn.interrupt',
          { conversationId: args.conversationId, actorName: 'App Console' },
        );
      } else {
        db.markInterrupt(args.conversationId, args.mode, 'App Console');
        if (args.mode === 'abort_and_clear') {
          db.cancelPendingQueue(args.conversationId);
        }
      }
      const snapshot = await buildDashboardSnapshot(db, agy);
      return {
        content: [{ type: 'text', text: `Triggered ${args.mode}` }],
        structuredContent: snapshot,
      };
    },
  );

  // ---- 4. Model-Visible Collaboration Tools ----
  server.registerTool(
    'feishu_manage_permission',
    {
      title: 'Manage Feishu Member Permission',
      description:
        'Grant or revoke collaborator/admin permissions for a mentioned Feishu user when requested in natural language by an authorized Owner or Admin. Caller identity is strictly verified against the active Feishu turn state.',
      inputSchema: {
        action: z.enum(['grant', 'revoke']),
        target_open_id: z.string().min(1).describe('Feishu open_id (ou_xxx) from the [mentions: ...] header'),
        target_name: z.string().optional().describe('Display name of the mentioned user'),
        role: z.enum(['admin', 'collaborator']).describe('Role to grant or revoke'),
        scope: z.enum(['chat', 'global', 'binding']).default('chat'),
        conversation_id: z.string().optional().describe('Optional override if ANTIGRAVITY_CONVERSATION_ID is unset'),
      },
    },
    async (args) => {
      const convId = args.conversation_id || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
      if (!convId) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Cannot determine active conversation ID.' }],
        };
      }

      const activeTurn = db.getActiveTurn(convId);
      if (!activeTurn || activeTurn.source !== 'feishu' || !activeTurn.botId || !activeTurn.initiatorOpenId) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Security check failed: natural-language permission changes are only allowed during an active Feishu-initiated turn. For local management, use the agy-feishu App console.',
            },
          ],
        };
      }

      const binding = activeTurn.bindingId ? db.getBinding(activeTurn.bindingId) : null;
      const verifiedRole = resolveEffectiveRole(db, activeTurn.botId, activeTurn.initiatorOpenId, {
        chatId: binding?.chatId,
        bindingId: binding?.id,
      });

      if (!canGrantOrRevokeInChat(verifiedRole, args.role as Role)) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Permission denied: caller (${activeTurn.initiatorName || activeTurn.initiatorOpenId}, role=${verifiedRole || 'none'}) is not allowed to ${args.action} role "${args.role}". Owners can manage admin/collaborator; Admins can manage collaborator only.`,
            },
          ],
        };
      }

      const scopeType: ScopeType = args.scope;
      const scopeId =
        scopeType === 'global'
          ? '*'
          : scopeType === 'binding'
            ? binding?.id || '*'
            : binding?.chatId || '*';

      if (args.action === 'grant') {
        const saved = db.upsertPermission({
          botId: activeTurn.botId,
          scopeType,
          scopeId,
          openId: args.target_open_id.trim(),
          displayName: args.target_name?.trim() || null,
          role: args.role,
          grantedBy: activeTurn.initiatorOpenId,
        });
        return {
          content: [
            {
              type: 'text',
              text: `已为 ${saved.displayName || saved.openId} (${saved.openId}) 授予 ${saved.role} 权限（范围：${saved.scopeType}:${saved.scopeId}，操作人：${activeTurn.initiatorName || activeTurn.initiatorOpenId}）。`,
            },
          ],
        };
      }

      const removed = db.revokePermission({
        botId: activeTurn.botId,
        scopeType,
        scopeId,
        openId: args.target_open_id.trim(),
      });
      return {
        content: [
          {
            type: 'text',
            text: removed
              ? `已撤销 ${args.target_name || args.target_open_id} 在 ${scopeType}:${scopeId} 下的权限。`
              : `未找到 ${args.target_name || args.target_open_id} 在 ${scopeType}:${scopeId} 下的权限记录。`,
          },
        ],
      };
    },
  );

  server.registerTool(
    'feishu_ask_question',
    {
      title: 'Ask Multiple-Choice Questions in Feishu',
      description:
        'Send an interactive Feishu Q&A card with single/multi-select options to the bound Feishu chat/thread and wait for an authorized user (Owner, Admin, or the turn initiator) to answer.',
      inputSchema: {
        questions: z
          .array(
            z.object({
              question: z.string().min(1),
              options: z.array(z.string().min(1)).min(1),
              is_multi_select: z.boolean().optional(),
            }),
          )
          .min(1),
        conversation_id: z.string().optional(),
        timeout_seconds: z.number().int().min(15).max(600).default(300),
      },
    },
    async (args) => {
      const convId = args.conversation_id || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
      if (!convId) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Cannot determine active conversation ID.' }],
        };
      }

      const res = await callDaemonIpc<{
        answered: boolean;
        answers?: Array<{ question: string; selected: string[]; customText?: string }>;
        answeredByName?: string;
        reason?: string;
      }>(
        'question.ask',
        {
          conversationId: convId,
          questions: args.questions,
          timeoutMs: args.timeout_seconds * 1000,
        },
        { timeoutMs: (args.timeout_seconds + 15) * 1000 },
      );

      if (!res.answered || !res.answers) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Feishu Q&A did not complete: ${res.reason || 'unknown'}` }],
        };
      }

      const lines = res.answers.map((a, idx) => {
        const vals = [...a.selected, ...(a.customText ? [`Custom: ${a.customText}`] : [])];
        return `Q${idx + 1}: ${a.question}\nAnswer: ${vals.join(', ')}`;
      });

      return {
        content: [
          {
            type: 'text',
            text: `Feishu user ${res.answeredByName || ''} submitted answers:\n\n${lines.join('\n\n')}`,
          },
        ],
      };
    },
  );

  server.registerTool(
    'feishu_send_file',
    {
      title: 'Send Local File or Image to Bound Feishu Chat',
      description: 'Upload a local image or file artifact and send it into the Feishu chat/thread bound to this conversation.',
      inputSchema: {
        file_path: z.string().min(1),
        file_name: z.string().optional(),
        conversation_id: z.string().optional(),
      },
    },
    async (args) => {
      const convId = args.conversation_id || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
      if (!convId) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Cannot determine active conversation ID.' }],
        };
      }
      const res = await callDaemonIpc<{ sentTo: number; kind?: string }>('media.sendFile', {
        conversationId: convId,
        filePath: args.file_path,
        fileName: args.file_name,
      });
      return {
        content: [
          {
            type: 'text',
            text: `Uploaded and sent ${res.kind || 'file'} (${args.file_name || path.basename(args.file_path)}) to the bound Feishu chat.`,
          },
        ],
      };
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[agy-feishu-mcp] fatal error:', err);
  process.exit(1);
});
