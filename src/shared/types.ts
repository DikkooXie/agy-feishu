export type Role = 'owner' | 'admin' | 'collaborator';

export type ScopeType = 'global' | 'chat' | 'binding';

export type BotStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export type InterruptMode = 'none' | 'interrupt' | 'abort_and_clear';

export type QueueItemStatus = 'pending' | 'running' | 'done' | 'interrupted' | 'cancelled';

export type TurnSource = 'feishu' | 'desktop';

export type QuestionStatus = 'pending' | 'answered' | 'timeout' | 'cancelled';

export type ControlIntent = 'QUEUE' | 'INTERRUPT' | 'ABORT_AND_CLEAR';

export type ChatRoutingMode = 'router' | 'pinned';

export interface PendingRouteRecord {
  id: string;
  botId: string;
  chatId: string;
  messageId: string;
  senderOpenId: string;
  senderName: string;
  content: string;
  mentions: MentionInfo[];
  attachments: AttachmentInfo[];
  cardMessageId: string | null;
  status: 'pending' | 'routed' | 'expired';
  createdAt: string;
}

export interface BotRecord {
  id: string;
  name: string;
  appId: string;
  secretKey: string;
  domain: 'feishu' | 'lark';
  botOpenId: string | null;
  botName: string | null;
  enabled: boolean;
  defaultModel: string;
  status: BotStatus;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BindingRecord {
  id: string;
  botId: string;
  chatId: string;
  threadId: string | null;
  conversationId: string;
  title: string | null;
  bidirectionalSync: boolean;
  triggerMode: 'mention' | 'all';
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PermissionRecord {
  id: string;
  botId: string;
  scopeType: ScopeType;
  scopeId: string;
  openId: string;
  displayName: string | null;
  role: Role;
  grantedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MentionInfo {
  key: string;
  openId: string;
  name: string;
}

export interface AttachmentInfo {
  type: 'image' | 'file' | 'audio' | 'media';
  fileKey: string;
  fileName: string;
  localPath: string;
}

export interface QueueItemRecord {
  id: string;
  conversationId: string;
  bindingId: string;
  botId: string;
  chatId: string;
  threadId: string | null;
  messageId: string;
  senderOpenId: string;
  senderName: string;
  content: string;
  mentions: MentionInfo[];
  attachments: AttachmentInfo[];
  status: QueueItemStatus;
  priority: number;
  cardMessageId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ActiveTurnRecord {
  conversationId: string;
  source: TurnSource;
  botId: string | null;
  bindingId: string | null;
  queueItemId: string | null;
  initiatorOpenId: string | null;
  initiatorName: string | null;
  initiatorRole: Role | null;
  mentions: MentionInfo[];
  cardMessageId: string | null;
  interruptMode: InterruptMode;
  interruptBy: string | null;
  startedAt: string;
}

export interface QuestionSpec {
  question: string;
  options: string[];
  is_multi_select?: boolean;
}

export interface QuestionAnswer {
  question: string;
  selected: string[];
  customText?: string;
}

export interface PendingQuestionRecord {
  id: string;
  conversationId: string;
  botId: string;
  chatId: string;
  threadId: string | null;
  cardMessageId: string | null;
  initiatorOpenId: string | null;
  initiatorName: string | null;
  questions: QuestionSpec[];
  answers: QuestionAnswer[] | null;
  status: QuestionStatus;
  answeredByOpenId: string | null;
  answeredByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface IntentClassification {
  intent: ControlIntent;
  newInstruction?: string;
  reason: string;
  source: 'l1_rule' | 'l2_flash_lite';
}

export interface LocalConversationSummary {
  id: string;
  title: string;
  summary: string;
  runState: string;
  updateTime: string;
  archived: boolean;
  tags: string[];
}
