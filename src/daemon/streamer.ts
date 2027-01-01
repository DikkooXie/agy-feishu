import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type * as lark from '@larksuiteoapi/node-sdk';
import { getTranscriptPaths } from '../shared/paths.js';
import { buildStreamingCard, truncateMarkdown } from './cards.js';
import { uploadAndSendLocalFile } from './media.js';
import { extractLatestTurn } from './transcript.js';

export interface ActiveStreamContext {
  conversationId: string;
  conversationTitle?: string;
  botId: string;
  bindingId: string;
  chatId: string;
  threadId: string | null;
  replyInThread?: boolean;
  cardMessageId: string;
  senderName: string;
  senderOpenId?: string | null;
  baselineStepIndex: number;
  getQueueCount: () => number;
  client: lark.Client;
}

export class TurnStreamer {
  private timer: NodeJS.Timeout | null = null;
  private lastHash = '';
  private stopped = false;
  private flushing = false;
  private lastText = '';
  private lastToolSteps: string[] = [];

  constructor(private ctx: ActiveStreamContext) {}

  start(): void {
    if (this.timer || this.stopped) return;
    // Poll transcript every 750ms — reliable across macOS atomic rewrites and strictly throttles Feishu PATCH calls
    this.timer = setInterval(() => {
      void this.tick();
    }, 750);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async tick(): Promise<void> {
    if (this.stopped || this.flushing) return;
    this.flushing = true;
    try {
      const { transcriptPath } = getTranscriptPaths(this.ctx.conversationId);
      const snapshot = extractLatestTurn(transcriptPath, this.ctx.baselineStepIndex);
      if (!snapshot) return;

      this.lastText = snapshot.assistantText;
      this.lastToolSteps = snapshot.toolSteps;
      const qCount = this.ctx.getQueueCount();
      const hash = `${snapshot.assistantText.length}|${snapshot.toolSteps.length}|${qCount}|${snapshot.assistantText.slice(-80)}`;
      if (hash === this.lastHash) return;
      this.lastHash = hash;

      const card = buildStreamingCard({
        status: 'running',
        botId: this.ctx.botId,
        bindingId: this.ctx.bindingId,
        conversationId: this.ctx.conversationId,
        conversationTitle: this.ctx.conversationTitle,
        senderName: this.ctx.senderName,
        senderOpenId: this.ctx.senderOpenId,
        bodyMarkdown: snapshot.assistantText,
        toolSteps: snapshot.toolSteps,
        queueCount: qCount,
      });

      await this.patchCard(card);
    } catch {
      // Transient patch errors are ignored during streaming; final flush will ensure delivery
    } finally {
      this.flushing = false;
    }
  }

  async finish(opts: {
    status: 'done' | 'interrupted' | 'error';
    transcriptPath?: string;
    note?: string;
  }): Promise<void> {
    this.stop();
    const tp = opts.transcriptPath || getTranscriptPaths(this.ctx.conversationId).transcriptPath;
    const snapshot = extractLatestTurn(tp, this.ctx.baselineStepIndex);
    const finalBody = snapshot?.assistantText || this.lastText || '';
    const finalTools = snapshot?.toolSteps || this.lastToolSteps;

    const card = buildStreamingCard({
      status: opts.status,
      botId: this.ctx.botId,
      bindingId: this.ctx.bindingId,
      conversationId: this.ctx.conversationId,
      conversationTitle: this.ctx.conversationTitle,
      senderName: this.ctx.senderName,
      senderOpenId: this.ctx.senderOpenId,
      bodyMarkdown: finalBody,
      toolSteps: finalTools,
      queueCount: this.ctx.getQueueCount(),
      note: opts.note,
    });

    await this.patchCard(card);

    // If markdown exceeded card limit, upload complete markdown as an attachment
    const { truncated } = truncateMarkdown(finalBody);
    if (truncated && finalBody) {
      try {
        const tmpFile = path.join(
          os.tmpdir(),
          `agy_reply_${this.ctx.conversationId.slice(0, 8)}_${Date.now()}.md`,
        );
        fs.writeFileSync(tmpFile, finalBody, 'utf8');
        await uploadAndSendLocalFile({
          client: this.ctx.client,
          chatId: this.ctx.chatId,
          threadId: this.ctx.threadId,
          replyToMessageId: this.ctx.cardMessageId,
          replyInThread: this.ctx.replyInThread ?? Boolean(this.ctx.threadId),
          filePath: tmpFile,
          fileName: `reply-${this.ctx.conversationId.slice(0, 8)}.md`,
        });
        fs.unlinkSync(tmpFile);
      } catch {
        // Non-fatal
      }
    }
  }

  private async patchCard(card: Record<string, unknown>): Promise<void> {
    await this.ctx.client.im.message.patch({
      path: { message_id: this.ctx.cardMessageId },
      data: { content: JSON.stringify(card) },
    });
  }
}
