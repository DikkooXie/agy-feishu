import * as lark from '@larksuiteoapi/node-sdk';
import type { AgyFeishuDB } from '../shared/db.js';
import { syncBotSlashCommands } from '../shared/feishu-slash-commands.js';
import { loadSecret } from '../shared/keychain.js';
import type { BotRecord } from '../shared/types.js';

export interface FeishuInboundMessageEvent {
  eventId: string;
  botId: string;
  chatId: string;
  chatType: 'p2p' | 'group' | string;
  threadId: string | null;
  messageId: string;
  messageType: string;
  content: string;
  senderOpenId: string;
  senderName: string;
  mentions: Array<{
    key: string;
    openId: string;
    name: string;
  }>;
}

export interface FeishuCardActionEvent {
  botId: string;
  operatorOpenId: string;
  messageId?: string;
  chatId?: string;
  actionValue: Record<string, unknown>;
  formValue: Record<string, unknown>;
}

export interface FeishuCardActionResponse {
  toast?: {
    type: 'info' | 'success' | 'warning' | 'error';
    content: string;
  };
  card?: {
    type: 'raw';
    data: Record<string, unknown>;
  };
}

export interface BotPoolCallbacks {
  onMessage: (event: FeishuInboundMessageEvent) => Promise<void>;
  onCardAction: (event: FeishuCardActionEvent) => Promise<FeishuCardActionResponse>;
}

interface ManagedBot {
  record: BotRecord;
  client: lark.Client;
  wsClient: lark.WSClient;
  userNameCache: Map<string, string>;
}

function toLarkDomain(domain: 'feishu' | 'lark'): lark.Domain {
  return domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;
}

export class BotPool {
  private bots = new Map<string, ManagedBot>();

  constructor(
    private db: AgyFeishuDB,
    private callbacks: BotPoolCallbacks,
  ) {}

  getClient(botId: string): lark.Client | null {
    return this.bots.get(botId)?.client ?? null;
  }

  getManagedBot(botId: string): BotRecord | null {
    return this.bots.get(botId)?.record ?? this.db.getBot(botId);
  }

  async resolveUserName(botId: string, openId: string): Promise<string> {
    const managed = this.bots.get(botId);
    if (!managed) return openId;
    const cached = managed.userNameCache.get(openId);
    if (cached) return cached;

    // Check saved permission displayName (excluding placeholder labels)
    const perm = this.db
      .listPermissions({ botId })
      .find(
        (p) =>
          p.openId === openId &&
          p.displayName &&
          !p.displayName.startsWith('ou_') &&
          !p.displayName.includes('扫码创建者'),
      );
    if (perm?.displayName) {
      managed.userNameCache.set(openId, perm.displayName);
      return perm.displayName;
    }

    try {
      const resp = await managed.client.contact.user.get({
        path: { user_id: openId },
        params: { user_id_type: 'open_id' },
      });
      const name = resp.data?.user?.name || resp.data?.user?.en_name;
      if (name) {
        managed.userNameCache.set(openId, name);
        return name;
      }
    } catch {
      // contact:user.base:readonly might not be granted; fall back gracefully
    }
    return openId;
  }

  cacheUserName(botId: string, openId: string, name: string): void {
    const managed = this.bots.get(botId);
    if (managed && openId && name && !name.startsWith('ou_')) {
      managed.userNameCache.set(openId, name);
    }
  }

