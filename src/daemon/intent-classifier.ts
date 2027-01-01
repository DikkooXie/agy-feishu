import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AgyFeishuDB } from '../shared/db.js';
import { getTranscriptPaths } from '../shared/paths.js';
import type { ControlIntent, IntentClassification } from '../shared/types.js';
import type { AntigravityClient } from './agentapi.js';

const ABORT_CLEAR_RE =
  /^\/(clear|abort|reset)\b|(终止|停止|结束|取消).{0,6}(并|并且|且|同时).{0,6}(清空|清除|取消排队|停止.{0,4}对话)|清空.{0,4}(队列|排队|对话)|全部停掉|都停了吧|stop\s+and\s+clear|abort\s+and\s+clear/i;

const INTERRUPT_EXACT_RE =
  /^\/(stop|interrupt|cancel)\b|^(停一下|先停一下|打断一下|打断|停掉当前|别跑了|先别跑了|停下|暂停当前|stop|interrupt)[！!。.,，\s]*$/i;

const INTERRUPT_PREFIX_RE =
  /^(?:\/stop|\/interrupt|停一下|先停一下|先停|打断一下|打断|别跑这个了|别查这个了|别做了|先别做这个|停掉当前)[，,。！!\s]+(.+)$/i;

const AMBIGUOUS_CONTROL_HINT_RE =
  /(停|别|算了|取消|中止|终止|打断|清空|重来|换|改成|先做|不用跑|不要跑|stop|cancel|abort|interrupt|clear|instead|wait)/i;

const NEW_SESSION_RE =
  /^(?:(?:请|帮我|给我|麻烦|我想|我要|现在|先|直接|麻烦帮我|可以帮我)\s*)*(?:(?:新建|重新开|重开|另开|再开)\s*(?:一个|个|一下)?\s*(?:新(?:的)?)?|(?:开|开启|创建|切到|切换到|换|换成)\s*(?:一个|个|一下)?\s*新(?:的)?)(?:会话|对话|聊天|窗口)(?:\s*(?:并|然后|且)?\s*(?:自动)?绑定(?:到)?(?:本群|当前群|这里|这个群|当前话题|本话题))?(?:\s*(?:[:：，,]|叫(?:做)?|名为|标题(?:为|是)?)\s*(.+?))?[\s。！!~～吧啊呀了]*$|^(?:(?:please|can you)\s+)?(?:start|open|create|switch to)\s+(?:a\s+)?new\s+(?:session|conversation|chat)(?:\s*(?:[:：,-]|titled|named)\s*(.+?))?[\s.!]*$/i;

/**
 * Detect explicit natural-language requests to create and bind a new session.
 * Avoids false positives like "帮我写一个新建会话的接口" or "讨论新会话设计".
 */
export function parseNewSessionIntent(rawText: string): { matched: true; title?: string } | null {
  const text = rawText.trim();
  if (!text) return null;
  const match = text.match(NEW_SESSION_RE);
  if (!match) return null;
  const rawTitle = (match[1] ?? match[2])?.trim().replace(/[。！!~～]+$/, '').trim();
  if (rawTitle && rawTitle.length > 60) return null;
  return rawTitle ? { matched: true, title: rawTitle } : { matched: true };
}

const CLASSIFIER_META_KEY = 'intent_classifier_conversation_id';

/**
 * Pure L1 fast rule classifier (< 1ms).
 * Returns null if the message contains ambiguous control wording and should escalate to L2 flash_lite.
 */
export function classifyIntentL1(rawText: string): IntentClassification | null {
  const text = rawText.trim();
  if (!text) {
    return { intent: 'QUEUE', reason: 'Empty message', source: 'l1_rule' };
  }

  if (ABORT_CLEAR_RE.test(text)) {
    return {
      intent: 'ABORT_AND_CLEAR',
      reason: 'Matched explicit abort-and-clear command/phrase',
      source: 'l1_rule',
    };
  }

  if (INTERRUPT_EXACT_RE.test(text)) {
    return {
      intent: 'INTERRUPT',
      reason: 'Matched explicit interrupt command/phrase',
      source: 'l1_rule',
    };
  }

  const prefixMatch = text.match(INTERRUPT_PREFIX_RE);
  if (prefixMatch) {
    const rest = prefixMatch[1]?.trim();
    return {
      intent: 'INTERRUPT',
      newInstruction: rest || undefined,
      reason: 'Matched explicit interrupt with replacement instruction',
      source: 'l1_rule',
    };
  }

  if (AMBIGUOUS_CONTROL_HINT_RE.test(text)) {
    // Ambiguous wording from an Owner/Admin while a turn is running -> escalate to L2
    return null;
  }

  return {
    intent: 'QUEUE',
    reason: 'Normal follow-up message',
    source: 'l1_rule',
  };
}

export class IntentClassifier {
  constructor(
    private db: AgyFeishuDB,
    private agy: AntigravityClient,
  ) {}

