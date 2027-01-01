import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { findAgentApiBinary, getPaths } from '../shared/paths.js';
import type { LocalConversationSummary } from '../shared/types.js';

const execFileAsync = promisify(execFile);

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export class AntigravityClient {
  private agentApiBin: string;

  constructor(agentApiBin?: string) {
    this.agentApiBin = agentApiBin || findAgentApiBinary();
  }

  private getLsConfig(): { address: string; csrfToken: string } | null {
    const address = process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (!address || !csrfToken) return null;
    return { address, csrfToken };
  }

  async callConversationService<T = Record<string, unknown>>(
    method: string,
    body: Record<string, unknown>,
  ): Promise<T | null> {
    const ls = this.getLsConfig();
    if (!ls) return null;
    try {
      const resp = await fetch(
        `http://${ls.address}/product.v1.ConversationService/${method}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': ls.csrfToken,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        },
      );
      if (!resp.ok) return null;
      return (await resp.json()) as T;
    } catch {
      return null;
    }
  }

  async newConversation(options: {
    prompt: string;
    model?: string;
    title?: string;
    tags?: string[];
  }): Promise<string> {
    // Prefer ConversationService if reachable and tags are requested; otherwise use agentapi CLI
    if (options.tags?.length) {
      const viaRpc = await this.callConversationService<{
        conversation?: { id?: string };
      }>('CreateConversation', {
        title: options.title,
        model: options.model || 'flash',
        tags: options.tags,
        prompt: options.prompt ? [{ text: options.prompt }] : undefined,
      });
      if (viaRpc?.conversation?.id) {
        return viaRpc.conversation.id;
      }
    }

    const args = ['new-conversation'];
    if (options.model) args.push(`--model=${options.model}`);
    if (options.title) args.push(`--title=${options.title}`);
    args.push(options.prompt);

    const { stdout, stderr } = await execFileAsync(this.agentApiBin, args, {
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const combined = `${stdout}\n${stderr}`;
    const match = combined.match(UUID_RE);
    if (!match) {
      throw new Error(`agentapi new-conversation did not return a conversation ID: ${combined.trim()}`);
    }
    return match[0];
  }

  async sendMessageAsUser(options: {
    conversationId: string;
    content: string;
    model?: string;
    title?: string;
  }): Promise<void> {
    const args = ['send-message', '--as-user'];
    if (options.model) args.push(`--model=${options.model}`);
    if (options.title) args.push(`--title=${options.title}`);
    args.push(options.conversationId, options.content);

    await execFileAsync(this.agentApiBin, args, {
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
  }

  async updateConversation(
    conversationId: string,
    annotations: {
      title?: string;
      archived?: boolean;
      pinned?: boolean;
      starred?: boolean;
      tags?: string[];
    },
  ): Promise<boolean> {
    const res = await this.callConversationService('UpdateConversation', {
      conversationId,
      annotations,
    });
    return res !== null;
  }

  async getConversationRunState(conversationId: string): Promise<string | null> {
    const res = await this.callConversationService<{
      state?: { runState?: string };
    }>('GetConversation', { conversationId });
    return res?.state?.runState || null;
  }

  async getConversationTitle(conversationId: string): Promise<string> {
    const res = await this.callConversationService<{
      annotations?: { title?: string };
      state?: { summary?: string };
    }>('GetConversation', { conversationId });
    const rpcTitle = res?.annotations?.title?.trim() || res?.state?.summary?.trim();
    if (rpcTitle) {
      return rpcTitle.length > 32 ? `${rpcTitle.slice(0, 32)}…` : rpcTitle;
    }

    const { antigravityAppDataDir } = getPaths();
    const transcriptPath = path.join(
      antigravityAppDataDir,
      'brain',
      conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    const localTitle = fs.existsSync(transcriptPath) ? readFirstUserTitle(transcriptPath) : '';
    if (localTitle) {
      return localTitle.length > 32 ? `${localTitle.slice(0, 32)}…` : localTitle;
    }
    return '当前会话';
  }

  async listLocalConversations(pageSize = 30): Promise<LocalConversationSummary[]> {
    const viaRpc = await this.callConversationService<{
      conversations?: Array<{
        id?: string;
        metadata?: { tags?: string[] };
        annotations?: { title?: string; archived?: boolean; tags?: string[] };
        state?: { summary?: string; runState?: string; updateTime?: string };
      }>;
    }>('ListConversations', { pageSize, includeArchived: false });

    if (viaRpc?.conversations) {
      return viaRpc.conversations
        .filter((c) => Boolean(c.id))
        .map((c) => ({
          id: c.id!,
          title: c.annotations?.title || c.state?.summary || c.id!.slice(0, 8),
          summary: c.state?.summary || '',
          runState: c.state?.runState || 'RUN_STATE_IDLE',
          updateTime: c.state?.updateTime || '',
          archived: Boolean(c.annotations?.archived),
          tags: [...(c.metadata?.tags || []), ...(c.annotations?.tags || [])],
        }));
    }

    // Fallback: scan local ~/.gemini/antigravity/brain/<uuid> directories by mtime
    const { antigravityAppDataDir } = getPaths();
    const brainRoot = path.join(antigravityAppDataDir, 'brain');
    if (!fs.existsSync(brainRoot)) return [];

    const entries = fs.readdirSync(brainRoot, { withFileTypes: true });
    const summaries: LocalConversationSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue;
      const convDir = path.join(brainRoot, entry.name);
      const transcriptPath = path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
      let mtime = '';
      let title = '';
      try {
        const hasTranscript = fs.existsSync(transcriptPath);
        const stat = fs.statSync(hasTranscript ? transcriptPath : convDir);
        mtime = stat.mtime.toISOString();
        if (hasTranscript) {
          title = readFirstUserTitle(transcriptPath);
        }
      } catch {
        continue;
      }
      // Skip internal intent-classifier and session-router conversations
      if (
        title.includes('strict JSON intent classifier for agy-feishu') ||
        title.includes('strict JSON session router for agy-feishu')
      ) {
        continue;
      }
      summaries.push({
        id: entry.name,
        title: title || `会话 ${entry.name.slice(0, 8)}`,
        summary: title,
        runState: 'UNKNOWN',
        updateTime: mtime,
        archived: false,
        tags: [],
      });
    }
    summaries.sort((a, b) => b.updateTime.localeCompare(a.updateTime));
    return summaries.slice(0, pageSize);
  }
}

function readFirstUserTitle(transcriptPath: string): string {
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(16 * 1024);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const chunk = buf.toString('utf8', 0, bytesRead);
    for (const line of chunk.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const step = JSON.parse(trimmed) as { type?: string; content?: string };
        if (step.type === 'USER_INPUT' && step.content) {
          const match = step.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
          const text = (match ? match[1] : step.content)
            .replace(/^\[agy-feishu[\s\S]*?\]\s*/gm, '')
            .replace(/\s+/g, ' ')
            .trim();
          if (text) return text.length > 48 ? `${text.slice(0, 48)}…` : text;
        }
      } catch {
        // ignore partial line
      }
    }
  } catch {
    // ignore
  }
  return '';
}
