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
  buildQuickMenuCard,
  buildRoutePickerCard,
  buildSessionListCard,
  buildStreamingCard,
} from './cards.js';
import { IntentClassifier, parseNewSessionIntent } from './intent-classifier.js';
import { downloadMessageResource, uploadAndSendLocalFile } from './media.js';
import {
  canCreateBranch,
  canInterrupt,
  canManageSession,
  checkQuestionAnswerPermission,
  resolveEffectiveRole,
} from './rbac.js';
import { GroupSessionRouter } from './session-router.js';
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
  readonly sessionRouter: GroupSessionRouter;

  private streamers = new Map<string, TurnStreamer>();
  private questionWaiters = new Map<string, QuestionWaiter>();
  private recentUsers = new Map<string, RecentUserEntry>();
  private chatTypes = new Map<string, string>();
  private dispatching = new Set<string>();

  constructor(
    readonly db: AgyFeishuDB,
    agy?: AntigravityClient,
  ) {
    this.agy = agy || new AntigravityClient();
    this.classifier = new IntentClassifier(db, this.agy);
    this.sessionRouter = new GroupSessionRouter(db, this.agy);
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

  private shouldReplyInThread(chatId: string, threadId?: string | null, chatType?: string): boolean {
    if (threadId) return true;
    const resolvedType = chatType || this.chatTypes.get(chatId);
    return resolvedType !== 'p2p';
  }

  private trackRecentUser(evt: FeishuInboundMessageEvent): void {
    this.chatTypes.set(evt.chatId, evt.chatType);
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
        replyInThread: this.shouldReplyInThread(evt.chatId, evt.threadId, evt.chatType),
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

    // Handle natural-language new-session request (e.g. "开个新会话", "新建会话：实验复盘")
    const newSessionIntent = parseNewSessionIntent(cleanText);
    if (newSessionIntent) {
      await this.handleCreateAndBindNewSession({
        evt,
        botId: evt.botId,
        role,
        title: newSessionIntent.title,
      });
      return;
    }

    // ---- Multi-Session Group Router (when message is in top-level group chat, not inside a thread) ----
    let activeBinding = binding;
    const routingMode = this.db.getChatRoutingMode(evt.botId, evt.chatId);
    const isTopLevelGroup = evt.chatType === 'group' && !evt.threadId;

    if (isTopLevelGroup && routingMode === 'router') {
      const chatBindings = this.db.listBindingsByChat(evt.botId, evt.chatId);
      const uniqueBindings: BindingRecord[] = [];
      const seenConv = new Set<string>();
      for (const b of chatBindings) {
        if (!seenConv.has(b.conversationId)) {
          seenConv.add(b.conversationId);
          uniqueBindings.push(b);
        }
      }

      const candidates = await Promise.all(
        uniqueBindings.map(async (b) => ({
          binding: b,
          title: await this.agy.getConversationTitle(b.conversationId).catch(() => b.title || '活跃会话'),
        })),
      );

      const decision = await this.sessionRouter.decide(cleanText, candidates);

      if (decision.action === 'NEW_BRANCH') {
        await this.launchBranchConversation({
          botId: evt.botId,
          chatId: evt.chatId,
          chatType: evt.chatType,
          messageId: evt.messageId,
          senderOpenId: evt.senderOpenId,
          senderName: evt.senderName,
          role,
          title: decision.branchTitle,
          content: cleanText,
          mentions: otherMentions,
          attachments: [],
        });
        return;
      }

      if (decision.action === 'ASK_USER') {
        const pendingRoute = this.db.createPendingRoute({
          botId: evt.botId,
          chatId: evt.chatId,
          messageId: evt.messageId,
          senderOpenId: evt.senderOpenId,
          senderName: evt.senderName,
          content: cleanText,
          mentions: otherMentions,
          attachments: [],
        });
        const cardId = await this.pool.sendCard({
          botId: evt.botId,
          chatId: evt.chatId,
          replyToMessageId: evt.messageId,
          replyInThread: false,
          card: buildRoutePickerCard({
            routeId: pendingRoute.id,
            botId: evt.botId,
            chatId: evt.chatId,
            preview: cleanText || '(附件)',
            candidates: candidates.map((c) => ({
              bindingId: c.binding.id,
              title: c.title,
              isThread: Boolean(c.binding.threadId),
            })),
          }),
        });
        if (cardId) {
          this.db.updatePendingRouteStatus(pendingRoute.id, 'pending', cardId);
        }
        return;
      }

      // ROUTE with high confidence
      const matched = candidates.find((c) => c.binding.id === decision.targetBindingId);
      if (matched) {
        activeBinding = matched.binding;
      }
    }

    // If still no binding exists for this chat/thread
    if (!activeBinding) {
      if (!canCreateBranch(role)) {
        await this.pool.sendCard({
          botId: evt.botId,
          chatId: evt.chatId,
          replyToMessageId: evt.messageId,
          replyInThread: this.shouldReplyInThread(evt.chatId, evt.threadId, evt.chatType),
          card: buildNoticeCard({
            title: '当前群/话题尚未绑定 Antigravity 会话',
            markdown: '请发送 `/new`（或说「开个新会话」）创建新会话，或在 Antigravity App 管理面板中绑定已有会话。',
          }),
        });
        return;
      }

      await this.launchBranchConversation({
        botId: evt.botId,
        chatId: evt.chatId,
        chatType: evt.chatType,
        existingThreadId: evt.threadId,
        messageId: evt.messageId,
        senderOpenId: evt.senderOpenId,
        senderName: evt.senderName,
        role,
        content: cleanText,
        mentions: otherMentions,
        attachments: [],
      });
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
            replyInThread: this.shouldReplyInThread(evt.chatId, evt.threadId, evt.chatType),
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
        replyInThread: this.shouldReplyInThread(evt.chatId, evt.threadId, evt.chatType),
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

    if (cmd === '/help' || cmd === '/menu') {
      const routingMode = this.db.getChatRoutingMode(opts.botId, opts.evt.chatId);
      await this.pool.sendCard({
        botId: opts.botId,
        chatId: opts.evt.chatId,
        replyToMessageId: opts.evt.messageId,
        replyInThread: this.shouldReplyInThread(opts.evt.chatId, opts.evt.threadId, opts.evt.chatType),
        card: buildQuickMenuCard({
          botId: opts.botId,
          chatId: opts.evt.chatId,
          threadId: opts.evt.threadId,
          routingMode,
          canManage: canManageSession(opts.role),
        }),
      });
      return true;
    }

    if (cmd === '/list') {
      const card = await this.buildSessionListCardForChat({
        botId: opts.botId,
        chatId: opts.evt.chatId,
        threadId: opts.evt.threadId,
        canManage: canManageSession(opts.role),
      });
      await this.pool.sendCard({
        botId: opts.botId,
        chatId: opts.evt.chatId,
        replyToMessageId: opts.evt.messageId,
        replyInThread: this.shouldReplyInThread(opts.evt.chatId, opts.evt.threadId, opts.evt.chatType),
        card,
      });
      return true;
    }

    if (cmd === '/archive') {
      if (!canManageSession(opts.role)) {
        await this.pool.sendCard({
          botId: opts.botId,
          chatId: opts.evt.chatId,
          replyToMessageId: opts.evt.messageId,
          replyInThread: this.shouldReplyInThread(opts.evt.chatId, opts.evt.threadId, opts.evt.chatType),
          card: buildNoticeCard({
            title: '权限不足',
            markdown: '仅 Owner 或 Admin 可归档会话。',
          }),
        });
        return true;
      }
      const targetConvId = arg || opts.binding?.conversationId;
      if (!targetConvId) {
        await this.pool.sendCard({
          botId: opts.botId,
          chatId: opts.evt.chatId,
          replyToMessageId: opts.evt.messageId,
          replyInThread: this.shouldReplyInThread(opts.evt.chatId, opts.evt.threadId, opts.evt.chatType),
          card: buildNoticeCard({
            title: '未找到可归档的会话',
            markdown: '当前群/话题未绑定会话，可先发送 `/list` 在列表中点击归档。',
          }),
        });
        return true;
      }
      const title = await this.agy.getConversationTitle(targetConvId).catch(() => targetConvId.slice(0, 8));
      const archivedOk = await this.agy.updateConversation(targetConvId, { archived: true });
      const removed = this.db.deleteBindingsByConversation(targetConvId);
      await this.pool.sendCard({
        botId: opts.botId,
        chatId: opts.evt.chatId,
        replyToMessageId: opts.evt.messageId,
        replyInThread: this.shouldReplyInThread(opts.evt.chatId, opts.evt.threadId, opts.evt.chatType),
        card: buildNoticeCard({
          title: archivedOk ? '已归档会话' : '已解除绑定',
          markdown: archivedOk
            ? `会话「**${title}**」已归档，并自动解除了 ${removed} 条群/话题绑定。`
            : `已解除会话「**${title}**」的 ${removed} 条本地绑定（Antigravity 本地归档接口暂不可达，可在 App 侧栏手动归档）。`,
        }),
      });
      return true;
    }

    if (cmd === '/status') {
      const b = opts.binding;
      const routingMode = this.db.getChatRoutingMode(opts.botId, opts.evt.chatId);
      const chatBindings = this.db.listBindingsByChat(opts.botId, opts.evt.chatId);
      if (!b && chatBindings.length === 0) {
        await this.pool.sendCard({
          botId: opts.botId,
          chatId: opts.evt.chatId,
          replyToMessageId: opts.evt.messageId,
          replyInThread: this.shouldReplyInThread(opts.evt.chatId, opts.evt.threadId, opts.evt.chatType),
          card: buildNoticeCard({
            title: '会话状态',
            markdown: `当前群路由模式：**${routingMode === 'router' ? '智能多会话路由' : '固定主会话'}**\n尚未绑定会话，直接 @机器人 提问或发送 \`/new\` 即可开始。`,
          }),
        });
        return true;
      }
      const focusBinding = b || chatBindings[0];
      const turn = this.db.getActiveTurn(focusBinding.conversationId);
      const pending = this.db.listPendingQueue(focusBinding.conversationId);
      const title = await this.agy
        .getConversationTitle(focusBinding.conversationId)
        .catch(() => focusBinding.title || focusBinding.conversationId.slice(0, 8));
      const md = [
        `- **当前会话**：${title}`,
        `- **群内活跃绑定**：${chatBindings.length} 个（路由模式：${routingMode === 'router' ? '智能多会话路由' : '固定主会话'}）`,
        `- **运行状态**：${turn ? `运行中（发起人：${turn.initiatorName || '桌面端'}）` : '空闲'}`,
        `- **排队数量**：${pending.length} 条`,
        `- **桌面端双向同步**：${focusBinding.bidirectionalSync ? '已开启' : '已关闭'}`,
        `- **你的权限**：\`${opts.role}\``,
      ].join('\n');
      await this.pool.sendCard({
        botId: opts.botId,
        chatId: opts.evt.chatId,
        replyToMessageId: opts.evt.messageId,
        replyInThread: this.shouldReplyInThread(opts.evt.chatId, opts.evt.threadId, opts.evt.chatType),
        card: buildNoticeCard({ title: '会话状态', markdown: md }),
      });
      return true;
    }

    if (cmd === '/stop' || cmd === '/clear') {
      if (!canInterrupt(opts.role)) {
        await this.pool.sendCard({
          botId: opts.botId,
          chatId: opts.evt.chatId,
          replyToMessageId: opts.evt.messageId,
          replyInThread: this.shouldReplyInThread(opts.evt.chatId, opts.evt.threadId, opts.evt.chatType),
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
          replyInThread: this.shouldReplyInThread(opts.evt.chatId, opts.evt.threadId, opts.evt.chatType),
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

    if (cmd === '/new') {
      await this.handleCreateAndBindNewSession({
        evt: opts.evt,
        botId: opts.botId,
        role: opts.role,
        title: arg || undefined,
      });
      return true;
    }

    if (cmd === '/bind' || cmd === '/unbind' || cmd === '/sync') {
      if (!canManageSession(opts.role)) {
        await this.pool.sendCard({
          botId: opts.botId,
          chatId: opts.evt.chatId,
          replyToMessageId: opts.evt.messageId,
          replyInThread: this.shouldReplyInThread(opts.evt.chatId, opts.evt.threadId, opts.evt.chatType),
          card: buildNoticeCard({
            title: '权限不足',
            markdown: '仅 Owner 或 Admin 可管理会话绑定。',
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
            replyInThread: this.shouldReplyInThread(opts.evt.chatId, opts.evt.threadId, opts.evt.chatType),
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
          replyInThread: this.shouldReplyInThread(opts.evt.chatId, opts.evt.threadId, opts.evt.chatType),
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
          replyInThread: this.shouldReplyInThread(opts.evt.chatId, opts.evt.threadId, opts.evt.chatType),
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
          replyInThread: this.shouldReplyInThread(opts.evt.chatId, opts.evt.threadId, opts.evt.chatType),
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

  private async handleCreateAndBindNewSession(opts: {
    evt: FeishuInboundMessageEvent;
    botId: string;
    role: Role;
    title?: string;
  }): Promise<void> {
    if (!canCreateBranch(opts.role)) {
      await this.pool.sendCard({
        botId: opts.botId,
        chatId: opts.evt.chatId,
        replyToMessageId: opts.evt.messageId,
        replyInThread: this.shouldReplyInThread(opts.evt.chatId, opts.evt.threadId, opts.evt.chatType),
        card: buildNoticeCard({
          title: '权限不足',
          markdown: '暂无权限创建新分支会话。',
        }),
      });
      return;
    }

    const bot = this.pool.getManagedBot(opts.botId);
    const title = opts.title?.trim() || undefined;
    // In group chats, open a dedicated Feishu thread for the new branch so multiple branches stay isolated!
    const openBranchThread = opts.evt.chatType === 'group';
    const convId = await this.agy.newConversation({
      model: bot?.defaultModel || undefined,
      title: title || `分支会话 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`,
      prompt: title
        ? `你现在已作为分支会话「${title}」绑定到飞书群协作话题。请简短确认已就绪，等待成员继续讨论。`
        : `你现在已作为新分支会话绑定到飞书群协作话题。请简短问好，等待团队成员 @ 你下达任务。`,
    });

    const sent = await this.pool.sendCardWithMeta({
      botId: opts.botId,
      chatId: opts.evt.chatId,
      replyToMessageId: opts.evt.messageId,
      replyInThread: openBranchThread,
      card: buildNoticeCard({
        title: title ? `已开启分支话题：${title}` : '已开启新的分支话题',
        markdown: '后续直接在本话题内 `@机器人` 回复，即可在独立上下文中协作，不会影响群里其他会话。',
      }),
    });

    const boundThreadId = sent.threadId || opts.evt.threadId || null;
    this.db.upsertBinding({
      botId: opts.botId,
      chatId: opts.evt.chatId,
      threadId: boundThreadId,
      conversationId: convId,
      title: title || null,
      bidirectionalSync: true,
      createdBy: opts.evt.senderOpenId,
    });
  }

  private async launchBranchConversation(opts: {
    botId: string;
    chatId: string;
    chatType: string;
    existingThreadId?: string | null;
    messageId: string;
    senderOpenId: string;
    senderName: string;
    role: Role;
    title?: string;
    content: string;
    mentions: MentionInfo[];
    attachments: AttachmentInfo[];
  }): Promise<void> {
    const bot = this.pool.getManagedBot(opts.botId);
    if (!bot) return;
    const branchTitle =
      opts.title?.trim() ||
      (opts.content ? opts.content.slice(0, 28) : `分支会话 ${opts.chatId.slice(-4)}`);
    const openBranchThread = opts.chatType === 'group';

    const convId = await this.agy.newConversation({
      model: bot.defaultModel || undefined,
      title: branchTitle,
      prompt: this.formatPromptForAgent({
        botName: bot.name,
        chatId: opts.chatId,
        threadId: opts.existingThreadId || null,
        senderName: opts.senderName,
        senderOpenId: opts.senderOpenId,
        role: opts.role,
        mentions: opts.mentions,
        content: opts.content,
        attachments: opts.attachments,
      }),
    });

    // Send streaming card first with reply_in_thread: true so Feishu creates & returns the new thread_id!
    const tempBinding = this.db.upsertBinding({
      botId: opts.botId,
      chatId: opts.chatId,
      threadId: opts.existingThreadId || null,
      conversationId: convId,
      title: branchTitle,
      bidirectionalSync: true,
      triggerMode: 'mention',
      createdBy: opts.senderOpenId,
    });

    const sent = await this.pool.sendCardWithMeta({
      botId: opts.botId,
      chatId: opts.chatId,
      replyToMessageId: opts.messageId,
      replyInThread: openBranchThread,
      card: buildStreamingCard({
        status: 'running',
        botId: opts.botId,
        bindingId: tempBinding.id,
        conversationId: convId,
        conversationTitle: branchTitle,
        senderName: opts.senderName,
        senderOpenId: opts.senderOpenId,
        bodyMarkdown: '_已为你开启独立分支话题，正在思考中…_',
        queueCount: 0,
      }),
    });

    let finalBinding = tempBinding;
    const boundThreadId = sent.threadId || opts.existingThreadId || null;
    if (boundThreadId && boundThreadId !== tempBinding.threadId) {
      // Re-bind specifically to the newly created Feishu thread so main chat stays clean
      if (!opts.existingThreadId) {
        this.db.deleteBinding(tempBinding.id);
      }
      finalBinding = this.db.upsertBinding({
        botId: opts.botId,
        chatId: opts.chatId,
        threadId: boundThreadId,
        conversationId: convId,
        title: branchTitle,
        bidirectionalSync: true,
        triggerMode: 'mention',
        createdBy: opts.senderOpenId,
      });
    }

    this.db.setActiveTurn({
      conversationId: convId,
      source: 'feishu',
      botId: opts.botId,
      bindingId: finalBinding.id,
      queueItemId: null,
      initiatorOpenId: opts.senderOpenId,
      initiatorName: opts.senderName,
      initiatorRole: opts.role,
      mentions: opts.mentions,
      cardMessageId: sent.messageId,
      interruptMode: 'none',
      interruptBy: null,
    });

    if (sent.messageId) {
      this.startStreamer({
        conversationId: convId,
        conversationTitle: branchTitle,
        botId: opts.botId,
        bindingId: finalBinding.id,
        chatId: opts.chatId,
        threadId: boundThreadId,
        cardMessageId: sent.messageId,
        senderName: opts.senderName,
        senderOpenId: opts.senderOpenId,
        baselineStepIndex: -1,
      });
    }
  }

  private async buildSessionListCardForChat(opts: {
    botId: string;
    chatId: string;
    threadId: string | null;
    canManage: boolean;
  }): Promise<Record<string, unknown>> {
    const conversations = await this.agy.listLocalConversations(15);
    const chatBindings = this.db.listBindingsByChat(opts.botId, opts.chatId);
    const routingMode = this.db.getChatRoutingMode(opts.botId, opts.chatId);

    const sessions = conversations.map((c) => {
      const bound = chatBindings.find((b) => b.conversationId === c.id);
      const boundLabel = bound
        ? bound.threadId
          ? bound.threadId === opts.threadId
            ? '当前话题'
            : '本群话题'
          : '本群主会话'
        : undefined;
      return {
        id: c.id,
        title: c.title,
        runState: c.runState,
        boundLabel,
      };
    });

    return buildSessionListCard({
      botId: opts.botId,
      chatId: opts.chatId,
      threadId: opts.threadId,
      canManage: opts.canManage,
      routingMode,
      sessions,
    });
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
          replyInThread: this.shouldReplyInThread(item.chatId, item.threadId),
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
      replyInThread: this.shouldReplyInThread(opts.chatId, opts.threadId),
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
        replyInThread: this.shouldReplyInThread(opts.chatId, opts.threadId),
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

    if (action === 'session_list_refresh') {
      const targetChatId = String(evt.actionValue.chatId || evt.chatId || '');
      const targetThreadId = String(evt.actionValue.threadId || '') || null;
      const card = await this.buildSessionListCardForChat({
        botId: evt.botId,
        chatId: targetChatId,
        threadId: targetThreadId,
        canManage: canManageSession(role),
      });
      return {
        toast: { type: 'info', content: '会话列表已刷新' },
        card: { type: 'raw', data: card },
      };
    }

    if (action === 'toggle_routing_mode') {
      if (!canManageSession(role)) {
        return { toast: { type: 'warning', content: '仅 Owner 或 Admin 可切换群路由模式' } };
      }
      const targetChatId = String(evt.actionValue.chatId || evt.chatId || '');
      const targetThreadId = String(evt.actionValue.threadId || '') || null;
      const current = this.db.getChatRoutingMode(evt.botId, targetChatId);
      const next = current === 'router' ? 'pinned' : 'router';
      this.db.setChatRoutingMode(evt.botId, targetChatId, next);
      const card = await this.buildSessionListCardForChat({
        botId: evt.botId,
        chatId: targetChatId,
        threadId: targetThreadId,
        canManage: true,
      });
      return {
        toast: {
          type: 'success',
          content: next === 'router' ? '已切换为「智能多会话路由」' : '已切换为「固定主会话」',
        },
        card: { type: 'raw', data: card },
      };
    }

    if (action === 'session_switch') {
      if (!canManageSession(role)) {
        return { toast: { type: 'warning', content: '仅 Owner 或 Admin 可切换会话绑定' } };
      }
      const targetChatId = String(evt.actionValue.chatId || evt.chatId || '');
      const targetThreadId = String(evt.actionValue.threadId || '') || null;
      const targetConvId = String(evt.actionValue.conversationId || '');
      const targetTitle = String(evt.actionValue.title || '') || null;
      if (!targetChatId || !targetConvId) {
        return { toast: { type: 'error', content: '缺少目标会话信息' } };
      }
      this.db.upsertBinding({
        botId: evt.botId,
        chatId: targetChatId,
        threadId: targetThreadId,
        conversationId: targetConvId,
        title: targetTitle,
        bidirectionalSync: true,
        createdBy: evt.operatorOpenId,
      });
      const card = await this.buildSessionListCardForChat({
        botId: evt.botId,
        chatId: targetChatId,
        threadId: targetThreadId,
        canManage: true,
      });
      return {
        toast: { type: 'success', content: `已切换至「${targetTitle || targetConvId.slice(0, 8)}」` },
        card: { type: 'raw', data: card },
      };
    }

    if (action === 'session_archive') {
      if (!canManageSession(role)) {
        return { toast: { type: 'warning', content: '仅 Owner 或 Admin 可归档会话' } };
      }
      const targetChatId = String(evt.actionValue.chatId || evt.chatId || '');
      const targetThreadId = String(evt.actionValue.threadId || '') || null;
      const targetConvId = String(evt.actionValue.conversationId || '');
      const targetTitle = String(evt.actionValue.title || targetConvId.slice(0, 8));
      if (!targetConvId) {
        return { toast: { type: 'error', content: '缺少目标会话 ID' } };
      }
      await this.agy.updateConversation(targetConvId, { archived: true });
      this.db.deleteBindingsByConversation(targetConvId);
      const card = await this.buildSessionListCardForChat({
        botId: evt.botId,
        chatId: targetChatId,
        threadId: targetThreadId,
        canManage: true,
      });
      return {
        toast: { type: 'success', content: `已归档「${targetTitle}」并自动解绑` },
        card: { type: 'raw', data: card },
      };
    }

    if (action === 'pick_route_binding' || action === 'pick_route_new_branch') {
      const routeId = String(evt.actionValue.routeId || '');
      const pr = this.db.getPendingRoute(routeId);
      if (!pr || pr.status !== 'pending') {
        return { toast: { type: 'info', content: '该消息已经完成路由' } };
      }
      const isAllowed = canManageSession(role) || pr.senderOpenId === evt.operatorOpenId;
      if (!isAllowed) {
        return { toast: { type: 'warning', content: '仅消息发起人或管理员可选择路由目标' } };
      }

      this.db.updatePendingRouteStatus(pr.id, 'routed');

      if (action === 'pick_route_new_branch') {
        void this.launchBranchConversation({
          botId: pr.botId,
          chatId: pr.chatId,
          chatType: 'group',
          messageId: pr.messageId,
          senderOpenId: pr.senderOpenId,
          senderName: pr.senderName,
          role: role || 'collaborator',
          content: pr.content,
          mentions: pr.mentions,
          attachments: pr.attachments,
        }).catch((err) => console.error('[agy-feishu] pick_route_new_branch error:', err));

        return {
          toast: { type: 'success', content: '正在新分支话题中为你执行…' },
          card: {
            type: 'raw',
            data: buildRoutePickerCard({
              routeId: pr.id,
              botId: pr.botId,
              chatId: pr.chatId,
              preview: pr.content,
              candidates: [],
              resolvedLabel: '新开独立分支话题',
            }),
          },
        };
      }

      const targetBindId = String(evt.actionValue.bindingId || '');
      const targetBinding = this.db.getBinding(targetBindId);
      if (!targetBinding) {
        return { toast: { type: 'error', content: '目标绑定已不存在' } };
      }

      const item = this.db.enqueueItem({
        conversationId: targetBinding.conversationId,
        bindingId: targetBinding.id,
        botId: pr.botId,
        chatId: pr.chatId,
        threadId: targetBinding.threadId,
        messageId: pr.messageId,
        senderOpenId: pr.senderOpenId,
        senderName: pr.senderName,
        content: pr.content,
        mentions: pr.mentions,
        attachments: pr.attachments,
        priority: 0,
      });

      const activeTurn = this.db.getActiveTurn(targetBinding.conversationId);
      if (!activeTurn) {
        void this.dispatchNext(targetBinding.conversationId, item.id).catch((err) =>
          console.error('[agy-feishu] pick_route_binding dispatch error:', err),
        );
      }

      const convTitle = await this.agy
        .getConversationTitle(targetBinding.conversationId)
        .catch(() => targetBinding.title || '目标会话');

      return {
        toast: { type: 'success', content: `已路由至「${convTitle}」` },
        card: {
          type: 'raw',
          data: buildRoutePickerCard({
            routeId: pr.id,
            botId: pr.botId,
            chatId: pr.chatId,
            preview: pr.content,
            candidates: [],
            resolvedLabel: convTitle,
          }),
        },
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
      replyInThread: this.shouldReplyInThread(binding.chatId, binding.threadId),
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
      replyInThread: this.shouldReplyInThread(target.chatId, target.threadId),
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