  async classify(
    text: string,
    options?: { enableL2?: boolean; timeoutMs?: number },
  ): Promise<IntentClassification> {
    const l1 = classifyIntentL1(text);
    if (l1) return l1;

    if (options?.enableL2 === false) {
      return {
        intent: 'QUEUE',
        reason: 'L2 disabled; defaulted to QUEUE',
        source: 'l1_rule',
      };
    }

    try {
      return await this.classifyWithFlashLite(text, options?.timeoutMs ?? 8000);
    } catch {
      return {
        intent: 'QUEUE',
        reason: 'L2 flash_lite unavailable/timed out; safely fell back to QUEUE',
        source: 'l1_rule',
      };
    }
  }

  private async ensureClassifierConversation(): Promise<string> {
    const existing = this.db.getMeta(CLASSIFIER_META_KEY);
    if (existing) {
      const { brainDir } = getTranscriptPaths(existing);
      if (fs.existsSync(brainDir)) {
        return existing;
      }
    }

    const convId = await this.agy.newConversation({
      model: 'flash_lite',
      title: '[agy-feishu] intent-classifier',
      tags: ['agy-feishu-internal'],
      prompt:
        'You are a strict JSON intent classifier for agy-feishu. For every subsequent message, reply ONLY with a single JSON object and nothing else. Acknowledge with {"ready":true}.',
    });
    this.db.setMeta(CLASSIFIER_META_KEY, convId);
    // Archive so it does not clutter the user's primary sidebar
    await this.agy.updateConversation(convId, { archived: true });
    return convId;
  }

  private async classifyWithFlashLite(
    message: string,
    timeoutMs: number,
  ): Promise<IntentClassification> {
    const convId = await this.ensureClassifierConversation();
    const reqId = crypto.randomBytes(4).toString('hex');
    const prompt = [
      `RequestID: ${reqId}`,
      'An admin sent the following message to an AI agent while another task is currently RUNNING.',
      'Classify the admin intent strictly into ONE of:',
      '- "QUEUE": a normal follow-up task that should wait in queue after the current task finishes.',
      '- "INTERRUPT": stop ONLY the currently running task (keep other queued items); if the admin also gave a new instruction, put it in "newInstruction".',
      '- "ABORT_AND_CLEAR": stop the current task AND clear/cancel all pending queued items in this conversation.',
      'Reply with STRICT JSON only, no markdown fences:',
      `{"requestId":"${reqId}","intent":"QUEUE|INTERRUPT|ABORT_AND_CLEAR","newInstruction":"","reason":""}`,
      '',
      `Admin message: ${JSON.stringify(message)}`,
    ].join('\n');

    await this.agy.sendMessageAsUser({
      conversationId: convId,
      model: 'flash_lite',
      content: prompt,
    });

    const { transcriptFullPath, transcriptPath } = getTranscriptPaths(convId);
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 350));
      const targetFile = fs.existsSync(transcriptFullPath) ? transcriptFullPath : transcriptPath;
      if (!fs.existsSync(targetFile)) continue;

      const parsed = extractClassifierJson(targetFile, reqId);
      if (parsed) {
        return {
          intent: parsed.intent,
          newInstruction: parsed.newInstruction || undefined,
          reason: parsed.reason || 'Classified by Antigravity flash_lite',
          source: 'l2_flash_lite',
        };
      }
    }

    throw new Error('flash_lite classifier timed out');
  }
}

export function extractClassifierJson(
  filePath: string,
  reqId: string,
): { intent: ControlIntent; newInstruction?: string; reason?: string } | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }

  const lines = raw.trim().split('\n');
  // Scan from newest to oldest for assistant output containing reqId
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 30); i--) {
    const line = lines[i];
    if (!line || !line.includes(reqId)) continue;
    // Skip user prompt echoes
    if (line.includes('Admin message:') && line.includes('Classify the admin intent')) continue;

    const jsonMatch = line.match(/\{[^{}]*"requestId"\s*:\s*"[^"]+"[^{}]*\}/);
    const candidates: string[] = [];
    if (jsonMatch) candidates.push(jsonMatch[0]);

    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const text = extractTextFields(obj);
      const innerMatch = text.match(/\{[\s\S]*?"requestId"\s*:\s*"[^"]+"[\s\S]*?\}/);
      if (innerMatch) candidates.unshift(innerMatch[0]);
    } catch {
      // ignore
    }

    for (const candidate of candidates) {
      try {
        const res = JSON.parse(candidate) as {
          requestId?: string;
          intent?: string;
          newInstruction?: string;
          reason?: string;
        };
        if (
          res.requestId === reqId &&
          (res.intent === 'QUEUE' || res.intent === 'INTERRUPT' || res.intent === 'ABORT_AND_CLEAR')
        ) {
          return {
            intent: res.intent,
            newInstruction: res.newInstruction?.trim() || undefined,
            reason: res.reason,
          };
        }
      } catch {
        // continue
      }
    }
  }
  return null;
}

function extractTextFields(value: unknown, depth = 0): string {
  if (depth > 6 || value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((v) => extractTextFields(v, depth + 1)).join('\n');
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ['text', 'content', 'response', 'message', 'output', 'markdown']) {
      if (key in obj) parts.push(extractTextFields(obj[key], depth + 1));
    }
    if (parts.length === 0) {
      for (const v of Object.values(obj)) {
        parts.push(extractTextFields(v, depth + 1));
      }
    }
    return parts.join('\n');
  }
  return '';
}