  async testConnection(input: {
    appId: string;
    appSecret: string;
    domain?: 'feishu' | 'lark';
  }): Promise<{ ok: boolean; botOpenId?: string; botName?: string; error?: string }> {
    try {
      const client = new lark.Client({
        appId: input.appId,
        appSecret: input.appSecret,
        domain: toLarkDomain(input.domain || 'feishu'),
        loggerLevel: lark.LoggerLevel.error,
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

  async syncFromDb(): Promise<void> {
    const records = this.db.listBots();
    const desiredIds = new Set(records.filter((b) => b.enabled).map((b) => b.id));

    // Stop removed or disabled bots
    for (const [id] of this.bots) {
      if (!desiredIds.has(id)) {
        await this.stopBot(id);
      }
    }

    // Start or restart enabled bots
    for (const rec of records) {
      if (!rec.enabled) {
        if (rec.status !== 'disconnected') {
          this.db.updateBot(rec.id, { status: 'disconnected', lastError: null });
        }
        continue;
      }

      const running = this.bots.get(rec.id);
      if (running && running.record.appId === rec.appId && running.record.domain === rec.domain) {
        running.record = rec;
        continue;
      }

      if (running) {
        await this.stopBot(rec.id);
      }
      await this.startBot(rec);
    }
  }

  async reloadBot(botId: string): Promise<void> {
    await this.stopBot(botId);
    const rec = this.db.getBot(botId);
    if (rec && rec.enabled) {
      await this.startBot(rec);
    }
  }

  async startBot(rec: BotRecord): Promise<void> {
    const appSecret = loadSecret(rec.secretKey);
    if (!appSecret) {
      this.db.updateBot(rec.id, {
        status: 'error',
        lastError: 'Missing App Secret in Keychain / local secret store.',
      });
      return;
    }

    this.db.updateBot(rec.id, { status: 'connecting', lastError: null });

    const client = new lark.Client({
      appId: rec.appId,
      appSecret,
      domain: toLarkDomain(rec.domain),
      loggerLevel: lark.LoggerLevel.warn,
    });

    // Fetch bot identity (open_id & name) so we can accurately detect @bot mentions
    const info = await this.testConnection({
      appId: rec.appId,
      appSecret,
      domain: rec.domain,
    });
    if (!info.ok) {
      this.db.updateBot(rec.id, {
        status: 'error',
        lastError: info.error || 'Failed to authenticate Feishu bot',
      });
      return;
    }

    const updatedRec =
      this.db.updateBot(rec.id, {
        botOpenId: info.botOpenId ?? rec.botOpenId,
        botName: info.botName ?? rec.botName,
      }) || rec;

    const dispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data: Record<string, unknown>) => {
        try {
          const message = (data.message || {}) as Record<string, unknown>;
          const sender = (data.sender || {}) as Record<string, unknown>;
          const senderId = (sender.sender_id || {}) as Record<string, unknown>;
          const senderOpenId = String(senderId.open_id || '');
          if (!senderOpenId) return;

          // Ignore messages from bots themselves
          if (sender.sender_type === 'app' || senderOpenId === updatedRec.botOpenId) {
            return;
          }

          const rawMentions = Array.isArray(message.mentions)
            ? (message.mentions as Array<Record<string, unknown>>)
            : [];
          const mentions = rawMentions
            .map((m) => {
              const idObj = (m.id || {}) as Record<string, unknown>;
              return {
                key: String(m.key || ''),
                openId: String(idObj.open_id || ''),
                name: String(m.name || ''),
              };
            })
            .filter((m) => Boolean(m.openId));

          for (const m of mentions) {
            if (m.openId && m.name) {
              this.cacheUserName(rec.id, m.openId, m.name);
            }
          }

          const senderName = await this.resolveUserName(rec.id, senderOpenId);

          const evt: FeishuInboundMessageEvent = {
            eventId: String(data.event_id || message.message_id || `${Date.now()}`),
            botId: rec.id,
            chatId: String(message.chat_id || ''),
            chatType: String(message.chat_type || 'group'),
            threadId: message.thread_id ? String(message.thread_id) : null,
            messageId: String(message.message_id || ''),
            messageType: String(message.message_type || 'text'),
            content: String(message.content || '{}'),
            senderOpenId,
            senderName,
            mentions,
          };

          // Process asynchronously so the WebSocket ack returns immediately
          void this.callbacks.onMessage(evt).catch((err) => {
            console.error(`[agy-feishu] onMessage error (bot=${rec.id}):`, err);
          });
        } catch (err) {
          console.error(`[agy-feishu] parse message event error (bot=${rec.id}):`, err);
        }
      },

      'card.action.trigger': async (data: Record<string, unknown>) => {
        try {
          const operator = (data.operator || {}) as Record<string, unknown>;
          const action = (data.action || {}) as Record<string, unknown>;
          const context = (data.context || {}) as Record<string, unknown>;

          const evt: FeishuCardActionEvent = {
            botId: rec.id,
            operatorOpenId: String(operator.open_id || ''),
            messageId: context.open_message_id ? String(context.open_message_id) : undefined,
            chatId: context.open_chat_id ? String(context.open_chat_id) : undefined,
            actionValue:
              action.value && typeof action.value === 'object'
                ? (action.value as Record<string, unknown>)
                : {},
            formValue:
              action.form_value && typeof action.form_value === 'object'
                ? (action.form_value as Record<string, unknown>)
                : {},
          };

          return await this.callbacks.onCardAction(evt);
        } catch (err) {
          console.error(`[agy-feishu] onCardAction error (bot=${rec.id}):`, err);
          return {
            toast: {
              type: 'error',
              content: `操作失败：${err instanceof Error ? err.message : String(err)}`,
            },
          };
        }
      },
    });

    const wsClient = new lark.WSClient({
      appId: rec.appId,
      appSecret,
      domain: toLarkDomain(rec.domain),
      loggerLevel: lark.LoggerLevel.warn,
    });

    try {
      await wsClient.start({ eventDispatcher: dispatcher });
      this.bots.set(rec.id, {
        record: updatedRec,
        client,
        wsClient,
        userNameCache: new Map(),
      });
      this.db.updateBot(rec.id, { status: 'connected', lastError: null });
      // Best-effort sync of native Feishu `/` slash command autocomplete menu
      void syncBotSlashCommands(client).catch(() => undefined);
    } catch (err) {
      this.db.updateBot(rec.id, {
        status: 'error',
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async stopBot(botId: string): Promise<void> {
    const managed = this.bots.get(botId);
    if (!managed) return;
    this.bots.delete(botId);
    try {
      const ws = managed.wsClient as unknown as { close?: (opts?: { force?: boolean }) => void };
      ws.close?.({ force: true });
    } catch {
      // ignore
    }
    this.db.updateBot(botId, { status: 'disconnected' });
  }

  async stopAll(): Promise<void> {
    for (const id of [...this.bots.keys()]) {
      await this.stopBot(id);
    }
  }

  async sendCardWithMeta(opts: {
    botId: string;
    chatId: string;
    replyToMessageId?: string | null;
    replyInThread?: boolean;
    card: Record<string, unknown>;
  }): Promise<{ messageId: string | null; threadId: string | null }> {
    const client = this.getClient(opts.botId);
    if (!client) return { messageId: null, threadId: null };

    if (opts.replyToMessageId) {
      const resp = await client.im.message.reply({
        path: { message_id: opts.replyToMessageId },
        data: {
          msg_type: 'interactive',
          content: JSON.stringify(opts.card),
          reply_in_thread: Boolean(opts.replyInThread),
        },
      });
      return {
        messageId: resp.data?.message_id ?? null,
        threadId: (resp.data as { thread_id?: string } | undefined)?.thread_id ?? null,
      };
    }

    const resp = await client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: opts.chatId,
        msg_type: 'interactive',
        content: JSON.stringify(opts.card),
      },
    });
    return {
      messageId: resp.data?.message_id ?? null,
      threadId: (resp.data as { thread_id?: string } | undefined)?.thread_id ?? null,
    };
  }

  async sendCard(opts: {
    botId: string;
    chatId: string;
    replyToMessageId?: string | null;
    replyInThread?: boolean;
    card: Record<string, unknown>;
  }): Promise<string | null> {
    const res = await this.sendCardWithMeta(opts);
    return res.messageId;
  }

  async patchCard(botId: string, messageId: string, card: Record<string, unknown>): Promise<void> {
    const client = this.getClient(botId);
    if (!client) return;
    await client.im.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) },
    });
  }
}
