import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AgyFeishuDB } from '../shared/db.js';
import { getTranscriptPaths } from '../shared/paths.js';
import type { BindingRecord } from '../shared/types.js';
import type { AntigravityClient } from './agentapi.js';

export interface RouteCandidate {
  binding: BindingRecord;
  title: string;
}

export type RouteDecision =
  | {
      action: 'ROUTE';
      targetBindingId: string;
      confidence: number;
      reason: string;
      source: 'l1_rule' | 'l2_flash_lite';
    }
  | {
      action: 'NEW_BRANCH';
      branchTitle?: string;
      confidence: number;
      reason: string;
      source: 'l1_rule' | 'l2_flash_lite';
    }
  | {
      action: 'ASK_USER';
      confidence: number;
      reason: string;
      source: 'l1_rule' | 'l2_flash_lite';
    };

const EXPLICIT_BRANCH_RE =
  /(新开一个|另开一个|开个分支|开一个新|新起一个|另起一个|单独开一个|开个新会话|新建一个会话|另起话题|新分支|new\s+branch|new\s+session|start\s+a\s+new\s+thread)/i;

const ROUTER_META_KEY = 'session_router_conversation_id';
const CONFIDENCE_THRESHOLD = 0.72;

export function routeSessionL1(
  rawText: string,
  candidates: RouteCandidate[],
): RouteDecision | null {
  const text = rawText.trim();

  if (EXPLICIT_BRANCH_RE.test(text)) {
    const cleaned = text.replace(EXPLICIT_BRANCH_RE, '').replace(/^[，,：:\s]+/, '').trim();
    return {
      action: 'NEW_BRANCH',
      branchTitle: cleaned ? cleaned.slice(0, 28) : undefined,
      confidence: 1,
      reason: 'User explicitly asked to open a new branch/session',
      source: 'l1_rule',
    };
  }

  if (candidates.length === 0) {
    return {
      action: 'NEW_BRANCH',
      branchTitle: text ? text.slice(0, 28) : undefined,
      confidence: 1,
      reason: 'No active sessions bound in this group yet',
      source: 'l1_rule',
    };
  }

  if (candidates.length === 1) {
    return {
      action: 'ROUTE',
      targetBindingId: candidates[0].binding.id,
      confidence: 0.95,
      reason: 'Single active session in group',
      source: 'l1_rule',
    };
  }

  // Direct title match heuristic (if user explicitly named one of the sessions)
  const lower = text.toLowerCase();
  const titleHits = candidates.filter((c) => {
    const t = c.title.trim().toLowerCase();
    return t.length >= 3 && lower.includes(t);
  });
  if (titleHits.length === 1) {
    return {
      action: 'ROUTE',
      targetBindingId: titleHits[0].binding.id,
      confidence: 0.92,
      reason: `Message directly referenced session "${titleHits[0].title}"`,
      source: 'l1_rule',
    };
  }

  return null;
}

export class GroupSessionRouter {
  constructor(
    private db: AgyFeishuDB,
    private agy: AntigravityClient,
  ) {}

  async decide(
    message: string,
    candidates: RouteCandidate[],
    options?: { enableL2?: boolean; timeoutMs?: number },
  ): Promise<RouteDecision> {
    const l1 = routeSessionL1(message, candidates);
    if (l1) return l1;

    if (options?.enableL2 === false) {
      return {
        action: 'ASK_USER',
        confidence: 0,
        reason: 'Multiple active sessions; L2 router disabled',
        source: 'l1_rule',
      };
    }

    try {
      return await this.decideWithFlashLite(message, candidates, options?.timeoutMs ?? 8000);
    } catch {
      return {
        action: 'ASK_USER',
        confidence: 0,
        reason: 'Router timed out or unavailable; asking user to pick target session',
        source: 'l1_rule',
      };
    }
  }

  private async ensureRouterConversation(): Promise<string> {
    const existing = this.db.getMeta(ROUTER_META_KEY);
    if (existing) {
      const { brainDir } = getTranscriptPaths(existing);
      if (fs.existsSync(brainDir)) return existing;
    }

    const convId = await this.agy.newConversation({
      model: 'flash_lite',
      title: '[agy-feishu] session-router',
      tags: ['agy-feishu-internal'],
      prompt:
        'You are a strict JSON session router for agy-feishu. For every subsequent message, reply ONLY with a single JSON object and nothing else. Acknowledge with {"ready":true}.',
    });
    this.db.setMeta(ROUTER_META_KEY, convId);
    await this.agy.updateConversation(convId, { archived: true });
    return convId;
  }

