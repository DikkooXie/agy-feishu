import fs from 'node:fs';
import type { AgyFeishuDB } from '../shared/db.js';
import type {
  AttachmentInfo,
  BindingRecord,
  MentionInfo,
  QuestionAnswer,
  QuestionSpec,
  QueueItemRecord,
  Role,
} from '../shared/types.js';
import { AntigravityClient } from './agentapi.js';
import {
  BotPool,
  type FeishuCardActionEvent,
  type FeishuCardActionResponse,
  type FeishuInboundMessageEvent,
} from './bot-pool.js';
import {
  buildDesktopSyncCard,
  buildNoticeCard,
  buildQuestionCard,
  buildQueuedCard,
  buildStreamingCard,
} from './cards.js';
import { IntentClassifier } from './intent-classifier.js';
import { downloadMessageResource, uploadAndSendLocalFile } from './media.js';
import {
  canInterrupt,
  canManageSession,
  checkQuestionAnswerPermission,
  resolveEffectiveRole,
} from './rbac.js';
import { TurnStreamer } from './streamer.js';
import { extractLatestTurn, getLatestStepIndex } from './transcript.js';

interface RecentUserEntry {
  botId: string;
  openId: string;
  name: string;
  chatId: string;
  lastSeenAt: string;
}

interface QuestionWaiter {
  resolve: (answers: QuestionAnswer[]) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class DaemonController {
  readonly pool: BotPool;
  readonly agy: AntigravityClient;
  readonly classifier: IntentClassifier;

  private streamers = new Map<string, TurnStreamer>();
  private questionWaiters = new Map<string, QuestionWaiter>();
  private recentUsers = new Map<string, RecentUserEntry>();
  private dispatching = new Set<string>();

  constructor(
    readonly db: AgyFeishuDB,
    agy?: AntigravityClient,
  ) {
    this.agy = agy || new AntigravityClient();
    this.classifier = new IntentClassifier(db, this.agy);
    this.pool = new BotPool(db, {
      onMessage: (evt) => this.handleInboundMessage(evt),
      onCardAction: (evt) => this.handleCardAction(evt),
    });
  }

  async start(): Promise<void> {
    await this.pool.syncFromDb();
  }

  async stop(): Promise<void> {
    for (const streamer of this.streamers.values()) {
      streamer.stop();
    }
    this.streamers.clear();
    for (const [id, w] of this.questionWaiters) {
      clearTimeout(w.timer);
      w.reject(new Error('Daemon shutting down'));
      this.questionWaiters.delete(id);
    }
    await this.pool.stopAll();
  }

  listRecentUsers(botId?: string): RecentUserEntry[] {
    const all = [...this.recentUsers.values()];
    const filtered = botId ? all.filter((u) => u.botId === botId) : all;
    return filtered.sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt)).slice(0, 50);
  }

  private trackRecentUser(evt: FeishuInboundMessageEvent): void {
    this.recentUsers.set(`${evt.botId}:${evt.senderOpenId}`, {
      botId: evt.botId,
      openId: evt.senderOpenId,
      name: evt.senderName,
      chatId: evt.chatId,
      lastSeenAt: new Date().toISOString(),
    });
  }

  // ---- Inbound Feishu Messages ----
  async handleInboundMessage(evt: FeishuInboundMessageEvent): Promise<void> {
    if (!this.db.markEventProcessed(evt.eventId)) return;
    this.trackRecentUser(evt);

    const bot = this.pool.getManagedBot(evt.botId);
    if (!bot) return;

    const binding = this.db.resolveBinding(evt.botId, evt.chatId, evt.threadId);
    const isGroup = evt.chatType === 'group';
    const mentionedBot = bot.botOpenId
      ? evt.mentions.some((m) => m.openId === bot.botOpenId)
      : evt.mentions.length > 0;

    const triggerMode = binding?.triggerMode || 'mention';
    if (isGroup && triggerMode === 'mention' && !mentionedBot) {
      return;
    }

    const { text: cleanText, attachmentsMeta } = parseFeishuMessageContent(
      evt.messageType,
      evt.content,
      evt.mentions,
      bot.botOpenId,
    );

    const otherMentions: MentionInfo[] = evt.mentions.filter(
      (m) => !bot.botOpenId || m.openId !== bot.botOpenId,
    );

    // Check RBAC
    const role = resolveEffectiveRole(this.db, evt.botId, evt.senderOpenId, {
      chatId: evt.chatId,
      bindingId: binding?.id,
    });

    if (!role) {
      const noOwnerYet = !this.db.hasAnyOwner(evt.botId);
      const hint = noOwnerYet
        ? `当前机器人尚未配置 Owner。\n请在 Antigravity App 的 **agy-feishu** 管理面板 ->「成员与权限」中，直接一键将你设为 Owner，或手动添加你的 Open ID：\`${evt.senderOpenId}\`。`
        : `你（\`${evt.senderName}\`）暂无权限调用此机器人。\n请联系群内管理员通过 \`@机器人 给 @${evt.senderName} 开协作者权限\` 或在 Antigravity App 管理面板中为你授权。`;
      await this.pool.sendCard({
        botId: evt.botId,
        chatId: evt.chatId,
        replyToMessageId: evt.messageId,
        replyInThread: Boolean(evt.threadId),
        card: buildNoticeCard({ title: '🔒 暂无调用权限', markdown: hint, template: 'orange' }),
      });
      return;
    }

    // Handle explicit slash commands
    if (cleanText.startsWith('/')) {
      const handled = await this.handleSlashCommand({
        evt,
        botId: evt.botId,
        role,
        binding,
        cleanText,
      });
      if (handled) return;
    }

    // If no binding exists yet for this chat/thread
    let activeBinding = binding;
    if (!activeBinding) {
      if (!canManageSession(role)) {
        await this.pool.sendCard({
          botId: evt.botId,
          chatId: evt.chatId,
          replyToMessageId: evt.messageId,
          replyInThread: Boolean(evt.threadId),
          card: buildNoticeCard({
            title: 'ℹ️ 当前群/话题尚未绑定 Antigravity 会话',
            markdown: '请由 Admin 或 Owner 发送 `/new` 创建新会话，或在 Antigravity App 的 **agy-feishu** 管理面板中绑定已有会话。',
            template: 'blue',
          }),
        });
        return;
      }

      // Auto-create a new Antigravity conversation and bind to current chat/thread
      const convId = await this.agy.newConversation({
        model: bot.defaultModel || undefined,
        title: `Feishu ${evt.threadId ? 'Thread' : 'Chat'} ${evt.chatId.slice(-6)}`,
        prompt: this.formatPromptForAgent({
          botName: bot.name,
          chatId: evt.chatId,
          threadId: evt.threadId,
          senderName: evt.senderName,
          senderOpenId: evt.senderOpenId,
          role,
          mentions: otherMentions,
          content: cleanText,
          attachments: [],
        }),
      });

      activeBinding = this.db.upsertBinding({
        botId: evt.botId,
        chatId: evt.chatId,
        threadId: evt.threadId,
        conversationId: convId,
        title: `Feishu ${evt.threadId ? 'Thread' : 'Chat'} ${evt.chatId.slice(-6)}`,
        bidirectionalSync: true,
        triggerMode: 'mention',
        createdBy: evt.senderOpenId,
      });

      const convTitle = await this.agy.getConversationTitle(convId).catch(() => '新会话');
      const cardId = await this.pool.sendCard({
        botId: evt.botId,
        chatId: evt.chatId,
        replyToMessageId: evt.messageId,
        replyInThread: Boolean(evt.threadId),
        card: buildStreamingCard({
          status: 'running',
          botId: evt.botId,
          bindingId: activeBinding.id,
          conversationId: convId,
          conversationTitle: convTitle,
          senderName: evt.senderName,
          senderOpenId: evt.senderOpenId,
          bodyMarkdown: '_已自动创建并绑定新会话，正在思考中…_',
          queueCount: 0,
        }),
      });

      this.db.setActiveTurn({
        conversationId: convId,
        source: 'feishu',
        botId: evt.botId,
        bindingId: activeBinding.id,
        queueItemId: null,
        initiatorOpenId: evt.senderOpenId,
        initiatorName: evt.senderName,
        initiatorRole: role,
        mentions: otherMentions,
        cardMessageId: cardId,
        interruptMode: 'none',
        interruptBy: null,
      });

      if (cardId) {
        this.startStreamer({
          conversationId: convId,
          conversationTitle: convTitle,
          botId: evt.botId,
          bindingId: activeBinding.id,
          chatId: evt.chatId,
          threadId: evt.threadId,
          cardMessageId: cardId,
          senderName: evt.senderName,
          senderOpenId: evt.senderOpenId,
          baselineStepIndex: -1,
        });
      }
      return;
    }

    // Download incoming image/file attachments if any
    const attachments: AttachmentInfo[] = [];
    const client = this.pool.getClient(evt.botId);
    if (client && attachmentsMeta.length > 0) {
      for (const meta of attachmentsMeta) {
        try {
          const downloaded = await downloadMessageResource({
            client,
            conversationId: activeBinding.conversationId,
            messageId: evt.messageId,
            fileKey: meta.fileKey,
            type: meta.type,
            fileName: meta.fileName,
          });
          attachments.push(downloaded);
        } catch (err) {
          console.error('[agy-feishu] attachment download failed:', err);
        }
      }
    }

    const activeTurn = this.db.getActiveTurn(activeBinding.conversationId);

    // If conversation is currently RUNNING
    if (activeTurn) {
      // Owner/Admin control-plane intent classification (L1 + L2 flash_lite)
      if (canInterrupt(role)) {
        const classified = await this.classifier.classify(cleanText);
        if (classified.intent === 'ABORT_AND_CLEAR') {
          await this.triggerAbortAndClear(activeBinding.conversationId, evt.senderName, {
            botId: evt.botId,
            chatId: evt.chatId,
            replyToMessageId: evt.messageId,
            replyInThread: Boolean(evt.threadId),
          });
          return;
        }
        if (classified.intent === 'INTERRUPT') {
          await this.triggerInterrupt(activeBinding.conversationId, evt.senderName, {
            botId: evt.botId,
            binding: activeBinding,
            chatId: evt.chatId,
            threadId: evt.threadId,
            replyToMessageId: evt.messageId,
            senderOpenId: evt.senderOpenId,
            mentions: otherMentions,
            attachments,
            replacementInstruction: classified.newInstruction,
          });
          return;
        }
      }

      // Enqueue into FIFO queue
      const item = this.db.enqueueItem({
        conversationId: activeBinding.conversationId,
        bindingId: activeBinding.id,
        botId: evt.botId,
        chatId: evt.chatId,
        threadId: evt.threadId,
        messageId: evt.messageId,
        senderOpenId: evt.senderOpenId,
        senderName: evt.senderName,
        content: cleanText,
        mentions: otherMentions,
        attachments,
        priority: 0,
      });

      const pending = this.db.listPendingQueue(activeBinding.conversationId);
      const pos = Math.max(1, pending.findIndex((p) => p.id === item.id) + 1);
      const convTitle = await this.agy
        .getConversationTitle(activeBinding.conversationId)
        .catch(() => activeBinding.title || '当前会话');
      const qCardId = await this.pool.sendCard({
        botId: evt.botId,
        chatId: evt.chatId,
        replyToMessageId: evt.messageId,
        replyInThread: Boolean(evt.threadId),
        card: buildQueuedCard({
          botId: evt.botId,
          bindingId: activeBinding.id,
          conversationId: activeBinding.conversationId,
          conversationTitle: convTitle,
          queueItemId: item.id,
          senderName: evt.senderName,
          senderOpenId: evt.senderOpenId,
          position: pos,
          preview: cleanText || '(附件)',
        }),
      });
      if (qCardId) {
        this.db.updateQueueItemStatus(item.id, 'pending', qCardId);
      }
      return;
    }

    // Idle -> enqueue and dispatch immediately
    const item = this.db.enqueueItem({
      conversationId: activeBinding.conversationId,
      bindingId: activeBinding.id,
      botId: evt.botId,
      chatId: evt.chatId,
      threadId: evt.threadId,
      messageId: evt.messageId,
      senderOpenId: evt.senderOpenId,
      senderName: evt.senderName,
      content: cleanText,
      mentions: otherMentions,
      attachments,
      priority: 0,
    });
    await this.dispatchNext(activeBinding.conversationId, item.id);
  }

  private async handleSlashCommand(opts: {
    evt: FeishuInboundMessageEvent;
    botId: string;
    role: Role;
    binding: BindingRecord | null;
    cleanText: string;
  }): Promise<boolean> {
    const [cmdRaw, ...rest] = opts.cleanText.trim().split(/\s+/);
    const cmd = cmdRaw.toLowerCase();
    const arg = rest.join(' ').trim();

    if (cmd === '/help') {
      const md = [
        '**可用命令（需 @机器人）：**',
        '- `/status` — 查看当前绑定的会话与队列状态',
        '- `/new [标题]` — （Admin/Owner）创建新的 Antigravity 会话并绑定到当前群/话题',
        '- `/bind <conversation_id>` — （Admin/Owner）绑定本机已有的 Antigravity 会话',
        '- `/unbind` — （Admin/Owner）解除当前群/话题绑定',
        '- `/stop` — （Admin/Owner）仅打断当前正在执行的任务，保留排队',
        '- `/clear` — （Admin/Owner）终止当前任务并清空所有排队',
        '- `/sync on|off` — （Admin/Owner）开启或关闭桌面端双向同步',
        '',
        '**自然语言授权（Admin/Owner）：**',
        '- 直接 `@机器人 给 @张三 开协作者权限` 或 `@机器人 把 @李四 设为管理员`',
      ].join('\n');
      await this.pool.sendCard({
        botId: opts.botId,
        chatId: opts.evt.chatId,
        replyToMessageId: opts.evt.messageId,
        replyInThread: Boolean(opts.evt.threadId),
        card: buildNoticeCard({ title: '📘 agy-feishu 使用说明', markdown: md }),
      });
      return true;
    }

    if (cmd === '/status') {
      const b = opts.binding;
      if (!b) {
        await this.pool.sendCard({
          botId: opts.botId,
          chatId: opts.evt.chatId,
          replyToMessageId: opts.evt.messageId,
          replyInThread: Boolean(opts.evt.threadId),
          card: buildNoticeCard({
            title: '📊 会话状态',
            markdown: '当前群/话题尚未绑定 Antigravity 会话。',
            template: 'grey',
          }),
        });
        return true;
      }
      const turn = this.db.getActiveTurn(b.conversationId);
      const pending = this.db.listPendingQueue(b.conversationId);
      const md = [
        `- **绑定范围**：${b.threadId ? `话题 \`${b.threadId}\`` : `群级 \`${b.chatId}\``}`,
        `- **Antigravity 会话**：\`${b.conversationId}\``,
        `- **运行状态**：${turn ? `🟡 运行中（发起人：${turn.initiatorName || '桌面端'}）` : '🟢 空闲'}`,
        `- **排队数量**：${pending.length} 条`,
        `- **桌面端双向同步**：${b.bidirectionalSync ? '已开启' : '已关闭'}`,
        `- **你的权限**：\`${opts.role}\``,
      ].join('\n');
      await this.pool.sendCard({
        botId: opts.botId,
        chatId: opts.evt.chatId,
        replyToMessageId: opts.evt.messageId,
        replyInThread: Boolean(opts.evt.threadId),
        card: buildNoticeCard({ title: '📊 agy-feishu 会话状态', markdown: md }),
      });
      return true;
    }

    if (cmd === '/stop' || cmd === '/clear') {
      if (!canInterrupt(opts.role)) {
        await this.pool.sendCard({
          botId: opts.botId,
          chatId: opts.evt.chatId,
          replyToMessageId: opts.evt.messageId,
          replyInThread: Boolean(opts.evt.threadId),
          card: buildNoticeCard({
            title: '🔒 权限不足',
            markdown: '仅 Owner 或 Admin 可打断或终止会话。',
            template: 'orange',
          }),
        });
        return true;
      }
      if (!opts.binding) return true;
      if (cmd === '/clear') {
        await this.triggerAbortAndClear(opts.binding.conversationId, opts.evt.senderName, {
          botId: opts.botId,
          chatId: opts.evt.chatId,
          replyToMessageId: opts.evt.messageId,
          replyInThread: Boolean(opts.evt.threadId),
        });
      } else {
        await this.triggerInterrupt(opts.binding.conversationId, opts.evt.senderName, {
          botId: opts.botId,
          binding: opts.binding,
          chatId: opts.evt.chatId,
          threadId: opts.evt.threadId,
          replyToMessageId: opts.evt.messageId,
          senderOpenId: opts.evt.senderOpenId,
          mentions: [],
          attachments: [],
          replacementInstruction: arg || undefined,
        });
      }
      return true;
    }

    if (cmd === '/new' || cmd === '/bind' || cmd === '/unbind' || cmd === '/sync') {
      if (!canManageSession(opts.role)) {
        await this.pool.sendCard({
          botId: opts.botId,
          chatId: opts.evt.chatId,
          replyToMessageId: opts.evt.messageId,
          replyInThread: Boolean(opts.evt.threadId),
          card: buildNoticeCard({
            title: '🔒 权限不足',
            markdown: '仅 Owner 或 Admin 可管理会话绑定。',
            template: 'orange',
          }),
        });
        return true;
      }

      if (cmd === '/new') {
        const bot = this.pool.getManagedBot(opts.botId);
        const convId = await this.agy.newConversation({
          model: bot?.defaultModel || undefined,
          title: arg || `Feishu ${opts.evt.threadId ? 'Thread' : 'Chat'}`,
          prompt: `你现在已绑定到飞书协作空间（chat_id: ${opts.evt.chatId}）。请简短问好，等待团队成员 @ 你下达任务。`,
        });
        this.db.upsertBinding({
          botId: opts.botId,
          chatId: opts.evt.chatId,
          threadId: opts.evt.threadId,
          conversationId: convId,
          title: arg || null,
          bidirectionalSync: true,
          createdBy: opts.evt.senderOpenId,
        });
        await this.pool.sendCard({
          botId: opts.botId,
          chatId: opts.evt.chatId,
          replyToMessageId: opts.evt.messageId,
          replyInThread: Boolean(opts.evt.threadId),
          card: buildNoticeCard({
            title: '✅ 已新建并绑定会话',
            markdown: `新会话 \`${convId}\` 已绑定到当前${opts.evt.threadId ? '话题' : '群聊'}。`,
            template: 'green',
          }),
        });
        return true;
      }

      if (cmd === '/bind') {
        if (!arg) {
          await this.pool.sendCard({
            botId: opts.botId,
            chatId: opts.evt.chatId,
            replyToMessageId: opts.evt.messageId,
            replyInThread: Boolean(opts.evt.threadId),
            card: buildNoticeCard({
              title: '用法提示',
              markdown: '请提供要绑定的 Antigravity 会话 ID，例如：`/bind <conversation-uuid>`，或直接在 Antigravity App 管理面板中下拉选择绑定。',
              template: 'orange',
            }),
          });
          return true;
        }
        this.db.upsertBinding({
          botId: opts.botId,
          chatId: opts.evt.chatId,
          threadId: opts.evt.threadId,
          conversationId: arg,
          bidirectionalSync: true,
          createdBy: opts.evt.senderOpenId,
        });
        await this.pool.sendCard({
          botId: opts.botId,
          chatId: opts.evt.chatId,
          replyToMessageId: opts.evt.messageId,
          replyInThread: Boolean(opts.evt.threadId),
          card: buildNoticeCard({
            title: '🔗 会话绑定成功',
            markdown: `当前${opts.evt.threadId ? '话题' : '群聊'}已绑定到 Antigravity 会话 \`${arg}\`。`,
            template: 'green',
          }),
        });
        return true;
      }

      if (cmd === '/unbind') {
        if (opts.binding) {
          this.db.deleteBinding(opts.binding.id);
        }
        await this.pool.sendCard({
          botId: opts.botId,
          chatId: opts.evt.chatId,
          replyToMessageId: opts.evt.messageId,
          replyInThread: Boolean(opts.evt.threadId),
          card: buildNoticeCard({
            title: '🔓 已解除绑定',
            markdown: '当前群/话题已与 Antigravity 会话解绑（本地会话记录保留不受影响）。',
            template: 'grey',
          }),
        });
        return true;
      }

      if (cmd === '/sync' && opts.binding) {
        const enable = arg.toLowerCase() !== 'off';
        this.db.updateBinding(opts.binding.id, { bidirectionalSync: enable });
        await this.pool.sendCard({
          botId: opts.botId,
          chatId: opts.evt.chatId,
          replyToMessageId: opts.evt.messageId,
          replyInThread: Boolean(opts.evt.threadId),
          card: buildNoticeCard({
            title: '🔄 双向同步设置已更新',
            markdown: `桌面端对话同步已**${enable ? '开启' : '关闭'}**。`,
            template: 'green',
          }),
        });
        return true;
      }
    }

    return false;
  }

  // ---- Dispatch & Queueing ----
  async dispatchNext(conversationId: string, specificItemId?: string): Promise<void> {
    if (this.dispatching.has(conversationId)) return;
    if (this.db.getActiveTurn(conversationId)) return;

    this.dispatching.add(conversationId);
    try {
      const item: QueueItemRecord | null = specificItemId
        ? (() => {
            const found = this.db.getQueueItem(specificItemId);
            if (!found || found.status !== 'pending') return null;
            return this.db.updateQueueItemStatus(found.id, 'running');
          })()
        : this.db.popNextQueueItem(conversationId);

      if (!item) return;

      const bot = this.pool.getManagedBot(item.botId);
      const binding = this.db.getBinding(item.bindingId);
      if (!bot || !binding) {
        this.db.updateQueueItemStatus(item.id, 'cancelled');
        return;
      }

      const role =
        resolveEffectiveRole(this.db, item.botId, item.senderOpenId, {
          chatId: item.chatId,
          bindingId: item.bindingId,
        }) || 'collaborator';

      const baselineStepIndex = getLatestStepIndex(conversationId);
      const pendingCount = this.db.listPendingQueue(conversationId).length;
      const convTitle = await this.agy
        .getConversationTitle(conversationId)
        .catch(() => binding.title || '当前会话');

      // Reuse queued card if present, otherwise send a new streaming card
      let cardMessageId = item.cardMessageId;
      const runningCard = buildStreamingCard({
        status: 'running',
        botId: item.botId,
        bindingId: item.bindingId,
        conversationId,
        conversationTitle: convTitle,
        senderName: item.senderName,
        senderOpenId: item.senderOpenId,
        bodyMarkdown: '_正在提交给 Antigravity 执行…_',
        queueCount: pendingCount,
      });

      if (cardMessageId) {
        await this.pool.patchCard(item.botId, cardMessageId, runningCard).catch(() => undefined);
      } else {
        cardMessageId = await this.pool.sendCard({
          botId: item.botId,
          chatId: item.chatId,
          replyToMessageId: item.messageId,
          replyInThread: Boolean(item.threadId),
          card: runningCard,
        });
      }

      this.db.setActiveTurn({
        conversationId,
        source: 'feishu',
        botId: item.botId,
        bindingId: item.bindingId,
        queueItemId: item.id,
        initiatorOpenId: item.senderOpenId,
        initiatorName: item.senderName,
        initiatorRole: role,
        mentions: item.mentions,
        cardMessageId,
        interruptMode: 'none',
        interruptBy: null,
      });

      if (cardMessageId) {
        this.startStreamer({
          conversationId,
          conversationTitle: convTitle,
          botId: item.botId,
          bindingId: item.bindingId,
          chatId: item.chatId,
          threadId: item.threadId,
          cardMessageId,
          senderName: item.senderName,
          senderOpenId: item.senderOpenId,
          baselineStepIndex,
        });
      }

      const formattedPrompt = this.formatPromptForAgent({
        botName: bot.name,
        chatId: item.chatId,
        threadId: item.threadId,
        senderName: item.senderName,
        senderOpenId: item.senderOpenId,
        role,
        mentions: item.mentions,
        content: item.content,
        attachments: item.attachments,
      });

      try {
        // Do NOT pass `model` here so messages strictly follow the model selected in the mounted conversation.
        await this.agy.sendMessageAsUser({
          conversationId,
          content: formattedPrompt,
        });
      } catch (err) {
        const streamer = this.streamers.get(conversationId);
        if (streamer) {
          await streamer.finish({
            status: 'error',
            note: `注入 Antigravity 失败：${err instanceof Error ? err.message : String(err)}`,
          });
          this.streamers.delete(conversationId);
        }
        this.db.updateQueueItemStatus(item.id, 'done');
        this.db.clearActiveTurn(conversationId);
      }
    } finally {
      this.dispatching.delete(conversationId);
    }
  }

  private startStreamer(opts: {
    conversationId: string;
    conversationTitle?: string;
    botId: string;
    bindingId: string;
    chatId: string;
    threadId: string | null;
    cardMessageId: string;
    senderName: string;
    senderOpenId?: string | null;
    baselineStepIndex: number;
  }): void {
    const existing = this.streamers.get(opts.conversationId);
    if (existing) existing.stop();

    const client = this.pool.getClient(opts.botId);
    if (!client) return;

    const streamer = new TurnStreamer({
      ...opts,
      client,
      getQueueCount: () => this.db.listPendingQueue(opts.conversationId).length,
    });
    this.streamers.set(opts.conversationId, streamer);
    streamer.start();
  }

  private formatPromptForAgent(opts: {
    botName: string;
    chatId: string;
    threadId: string | null;
    senderName: string;
    senderOpenId: string;
    role: Role;
    mentions: MentionInfo[];
    content: string;
    attachments: AttachmentInfo[];
  }): string {
    const headerLines = [
      `[agy-feishu | bot=${opts.botName} | chat=${opts.chatId}${opts.threadId ? ` | thread=${opts.threadId}` : ''}]`,
      `[sender: ${opts.senderName} (${opts.senderOpenId}) | role: ${opts.role}]`,
    ];
    if (opts.mentions.length > 0) {
      const mStr = opts.mentions.map((m) => `${m.name} (${m.openId})`).join(', ');
      headerLines.push(`[mentions: ${mStr}]`);
    }
    if (opts.attachments.length > 0) {
      const aStr = opts.attachments
        .map((a) => `${a.type}: ${a.fileName} -> ${a.localPath}`)
        .join('; ');
      headerLines.push(`[attachments: ${aStr}]`);
    }
    return `${headerLines.join('\n')}\n\n${opts.content || '（用户仅发送了附件，请查看上方附件路径）'}`;
  }

  // ---- Interrupt vs Abort-and-Clear ----
  async triggerInterrupt(
    conversationId: string,
    actorName: string,
    opts?: {
      botId?: string;
      binding?: BindingRecord;
      chatId?: string;
      threadId?: string | null;
      replyToMessageId?: string;
      senderOpenId?: string;
      mentions?: MentionInfo[];
      attachments?: AttachmentInfo[];
      replacementInstruction?: string;
    },
  ): Promise<void> {
    this.db.markInterrupt(conversationId, 'interrupt', actorName);

    // If replacement instruction is provided, push it to the front of the queue (high priority)
    if (opts?.replacementInstruction && opts.binding && opts.botId && opts.chatId) {
      this.db.enqueueItem({
        conversationId,
        bindingId: opts.binding.id,
        botId: opts.botId,
        chatId: opts.chatId,
        threadId: opts.threadId ?? null,
        messageId: opts.replyToMessageId || '',
        senderOpenId: opts.senderOpenId || 'admin',
        senderName: actorName,
        content: opts.replacementInstruction,
        mentions: opts.mentions || [],
        attachments: opts.attachments || [],
        priority: 100,
      });
    }

    if (opts?.botId && opts.chatId) {
      const note = opts.replacementInstruction
        ? `已请求打断当前任务（原排队保留），中止后将优先插队执行你的新指令。`
        : `已请求打断当前正在执行的任务（队列中其他成员的排队消息将保留）。`;
      await this.pool.sendCard({
        botId: opts.botId,
        chatId: opts.chatId,
        replyToMessageId: opts.replyToMessageId,
        replyInThread: Boolean(opts.threadId),
        card: buildNoticeCard({ title: '🛑 正在打断当前任务', markdown: note, template: 'orange' }),
      });
    }
  }

  async triggerAbortAndClear(
    conversationId: string,
    actorName: string,
    notify?: {
      botId: string;
      chatId: string;
      replyToMessageId?: string;
      replyInThread?: boolean;
    },
  ): Promise<{ cancelledCount: number }> {
    this.db.markInterrupt(conversationId, 'abort_and_clear', actorName);
    const cancelled = this.db.cancelPendingQueue(conversationId);

    // Update cancelled queue cards
    for (const item of cancelled) {
      if (item.cardMessageId) {
        await this.pool
          .patchCard(
            item.botId,
            item.cardMessageId,
            buildNoticeCard({
              title: '⛔ 排队任务已取消',
              markdown: `管理员 **${actorName}** 已终止并清空当前会话队列，你的排队请求已取消。`,
              template: 'grey',
            }),
          )
          .catch(() => undefined);
      }
    }

    if (notify) {
      await this.pool.sendCard({
        botId: notify.botId,
        chatId: notify.chatId,
        replyToMessageId: notify.replyToMessageId,
        replyInThread: notify.replyInThread,
        card: buildNoticeCard({
          title: '⛔ 正在终止并清空会话队列',
          markdown: `管理员 **${actorName}** 已触发终止并清空策略：当前执行将立即中止，已取消 **${cancelled.length}** 条排队消息。`,
          template: 'red',
        }),
      });
    }

    return { cancelledCount: cancelled.length };
  }

  // ---- Card Action Callbacks ----
  async handleCardAction(evt: FeishuCardActionEvent): Promise<FeishuCardActionResponse> {
    const action = String(evt.actionValue.action || '');
    const conversationId = String(evt.actionValue.conversationId || '');
    const bindingId = evt.actionValue.bindingId ? String(evt.actionValue.bindingId) : null;

    const role = resolveEffectiveRole(this.db, evt.botId, evt.operatorOpenId, {
      chatId: evt.chatId,
      bindingId,
    });
    const operatorName = await this.pool.resolveUserName(evt.botId, evt.operatorOpenId);

    if (action === 'interrupt') {
      if (!canInterrupt(role)) {
        return { toast: { type: 'warning', content: '仅 Owner 或 Admin 可打断当前任务' } };
      }
      await this.triggerInterrupt(conversationId, operatorName);
      return { toast: { type: 'info', content: '已发送打断信号，当前步骤结束后立即中止' } };
    }

    if (action === 'abort_and_clear') {
      if (!canInterrupt(role)) {
        return { toast: { type: 'warning', content: '仅 Owner 或 Admin 可终止并清空队列' } };
      }
      const { cancelledCount } = await this.triggerAbortAndClear(conversationId, operatorName);
      return {
        toast: {
          type: 'warning',
          content: `已触发终止并清空（取消 ${cancelledCount} 条排队任务）`,
        },
      };
    }

    if (action === 'cancel_queue_item') {
      const queueItemId = String(evt.actionValue.queueItemId || '');
      const item = this.db.getQueueItem(queueItemId);
      if (!item || item.status !== 'pending') {
        return { toast: { type: 'info', content: '该排队项已执行或已取消' } };
      }
      const isOwnerOrAdmin = canInterrupt(role);
      if (!isOwnerOrAdmin && item.senderOpenId !== evt.operatorOpenId) {
        return { toast: { type: 'warning', content: '只能取消自己排队的任务，或由管理员取消' } };
      }
      this.db.updateQueueItemStatus(item.id, 'cancelled');
      return {
        toast: { type: 'success', content: '已取消该排队任务' },
        card: {
          type: 'raw',
          data: buildNoticeCard({
            title: '❌ 排队任务已取消',
            markdown: `由 **${operatorName}** 取消了排队请求。`,
            template: 'grey',
          }),
        },
      };
    }

    if (action === 'submit_question') {
      const questionId = String(evt.actionValue.questionId || '');
      const pq = this.db.getPendingQuestion(questionId);
      if (!pq) {
        return { toast: { type: 'error', content: '问答记录不存在或已过期' } };
      }
      if (pq.status !== 'pending') {
        return { toast: { type: 'info', content: '该问题已经作答或已结束' } };
      }

      const permCheck = checkQuestionAnswerPermission(
        role,
        evt.operatorOpenId,
        pq.initiatorOpenId,
      );
      if (!permCheck.allowed) {
        return { toast: { type: 'warning', content: permCheck.reason || '无权回答此问题' } };
      }

      const answers: QuestionAnswer[] = pq.questions.map((q, idx) => {
        const rawSel = evt.formValue[`q_${idx}`];
        const selected = Array.isArray(rawSel)
          ? rawSel.map(String).filter(Boolean)
          : typeof rawSel === 'string' && rawSel
            ? [rawSel]
            : [];
        const customRaw = evt.formValue[`q_${idx}_custom`];
        const customText = typeof customRaw === 'string' && customRaw.trim() ? customRaw.trim() : undefined;
        return {
          question: q.question,
          selected,
          customText,
        };
      });

      const hasAny = answers.some((a) => a.selected.length > 0 || Boolean(a.customText));
      if (!hasAny) {
        return { toast: { type: 'warning', content: '请至少选择一个选项或填写自定义说明后再提交' } };
      }

      this.db.updatePendingQuestion(pq.id, {
        status: 'answered',
        answers,
        answeredByOpenId: evt.operatorOpenId,
        answeredByName: operatorName,
      });

      const waiter = this.questionWaiters.get(pq.id);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.questionWaiters.delete(pq.id);
        waiter.resolve(answers);
      }

      const convTitle = await this.agy.getConversationTitle(pq.conversationId).catch(() => '当前会话');
      const updatedCard = buildQuestionCard({
        questionId: pq.id,
        botId: pq.botId,
        conversationId: pq.conversationId,
        conversationTitle: convTitle,
        initiatorName: pq.initiatorName,
        initiatorOpenId: pq.initiatorOpenId,
        questions: pq.questions,
        answered: { byName: operatorName, byOpenId: evt.operatorOpenId, answers },
      });

      return {
        toast: { type: 'success', content: '已提交回答，Antigravity 将继续执行' },
        card: { type: 'raw', data: updatedCard },
      };
    }

    return { toast: { type: 'info', content: '已收到操作' } };
  }

  // ---- Interactive Q&A Sync (used by both feishu_ask_question MCP tool and PreToolUse fallback) ----
  async askQuestionsInFeishu(opts: {
    conversationId: string;
    questions: QuestionSpec[];
    timeoutMs?: number;
  }): Promise<{
    answered: boolean;
    answers?: QuestionAnswer[];
    answeredByName?: string;
    reason?: string;
  }> {
    const turn = this.db.getActiveTurn(opts.conversationId);
    const bindings = this.db.findBindingsByConversation(opts.conversationId);
    const binding =
      (turn?.bindingId ? this.db.getBinding(turn.bindingId) : null) || bindings[0] || null;

    if (!binding) {
      return { answered: false, reason: 'Conversation is not bound to any Feishu chat.' };
    }

    const pq = this.db.createPendingQuestion({
      conversationId: opts.conversationId,
      botId: binding.botId,
      chatId: binding.chatId,
      threadId: binding.threadId,
      initiatorOpenId: turn?.initiatorOpenId ?? null,
      initiatorName: turn?.initiatorName ?? null,
      questions: opts.questions,
    });

    const convTitle = await this.agy.getConversationTitle(opts.conversationId).catch(() => '当前会话');
    const card = buildQuestionCard({
      questionId: pq.id,
      botId: binding.botId,
      conversationId: opts.conversationId,
      conversationTitle: convTitle,
      initiatorName: turn?.initiatorName ?? null,
      initiatorOpenId: turn?.initiatorOpenId ?? null,
      questions: opts.questions,
    });

    const cardMessageId = await this.pool.sendCard({
      botId: binding.botId,
      chatId: binding.chatId,
      replyToMessageId: turn?.cardMessageId || undefined,
      replyInThread: Boolean(binding.threadId),
      card,
    });

    if (!cardMessageId) {
      this.db.updatePendingQuestion(pq.id, { status: 'cancelled' });
      return { answered: false, reason: 'Bot is currently offline; could not send Feishu card.' };
    }

    this.db.updatePendingQuestion(pq.id, { cardMessageId });

    const timeoutMs = opts.timeoutMs ?? 5 * 60 * 1000;
    try {
      const answers = await new Promise<QuestionAnswer[]>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.questionWaiters.delete(pq.id);
          this.db.updatePendingQuestion(pq.id, { status: 'timeout' });
          reject(new Error('Timed out waiting for Feishu user response'));
        }, timeoutMs);
        this.questionWaiters.set(pq.id, { resolve, reject, timer });
      });

      const refreshed = this.db.getPendingQuestion(pq.id);
      return {
        answered: true,
        answers,
        answeredByName: refreshed?.answeredByName || undefined,
      };
    } catch (err) {
      return {
        answered: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // ---- Hook Handlers (called over IPC from hooks CLI) ----
  async handleHookPreToolUse(payload: {
    conversationId: string;
    toolCall?: { name?: string; args?: Record<string, unknown> };
  }): Promise<Record<string, unknown>> {
    const turn = this.db.getActiveTurn(payload.conversationId);

    // 1. Cooperative interrupt check
    if (turn && turn.interruptMode !== 'none') {
      return {
        decision: 'deny',
        reason: `当前任务已被飞书管理员（${turn.interruptBy || 'Admin'}）中止，请立即停止后续操作。`,
      };
    }

    // 2. Fallback interceptor for native ask_question on Feishu-initiated turns
    if (payload.toolCall?.name === 'ask_question' && turn && turn.source === 'feishu') {
      const rawQuestions = payload.toolCall.args?.questions;
      if (Array.isArray(rawQuestions) && rawQuestions.length > 0) {
        const questions = rawQuestions as QuestionSpec[];
        const res = await this.askQuestionsInFeishu({
          conversationId: payload.conversationId,
          questions,
          timeoutMs: 240_000,
        });
        if (res.answered && res.answers) {
          const formatted = res.answers
            .map((a, i) => {
              const vals = [...a.selected, ...(a.customText ? [`自定义: ${a.customText}`] : [])];
              return `Q${i + 1} (${a.question}): ${vals.join(', ')}`;
            })
            .join('\n');
          return {
            decision: 'deny',
            reason: `[agy-feishu 问答卡片已收集到飞书用户 ${res.answeredByName || ''} 的真实回答，请直接采纳以下选择继续执行，无需再次调用 ask_question]\n${formatted}`,
          };
        }
      }
    }

    // 3. Respect Antigravity native permissions for all other tools
    return { decision: 'allow' };
  }

  async handleHookInvocation(payload: {
    conversationId: string;
  }): Promise<Record<string, unknown>> {
    const turn = this.db.getActiveTurn(payload.conversationId);
    if (turn && turn.interruptMode !== 'none') {
      const msg =
        turn.interruptMode === 'abort_and_clear'
          ? `⛔ 已由飞书管理员（${turn.interruptBy || 'Admin'}）终止并清空队列。`
          : `🛑 已由飞书管理员（${turn.interruptBy || 'Admin'}）打断当前执行。`;
      return {
        terminationBehavior: 'terminate',
        injectSteps: [{ errorMessage: { userMessage: msg } }],
      };
    }
    return {};
  }

  async handleHookStop(payload: {
    conversationId: string;
    transcriptPath?: string;
    terminationReason?: string;
    error?: string;
  }): Promise<Record<string, unknown>> {
    const convId = payload.conversationId;
    const turn = this.db.getActiveTurn(convId);
    const bindings = this.db.findBindingsByConversation(convId);

    if (turn && turn.source === 'feishu') {
      const wasInterrupted = turn.interruptMode !== 'none';
      const isError = payload.terminationReason === 'ERROR' && !wasInterrupted;
      const status = wasInterrupted ? 'interrupted' : isError ? 'error' : 'done';
      const note = wasInterrupted
        ? turn.interruptMode === 'abort_and_clear'
          ? `已由 ${turn.interruptBy || 'Admin'} 终止并清空队列`
          : `已由 ${turn.interruptBy || 'Admin'} 打断当前执行`
        : isError && payload.error
          ? `执行异常：${payload.error}`
          : undefined;

      const streamer = this.streamers.get(convId);
      if (streamer) {
        await streamer.finish({
          status,
          transcriptPath: payload.transcriptPath,
          note,
        });
        this.streamers.delete(convId);
      } else if (turn.cardMessageId && turn.botId && turn.bindingId && payload.transcriptPath) {
        // Fallback if the daemon restarted mid-turn: patch the existing Feishu card from SQLite state
        const snapshot = extractLatestTurn(payload.transcriptPath);
        if (snapshot) {
          const card = buildStreamingCard({
            status,
            botId: turn.botId,
            bindingId: turn.bindingId,
            conversationId: convId,
            senderName: turn.initiatorName || '',
            senderOpenId: turn.initiatorOpenId,
            bodyMarkdown: snapshot.assistantText,
            toolSteps: snapshot.toolSteps,
            queueCount: this.db.listPendingQueue(convId).length,
            note,
          });
          await this.pool.patchCard(turn.botId, turn.cardMessageId, card).catch(() => undefined);
        }
      }

      if (turn.queueItemId) {
        this.db.updateQueueItemStatus(turn.queueItemId, wasInterrupted ? 'interrupted' : 'done');
      }

      const shouldDrainNext = turn.interruptMode !== 'abort_and_clear';
      this.db.clearActiveTurn(convId);

      if (shouldDrainNext) {
        // Trigger next queued item asynchronously
        setTimeout(() => {
          void this.dispatchNext(convId);
        }, 250);
      }
      return {};
    }

    // Desktop-initiated turn -> Bidirectional sync back to bound Feishu chats/threads
    if (turn) {
      this.db.clearActiveTurn(convId);
    }

    const syncBindings = bindings.filter((b) => b.bidirectionalSync);
    if (syncBindings.length > 0 && payload.transcriptPath && fs.existsSync(payload.transcriptPath)) {
      const snapshot = extractLatestTurn(payload.transcriptPath);
      if (snapshot && (snapshot.assistantText || snapshot.userPrompt)) {
        const lastSyncedKey = `last_synced_step_${convId}`;
        const lastSynced = Number(this.db.getMeta(lastSyncedKey) || '-1');
        if (snapshot.lastStepIndex > lastSynced) {
          this.db.setMeta(lastSyncedKey, String(snapshot.lastStepIndex));
          const convTitle = await this.agy.getConversationTitle(convId).catch(() => '当前会话');
          for (const b of syncBindings) {
            await this.pool
              .sendCard({
                botId: b.botId,
                chatId: b.chatId,
                replyToMessageId: b.threadId || undefined,
                replyInThread: Boolean(b.threadId),
                card: buildDesktopSyncCard({
                  conversationId: convId,
                  conversationTitle: convTitle,
                  userPrompt: snapshot.userPrompt,
                  assistantReply: snapshot.assistantText,
                }),
              })
              .catch(() => undefined);
          }
        }
      }
    }

    // Drain queue if anything was queued while desktop turn ran
    setTimeout(() => {
      void this.dispatchNext(convId);
    }, 250);

    return {};
  }

  async sendFileToConversationBinding(opts: {
    conversationId: string;
    filePath: string;
    fileName?: string;
  }): Promise<{ sentTo: number; kind?: string }> {
    const turn = this.db.getActiveTurn(opts.conversationId);
    const bindings = this.db.findBindingsByConversation(opts.conversationId);
    const target =
      (turn?.bindingId ? this.db.getBinding(turn.bindingId) : null) || bindings[0] || null;
    if (!target) {
      throw new Error('This conversation is not bound to any Feishu chat.');
    }
    const client = this.pool.getClient(target.botId);
    if (!client) {
      throw new Error(`Feishu bot ${target.botId} is not connected.`);
    }
    const res = await uploadAndSendLocalFile({
      client,
      chatId: target.chatId,
      threadId: target.threadId,
      replyToMessageId: turn?.cardMessageId || target.threadId || undefined,
      filePath: opts.filePath,
      fileName: opts.fileName,
    });
    return { sentTo: 1, kind: res.kind };
  }
}

export function parseFeishuMessageContent(
  messageType: string,
  rawContent: string,
  mentions: Array<{ key: string; openId: string; name: string }>,
  botOpenId: string | null,
): {
  text: string;
  attachmentsMeta: Array<{ type: 'image' | 'file'; fileKey: string; fileName?: string }>;
} {
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(rawContent) as Record<string, unknown>;
  } catch {
    return { text: rawContent.trim(), attachmentsMeta: [] };
  }

  const attachmentsMeta: Array<{ type: 'image' | 'file'; fileKey: string; fileName?: string }> = [];
  let text = '';

  if (messageType === 'text') {
    text = String(parsed.text || '');
  } else if (messageType === 'post') {
    const blocks = Array.isArray(parsed.content) ? parsed.content : [];
    const lines: string[] = [];
    if (typeof parsed.title === 'string' && parsed.title) lines.push(parsed.title);
    for (const row of blocks) {
      if (!Array.isArray(row)) continue;
      const parts: string[] = [];
      for (const el of row as Array<Record<string, unknown>>) {
        if (el.tag === 'text' && typeof el.text === 'string') parts.push(el.text);
        else if (el.tag === 'at' && typeof el.user_name === 'string') parts.push(`@${el.user_name}`);
        else if (el.tag === 'a' && typeof el.href === 'string') {
          parts.push(`[${String(el.text || el.href)}](${el.href})`);
        } else if (el.tag === 'img' && typeof el.image_key === 'string') {
          attachmentsMeta.push({ type: 'image', fileKey: el.image_key });
        }
      }
      if (parts.length > 0) lines.push(parts.join(''));
    }
    text = lines.join('\n');
  } else if (messageType === 'image' && typeof parsed.image_key === 'string') {
    attachmentsMeta.push({ type: 'image', fileKey: parsed.image_key });
  } else if (messageType === 'file' && typeof parsed.file_key === 'string') {
    attachmentsMeta.push({
      type: 'file',
      fileKey: parsed.file_key,
      fileName: typeof parsed.file_name === 'string' ? parsed.file_name : undefined,
    });
  }

  // Strip the bot's own @_user_N placeholder and replace other mentions with readable @name
  for (const m of mentions) {
    if (!m.key) continue;
    if (botOpenId && m.openId === botOpenId) {
      text = text.replaceAll(m.key, '');
    } else if (m.name) {
      text = text.replaceAll(m.key, `@${m.name}`);
    }
  }

  return { text: text.trim(), attachmentsMeta };
}
