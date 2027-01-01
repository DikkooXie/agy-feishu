import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ensureDataDirs, getPaths } from './paths.js';
import type {
  ActiveTurnRecord,
  AttachmentInfo,
  BindingRecord,
  BotRecord,
  BotStatus,
  ChatRoutingMode,
  InterruptMode,
  MentionInfo,
  PendingQuestionRecord,
  PendingRouteRecord,
  PermissionRecord,
  QuestionAnswer,
  QuestionSpec,
  QuestionStatus,
  QueueItemRecord,
  QueueItemStatus,
  Role,
  ScopeType,
  TurnSource,
} from './types.js';

function nowIso(): string {
  return new Date().toISOString();
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class AgyFeishuDB {
  private db: DatabaseSync;

  constructor(dbPath?: string) {
    const paths = ensureDataDirs();
    const resolvedPath = dbPath || paths.dbPath;
    this.db = new DatabaseSync(resolvedPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
    try {
      if (resolvedPath !== ':memory:' && fs.existsSync(resolvedPath)) {
        fs.chmodSync(resolvedPath, 0o600);
      }
    } catch {
      // ignore
    }
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        app_id TEXT NOT NULL UNIQUE,
        secret_key TEXT NOT NULL,
        domain TEXT NOT NULL DEFAULT 'feishu',
        bot_open_id TEXT,
        bot_name TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        default_model TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'disconnected',
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bindings (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        thread_id TEXT,
        conversation_id TEXT NOT NULL,
        title TEXT,
        bidirectional_sync INTEGER NOT NULL DEFAULT 1,
        trigger_mode TEXT NOT NULL DEFAULT 'mention',
        created_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE CASCADE
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_bindings_route
        ON bindings(bot_id, chat_id, COALESCE(thread_id, ''));

      CREATE INDEX IF NOT EXISTS idx_bindings_conversation
        ON bindings(conversation_id);

      CREATE TABLE IF NOT EXISTS permissions (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        scope_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        open_id TEXT NOT NULL,
        display_name TEXT,
        role TEXT NOT NULL,
        granted_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE CASCADE
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_permissions_unique
        ON permissions(bot_id, scope_type, scope_id, open_id);

      CREATE TABLE IF NOT EXISTS queue_items (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        binding_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        thread_id TEXT,
        message_id TEXT NOT NULL,
        sender_open_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        content TEXT NOT NULL,
        mentions_json TEXT NOT NULL DEFAULT '[]',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending',
        priority INTEGER NOT NULL DEFAULT 0,
        card_message_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_queue_conv_status
        ON queue_items(conversation_id, status, priority DESC, created_at ASC);

      CREATE TABLE IF NOT EXISTS active_turns (
        conversation_id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        bot_id TEXT,
        binding_id TEXT,
        queue_item_id TEXT,
        initiator_open_id TEXT,
        initiator_name TEXT,
        initiator_role TEXT,
        mentions_json TEXT NOT NULL DEFAULT '[]',
        card_message_id TEXT,
        interrupt_mode TEXT NOT NULL DEFAULT 'none',
        interrupt_by TEXT,
        started_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_questions (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        thread_id TEXT,
        card_message_id TEXT,
        initiator_open_id TEXT,
        initiator_name TEXT,
        questions_json TEXT NOT NULL,
        answers_json TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        answered_by_open_id TEXT,
        answered_by_name TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS processed_events (
        event_id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_settings (
        bot_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        routing_mode TEXT NOT NULL DEFAULT 'router',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (bot_id, chat_id)
      );

      CREATE TABLE IF NOT EXISTS pending_routes (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        sender_open_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        content TEXT NOT NULL,
        mentions_json TEXT NOT NULL DEFAULT '[]',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        card_message_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL
      );
    `);
  }

  // ---- Meta KV ----
  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM kv_meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO kv_meta (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, nowIso());
  }

  // ---- Event Deduplication ----
  markEventProcessed(eventId: string): boolean {
    try {
      this.db
        .prepare('INSERT INTO processed_events (event_id, created_at) VALUES (?, ?)')
        .run(eventId, nowIso());
      // Prune old records occasionally
      if (Math.random() < 0.05) {
        const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        this.db.prepare('DELETE FROM processed_events WHERE created_at < ?').run(cutoff);
      }
      return true;
    } catch {
      return false;
    }
  }

  // ---- Bots ----
  private mapBot(row: Record<string, unknown>): BotRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      appId: String(row.app_id),
      secretKey: String(row.secret_key),
      domain: (row.domain === 'lark' ? 'lark' : 'feishu') as 'feishu' | 'lark',
      botOpenId: row.bot_open_id ? String(row.bot_open_id) : null,
      botName: row.bot_name ? String(row.bot_name) : null,
      enabled: Boolean(row.enabled),
      defaultModel: String(row.default_model || ''),
      status: (row.status as BotStatus) || 'disconnected',
      lastError: row.last_error ? String(row.last_error) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listBots(): BotRecord[] {
    const rows = this.db.prepare('SELECT * FROM bots ORDER BY created_at ASC').all() as Record<
      string,
      unknown
    >[];
    return rows.map((r) => this.mapBot(r));
  }

  getBot(id: string): BotRecord | null {
    const row = this.db.prepare('SELECT * FROM bots WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapBot(row) : null;
  }

  getBotByAppId(appId: string): BotRecord | null {
    const row = this.db.prepare('SELECT * FROM bots WHERE app_id = ?').get(appId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapBot(row) : null;
  }

  createBot(input: {
    id?: string;
    name: string;
    appId: string;
    domain?: 'feishu' | 'lark';
    enabled?: boolean;
    defaultModel?: string;
  }): BotRecord {
    const id = input.id || `bot_${crypto.randomBytes(6).toString('hex')}`;
    const secretKey = `bot_secret_${id}`;
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO bots (id, name, app_id, secret_key, domain, enabled, default_model, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'disconnected', ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.appId,
        secretKey,
        input.domain || 'feishu',
        input.enabled === false ? 0 : 1,
        input.defaultModel ?? '',
        ts,
        ts,
      );
    return this.getBot(id)!;
  }

  updateBot(
    id: string,
    patch: Partial<{
      name: string;
      appId: string;
      domain: 'feishu' | 'lark';
      botOpenId: string | null;
      botName: string | null;
      enabled: boolean;
      defaultModel: string;
      status: BotStatus;
      lastError: string | null;
    }>,
  ): BotRecord | null {
    const existing = this.getBot(id);
    if (!existing) return null;
    const updated = {
      name: patch.name ?? existing.name,
      appId: patch.appId ?? existing.appId,
      domain: patch.domain ?? existing.domain,
      botOpenId: patch.botOpenId !== undefined ? patch.botOpenId : existing.botOpenId,
      botName: patch.botName !== undefined ? patch.botName : existing.botName,
      enabled: patch.enabled !== undefined ? patch.enabled : existing.enabled,
      defaultModel: patch.defaultModel ?? existing.defaultModel,
      status: patch.status ?? existing.status,
      lastError: patch.lastError !== undefined ? patch.lastError : existing.lastError,
      updatedAt: nowIso(),
    };
    this.db
      .prepare(
        `UPDATE bots SET name = ?, app_id = ?, domain = ?, bot_open_id = ?, bot_name = ?,
         enabled = ?, default_model = ?, status = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        updated.name,
        updated.appId,
        updated.domain,
        updated.botOpenId,
        updated.botName,
        updated.enabled ? 1 : 0,
        updated.defaultModel,
        updated.status,
        updated.lastError,
        updated.updatedAt,
        id,
      );
    return this.getBot(id);
  }

  deleteBot(id: string): boolean {
    const res = this.db.prepare('DELETE FROM bots WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // ---- Bindings ----
  private mapBinding(row: Record<string, unknown>): BindingRecord {
    return {
      id: String(row.id),
      botId: String(row.bot_id),
      chatId: String(row.chat_id),
      threadId: row.thread_id ? String(row.thread_id) : null,
      conversationId: String(row.conversation_id),
      title: row.title ? String(row.title) : null,
      bidirectionalSync: Boolean(row.bidirectional_sync),
      triggerMode: row.trigger_mode === 'all' ? 'all' : 'mention',
      createdBy: row.created_by ? String(row.created_by) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listBindings(botId?: string): BindingRecord[] {
    const rows = (
      botId
        ? this.db
            .prepare('SELECT * FROM bindings WHERE bot_id = ? ORDER BY updated_at DESC')
            .all(botId)
        : this.db.prepare('SELECT * FROM bindings ORDER BY updated_at DESC').all()
    ) as Record<string, unknown>[];
    return rows.map((r) => this.mapBinding(r));
  }

  getBinding(id: string): BindingRecord | null {
    const row = this.db.prepare('SELECT * FROM bindings WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapBinding(row) : null;
  }

  /**
   * Hybrid lookup: checks thread-level binding first, then falls back to chat-level binding.
   */
  resolveBinding(botId: string, chatId: string, threadId?: string | null): BindingRecord | null {
    if (threadId) {
      const threadRow = this.db
        .prepare('SELECT * FROM bindings WHERE bot_id = ? AND chat_id = ? AND thread_id = ?')
        .get(botId, chatId, threadId) as Record<string, unknown> | undefined;
      if (threadRow) return this.mapBinding(threadRow);
    }
    const chatRow = this.db
      .prepare('SELECT * FROM bindings WHERE bot_id = ? AND chat_id = ? AND thread_id IS NULL')
      .get(botId, chatId) as Record<string, unknown> | undefined;
    return chatRow ? this.mapBinding(chatRow) : null;
  }

  findBindingsByConversation(conversationId: string): BindingRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM bindings WHERE conversation_id = ? ORDER BY updated_at DESC')
      .all(conversationId) as Record<string, unknown>[];
    return rows.map((r) => this.mapBinding(r));
  }

  listBindingsByChat(botId: string, chatId: string): BindingRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM bindings WHERE bot_id = ? AND chat_id = ? ORDER BY updated_at DESC')
      .all(botId, chatId) as Record<string, unknown>[];
    return rows.map((r) => this.mapBinding(r));
  }

  deleteBindingsByConversation(conversationId: string): number {
    const res = this.db.prepare('DELETE FROM bindings WHERE conversation_id = ?').run(conversationId);
    return Number(res.changes);
  }

  // ---- Chat Routing Mode ----
  getChatRoutingMode(botId: string, chatId: string): ChatRoutingMode {
    const row = this.db
      .prepare('SELECT routing_mode FROM chat_settings WHERE bot_id = ? AND chat_id = ?')
      .get(botId, chatId) as { routing_mode?: string } | undefined;
    return row?.routing_mode === 'pinned' ? 'pinned' : 'router';
  }

  setChatRoutingMode(botId: string, chatId: string, mode: ChatRoutingMode): void {
    this.db
      .prepare(
        `INSERT INTO chat_settings (bot_id, chat_id, routing_mode, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(bot_id, chat_id) DO UPDATE SET routing_mode = excluded.routing_mode, updated_at = excluded.updated_at`,
      )
      .run(botId, chatId, mode, nowIso());
  }

  // ---- Pending Routes ----
  private mapPendingRoute(row: Record<string, unknown>): PendingRouteRecord {
    return {
      id: String(row.id),
      botId: String(row.bot_id),
      chatId: String(row.chat_id),
      messageId: String(row.message_id),
      senderOpenId: String(row.sender_open_id),
      senderName: String(row.sender_name),
      content: String(row.content),
      mentions: parseJson<MentionInfo[]>(row.mentions_json, []),
      attachments: parseJson<AttachmentInfo[]>(row.attachments_json, []),
      cardMessageId: row.card_message_id ? String(row.card_message_id) : null,
      status: (row.status as PendingRouteRecord['status']) || 'pending',
      createdAt: String(row.created_at),
    };
  }

  createPendingRoute(input: {
    botId: string;
    chatId: string;
    messageId: string;
    senderOpenId: string;
    senderName: string;
    content: string;
    mentions?: MentionInfo[];
    attachments?: AttachmentInfo[];
    cardMessageId?: string | null;
  }): PendingRouteRecord {
    const id = `rt_${crypto.randomBytes(6).toString('hex')}`;
    this.db
      .prepare(
        `INSERT INTO pending_routes (id, bot_id, chat_id, message_id, sender_open_id, sender_name,
          content, mentions_json, attachments_json, card_message_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        id,
        input.botId,
        input.chatId,
        input.messageId,
        input.senderOpenId,
        input.senderName,
        input.content,
        JSON.stringify(input.mentions || []),
        JSON.stringify(input.attachments || []),
        input.cardMessageId ?? null,
        nowIso(),
      );
    return this.getPendingRoute(id)!;
  }

  getPendingRoute(id: string): PendingRouteRecord | null {
    const row = this.db.prepare('SELECT * FROM pending_routes WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapPendingRoute(row) : null;
  }

  updatePendingRouteStatus(
    id: string,
    status: PendingRouteRecord['status'],
    cardMessageId?: string | null,
  ): void {
    if (cardMessageId !== undefined) {
      this.db
        .prepare('UPDATE pending_routes SET status = ?, card_message_id = ? WHERE id = ?')
        .run(status, cardMessageId, id);
    } else {
      this.db.prepare('UPDATE pending_routes SET status = ? WHERE id = ?').run(status, id);
    }
  }

  upsertBinding(input: {
    botId: string;
    chatId: string;
    threadId?: string | null;
    conversationId: string;
    title?: string | null;
    bidirectionalSync?: boolean;
    triggerMode?: 'mention' | 'all';
    createdBy?: string | null;
  }): BindingRecord {
    const threadId = input.threadId || null;
    const existing = this.db
      .prepare(
        `SELECT * FROM bindings WHERE bot_id = ? AND chat_id = ? AND COALESCE(thread_id, '') = COALESCE(?, '')`,
      )
      .get(input.botId, input.chatId, threadId) as Record<string, unknown> | undefined;
    const ts = nowIso();
    if (existing) {
      const id = String(existing.id);
      this.db
        .prepare(
          `UPDATE bindings SET conversation_id = ?, title = COALESCE(?, title),
           bidirectional_sync = ?, trigger_mode = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          input.conversationId,
          input.title ?? null,
          input.bidirectionalSync === undefined
            ? Number(existing.bidirectional_sync)
            : input.bidirectionalSync
              ? 1
              : 0,
          input.triggerMode ?? String(existing.trigger_mode),
          ts,
          id,
        );
      return this.getBinding(id)!;
    }

    const id = `bind_${crypto.randomBytes(6).toString('hex')}`;
    this.db
      .prepare(
        `INSERT INTO bindings (id, bot_id, chat_id, thread_id, conversation_id, title, bidirectional_sync, trigger_mode, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.botId,
        input.chatId,
        threadId,
        input.conversationId,
        input.title ?? null,
        input.bidirectionalSync === false ? 0 : 1,
        input.triggerMode || 'mention',
        input.createdBy ?? null,
        ts,
        ts,
      );
    return this.getBinding(id)!;
  }

  updateBinding(
    id: string,
    patch: Partial<{
      conversationId: string;
      title: string | null;
      bidirectionalSync: boolean;
      triggerMode: 'mention' | 'all';
    }>,
  ): BindingRecord | null {
    const existing = this.getBinding(id);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE bindings SET conversation_id = ?, title = ?, bidirectional_sync = ?, trigger_mode = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.conversationId ?? existing.conversationId,
        patch.title !== undefined ? patch.title : existing.title,
        patch.bidirectionalSync !== undefined
          ? patch.bidirectionalSync
            ? 1
            : 0
          : existing.bidirectionalSync
            ? 1
            : 0,
        patch.triggerMode ?? existing.triggerMode,
        nowIso(),
        id,
      );
    return this.getBinding(id);
  }

  deleteBinding(id: string): boolean {
    const res = this.db.prepare('DELETE FROM bindings WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // ---- Permissions ----
  private mapPermission(row: Record<string, unknown>): PermissionRecord {
    return {
      id: String(row.id),
      botId: String(row.bot_id),
      scopeType: row.scope_type as ScopeType,
      scopeId: String(row.scope_id),
      openId: String(row.open_id),
      displayName: row.display_name ? String(row.display_name) : null,
      role: row.role as Role,
      grantedBy: row.granted_by ? String(row.granted_by) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listPermissions(filters?: {
    botId?: string;
    scopeType?: ScopeType;
    scopeId?: string;
  }): PermissionRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filters?.botId) {
      clauses.push('bot_id = ?');
      params.push(filters.botId);
    }
    if (filters?.scopeType) {
      clauses.push('scope_type = ?');
      params.push(filters.scopeType);
    }
    if (filters?.scopeId) {
      clauses.push('scope_id = ?');
      params.push(filters.scopeId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM permissions ${where} ORDER BY created_at ASC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.mapPermission(r));
  }

  upsertPermission(input: {
    botId: string;
    scopeType: ScopeType;
    scopeId: string;
    openId: string;
    displayName?: string | null;
    role: Role;
    grantedBy?: string | null;
  }): PermissionRecord {
    const ts = nowIso();
    const id = `perm_${crypto.randomBytes(6).toString('hex')}`;
    this.db
      .prepare(
        `INSERT INTO permissions (id, bot_id, scope_type, scope_id, open_id, display_name, role, granted_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(bot_id, scope_type, scope_id, open_id) DO UPDATE SET
           role = excluded.role,
           display_name = COALESCE(excluded.display_name, permissions.display_name),
           granted_by = excluded.granted_by,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.botId,
        input.scopeType,
        input.scopeId,
        input.openId,
        input.displayName ?? null,
        input.role,
        input.grantedBy ?? null,
        ts,
        ts,
      );
    const row = this.db
      .prepare(
        'SELECT * FROM permissions WHERE bot_id = ? AND scope_type = ? AND scope_id = ? AND open_id = ?',
      )
      .get(input.botId, input.scopeType, input.scopeId, input.openId) as Record<string, unknown>;
    return this.mapPermission(row);
  }

  revokePermission(input: {
    botId: string;
    scopeType: ScopeType;
    scopeId: string;
    openId: string;
  }): boolean {
    const res = this.db
      .prepare(
        'DELETE FROM permissions WHERE bot_id = ? AND scope_type = ? AND scope_id = ? AND open_id = ?',
      )
      .run(input.botId, input.scopeType, input.scopeId, input.openId);
    return Number(res.changes) > 0;
  }

  deletePermissionById(id: string): boolean {
    const res = this.db.prepare('DELETE FROM permissions WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  hasAnyOwner(botId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM permissions WHERE bot_id = ? AND role = 'owner' LIMIT 1")
      .get(botId);
    return Boolean(row);
  }

  // ---- Queue Items ----
  private mapQueueItem(row: Record<string, unknown>): QueueItemRecord {
    return {
      id: String(row.id),
      conversationId: String(row.conversation_id),
      bindingId: String(row.binding_id),
      botId: String(row.bot_id),
      chatId: String(row.chat_id),
      threadId: row.thread_id ? String(row.thread_id) : null,
      messageId: String(row.message_id),
      senderOpenId: String(row.sender_open_id),
      senderName: String(row.sender_name),
      content: String(row.content),
      mentions: parseJson<MentionInfo[]>(row.mentions_json, []),
      attachments: parseJson<AttachmentInfo[]>(row.attachments_json, []),
      status: row.status as QueueItemStatus,
      priority: Number(row.priority || 0),
      cardMessageId: row.card_message_id ? String(row.card_message_id) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  enqueueItem(input: {
    conversationId: string;
    bindingId: string;
    botId: string;
    chatId: string;
    threadId?: string | null;
    messageId: string;
    senderOpenId: string;
    senderName: string;
    content: string;
    mentions?: MentionInfo[];
    attachments?: AttachmentInfo[];
    priority?: number;
    cardMessageId?: string | null;
  }): QueueItemRecord {
    const id = `q_${crypto.randomBytes(6).toString('hex')}`;
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO queue_items (id, conversation_id, binding_id, bot_id, chat_id, thread_id,
          message_id, sender_open_id, sender_name, content, mentions_json, attachments_json,
          status, priority, card_message_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.conversationId,
        input.bindingId,
        input.botId,
        input.chatId,
        input.threadId ?? null,
        input.messageId,
        input.senderOpenId,
        input.senderName,
        input.content,
        JSON.stringify(input.mentions || []),
        JSON.stringify(input.attachments || []),
        input.priority ?? 0,
        input.cardMessageId ?? null,
        ts,
        ts,
      );
    return this.getQueueItem(id)!;
  }

  getQueueItem(id: string): QueueItemRecord | null {
    const row = this.db.prepare('SELECT * FROM queue_items WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapQueueItem(row) : null;
  }

  listPendingQueue(conversationId?: string): QueueItemRecord[] {
    const rows = (
      conversationId
        ? this.db
            .prepare(
              `SELECT * FROM queue_items WHERE conversation_id = ? AND status = 'pending'
               ORDER BY priority DESC, created_at ASC`,
            )
            .all(conversationId)
        : this.db
            .prepare(
              `SELECT * FROM queue_items WHERE status = 'pending'
               ORDER BY priority DESC, created_at ASC`,
            )
            .all()
    ) as Record<string, unknown>[];
    return rows.map((r) => this.mapQueueItem(r));
  }

  popNextQueueItem(conversationId: string): QueueItemRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM queue_items WHERE conversation_id = ? AND status = 'pending'
         ORDER BY priority DESC, created_at ASC LIMIT 1`,
      )
      .get(conversationId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const item = this.mapQueueItem(row);
    this.updateQueueItemStatus(item.id, 'running');
    return this.getQueueItem(item.id);
  }

  updateQueueItemStatus(
    id: string,
    status: QueueItemStatus,
    cardMessageId?: string | null,
  ): QueueItemRecord | null {
    if (cardMessageId !== undefined) {
      this.db
        .prepare('UPDATE queue_items SET status = ?, card_message_id = ?, updated_at = ? WHERE id = ?')
        .run(status, cardMessageId, nowIso(), id);
    } else {
      this.db
        .prepare('UPDATE queue_items SET status = ?, updated_at = ? WHERE id = ?')
        .run(status, nowIso(), id);
    }
    return this.getQueueItem(id);
  }

  cancelPendingQueue(conversationId: string): QueueItemRecord[] {
    const pending = this.listPendingQueue(conversationId);
    if (pending.length === 0) return [];
    this.db
      .prepare(
        `UPDATE queue_items SET status = 'cancelled', updated_at = ?
         WHERE conversation_id = ? AND status = 'pending'`,
      )
      .run(nowIso(), conversationId);
    return pending;
  }

  // ---- Active Turns ----
  private mapActiveTurn(row: Record<string, unknown>): ActiveTurnRecord {
    return {
      conversationId: String(row.conversation_id),
      source: row.source as TurnSource,
      botId: row.bot_id ? String(row.bot_id) : null,
      bindingId: row.binding_id ? String(row.binding_id) : null,
      queueItemId: row.queue_item_id ? String(row.queue_item_id) : null,
      initiatorOpenId: row.initiator_open_id ? String(row.initiator_open_id) : null,
      initiatorName: row.initiator_name ? String(row.initiator_name) : null,
      initiatorRole: row.initiator_role ? (row.initiator_role as Role) : null,
      mentions: parseJson<MentionInfo[]>(row.mentions_json, []),
      cardMessageId: row.card_message_id ? String(row.card_message_id) : null,
      interruptMode: (row.interrupt_mode as InterruptMode) || 'none',
      interruptBy: row.interrupt_by ? String(row.interrupt_by) : null,
      startedAt: String(row.started_at),
    };
  }

  getActiveTurn(conversationId: string): ActiveTurnRecord | null {
    const row = this.db
      .prepare('SELECT * FROM active_turns WHERE conversation_id = ?')
      .get(conversationId) as Record<string, unknown> | undefined;
    return row ? this.mapActiveTurn(row) : null;
  }

  listActiveTurns(): ActiveTurnRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM active_turns ORDER BY started_at DESC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapActiveTurn(r));
  }

  setActiveTurn(turn: Omit<ActiveTurnRecord, 'startedAt'> & { startedAt?: string }): ActiveTurnRecord {
    const startedAt = turn.startedAt || nowIso();
    this.db
      .prepare(
        `INSERT INTO active_turns (conversation_id, source, bot_id, binding_id, queue_item_id,
          initiator_open_id, initiator_name, initiator_role, mentions_json, card_message_id,
          interrupt_mode, interrupt_by, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           source = excluded.source,
           bot_id = excluded.bot_id,
           binding_id = excluded.binding_id,
           queue_item_id = excluded.queue_item_id,
           initiator_open_id = excluded.initiator_open_id,
           initiator_name = excluded.initiator_name,
           initiator_role = excluded.initiator_role,
           mentions_json = excluded.mentions_json,
           card_message_id = excluded.card_message_id,
           interrupt_mode = excluded.interrupt_mode,
           interrupt_by = excluded.interrupt_by,
           started_at = excluded.started_at`,
      )
      .run(
        turn.conversationId,
        turn.source,
        turn.botId,
        turn.bindingId,
        turn.queueItemId,
        turn.initiatorOpenId,
        turn.initiatorName,
        turn.initiatorRole,
        JSON.stringify(turn.mentions || []),
        turn.cardMessageId,
        turn.interruptMode || 'none',
        turn.interruptBy ?? null,
        startedAt,
      );
    return this.getActiveTurn(turn.conversationId)!;
  }

  markInterrupt(conversationId: string, mode: InterruptMode, byName: string): ActiveTurnRecord | null {
    const existing = this.getActiveTurn(conversationId);
    if (!existing) {
      return this.setActiveTurn({
        conversationId,
        source: 'desktop',
        botId: null,
        bindingId: null,
        queueItemId: null,
        initiatorOpenId: null,
        initiatorName: null,
        initiatorRole: null,
        mentions: [],
        cardMessageId: null,
        interruptMode: mode,
        interruptBy: byName,
      });
    }
    this.db
      .prepare('UPDATE active_turns SET interrupt_mode = ?, interrupt_by = ? WHERE conversation_id = ?')
      .run(mode, byName, conversationId);
    return this.getActiveTurn(conversationId);
  }

  clearActiveTurn(conversationId: string): void {
    this.db.prepare('DELETE FROM active_turns WHERE conversation_id = ?').run(conversationId);
  }

  // ---- Pending Questions ----
  private mapQuestion(row: Record<string, unknown>): PendingQuestionRecord {
    return {
      id: String(row.id),
      conversationId: String(row.conversation_id),
      botId: String(row.bot_id),
      chatId: String(row.chat_id),
      threadId: row.thread_id ? String(row.thread_id) : null,
      cardMessageId: row.card_message_id ? String(row.card_message_id) : null,
      initiatorOpenId: row.initiator_open_id ? String(row.initiator_open_id) : null,
      initiatorName: row.initiator_name ? String(row.initiator_name) : null,
      questions: parseJson<QuestionSpec[]>(row.questions_json, []),
      answers: parseJson<QuestionAnswer[] | null>(row.answers_json, null),
      status: row.status as QuestionStatus,
      answeredByOpenId: row.answered_by_open_id ? String(row.answered_by_open_id) : null,
      answeredByName: row.answered_by_name ? String(row.answered_by_name) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  createPendingQuestion(input: {
    id?: string;
    conversationId: string;
    botId: string;
    chatId: string;
    threadId?: string | null;
    cardMessageId?: string | null;
    initiatorOpenId?: string | null;
    initiatorName?: string | null;
    questions: QuestionSpec[];
  }): PendingQuestionRecord {
    const id = input.id || `ask_${crypto.randomBytes(6).toString('hex')}`;
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO pending_questions (id, conversation_id, bot_id, chat_id, thread_id,
          card_message_id, initiator_open_id, initiator_name, questions_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        id,
        input.conversationId,
        input.botId,
        input.chatId,
        input.threadId ?? null,
        input.cardMessageId ?? null,
        input.initiatorOpenId ?? null,
        input.initiatorName ?? null,
        JSON.stringify(input.questions),
        ts,
        ts,
      );
    return this.getPendingQuestion(id)!;
  }

  getPendingQuestion(id: string): PendingQuestionRecord | null {
    const row = this.db.prepare('SELECT * FROM pending_questions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapQuestion(row) : null;
  }

  updatePendingQuestion(
    id: string,
    patch: Partial<{
      cardMessageId: string | null;
      answers: QuestionAnswer[] | null;
      status: QuestionStatus;
      answeredByOpenId: string | null;
      answeredByName: string | null;
    }>,
  ): PendingQuestionRecord | null {
    const existing = this.getPendingQuestion(id);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE pending_questions
         SET card_message_id = ?, answers_json = ?, status = ?, answered_by_open_id = ?,
             answered_by_name = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.cardMessageId !== undefined ? patch.cardMessageId : existing.cardMessageId,
        patch.answers !== undefined
          ? JSON.stringify(patch.answers)
          : existing.answers
            ? JSON.stringify(existing.answers)
            : null,
        patch.status ?? existing.status,
        patch.answeredByOpenId !== undefined ? patch.answeredByOpenId : existing.answeredByOpenId,
        patch.answeredByName !== undefined ? patch.answeredByName : existing.answeredByName,
        nowIso(),
        id,
      );
    return this.getPendingQuestion(id);
  }
}