  private async decideWithFlashLite(
    message: string,
    candidates: RouteCandidate[],
    timeoutMs: number,
  ): Promise<RouteDecision> {
    const convId = await this.ensureRouterConversation();
    const reqId = crypto.randomBytes(4).toString('hex');
    const candidateLines = candidates.map(
      (c, i) =>
        `${i + 1}. bindingId="${c.binding.id}" | scope=${c.binding.threadId ? 'thread' : 'chat'} | title=${JSON.stringify(c.title)}`,
    );

    const prompt = [
      `RequestID: ${reqId}`,
      'A user sent a new top-level message in a Feishu group that has MULTIPLE active Antigravity sessions.',
      'Decide strictly ONE action:',
      '- "ROUTE": message clearly continues one specific existing session (set targetBindingId and confidence 0..1).',
      '- "NEW_BRANCH": message clearly starts an unrelated new project/idea/branch (set branchTitle and confidence 0..1).',
      '- "ASK_USER": ambiguous or could fit multiple sessions (confidence < 0.72).',
      'Reply STRICT JSON only, no markdown fences:',
      `{"requestId":"${reqId}","action":"ROUTE|NEW_BRANCH|ASK_USER","targetBindingId":"","confidence":0.0,"branchTitle":"","reason":""}`,
      '',
      'Active sessions in this group:',
      ...candidateLines,
      '',
      `User message: ${JSON.stringify(message)}`,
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

      const parsed = extractRouterJson(targetFile, reqId);
      if (!parsed) continue;

      const conf = Number(parsed.confidence ?? 0);
      if (
        parsed.action === 'ROUTE' &&
        conf >= CONFIDENCE_THRESHOLD &&
        parsed.targetBindingId &&
        candidates.some((c) => c.binding.id === parsed.targetBindingId)
      ) {
        return {
          action: 'ROUTE',
          targetBindingId: parsed.targetBindingId,
          confidence: conf,
          reason: parsed.reason || 'Matched by flash_lite router',
          source: 'l2_flash_lite',
        };
      }

      if (parsed.action === 'NEW_BRANCH' && conf >= CONFIDENCE_THRESHOLD) {
        return {
          action: 'NEW_BRANCH',
          branchTitle: parsed.branchTitle?.trim() || undefined,
          confidence: conf,
          reason: parsed.reason || 'New branch detected by flash_lite router',
          source: 'l2_flash_lite',
        };
      }

      return {
        action: 'ASK_USER',
        confidence: conf,
        reason: parsed.reason || 'Low confidence; asking user to choose',
        source: 'l2_flash_lite',
      };
    }

    throw new Error('flash_lite router timed out');
  }
}

export function extractRouterJson(
  filePath: string,
  reqId: string,
): {
  action: 'ROUTE' | 'NEW_BRANCH' | 'ASK_USER';
  targetBindingId?: string;
  confidence?: number;
  branchTitle?: string;
  reason?: string;
} | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }

  const lines = raw.trim().split('\n');
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 30); i--) {
    const line = lines[i];
    if (!line || !line.includes(reqId)) continue;
    if (line.includes('Active sessions in this group:')) continue;

    const candidates: string[] = [];
    const direct = line.match(/\{[^{}]*"requestId"\s*:\s*"[^"]+"[^{}]*\}/);
    if (direct) candidates.push(direct[0]);

    try {
      const obj = JSON.parse(line) as { content?: string };
      if (typeof obj.content === 'string') {
        const inner = obj.content.match(/\{[\s\S]*?"requestId"\s*:\s*"[^"]+"[\s\S]*?\}/);
        if (inner) candidates.unshift(inner[0]);
      }
    } catch {
      // ignore
    }

    for (const c of candidates) {
      try {
        const res = JSON.parse(c) as {
          requestId?: string;
          action?: string;
          targetBindingId?: string;
          confidence?: number;
          branchTitle?: string;
          reason?: string;
        };
        if (
          res.requestId === reqId &&
          (res.action === 'ROUTE' || res.action === 'NEW_BRANCH' || res.action === 'ASK_USER')
        ) {
          return {
            action: res.action,
            targetBindingId: res.targetBindingId,
            confidence: res.confidence,
            branchTitle: res.branchTitle,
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
