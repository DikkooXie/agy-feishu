import { AgyFeishuDB } from '../shared/db.js';
import { IpcServer } from '../shared/ipc.js';
import type { QuestionSpec } from '../shared/types.js';
import { DaemonController } from './controller.js';

async function main(): Promise<void> {
  const db = new AgyFeishuDB();
  const controller = new DaemonController(db);

  const ipc = new IpcServer(async (method, params) => {
    switch (method) {
      case 'ping':
        return { ok: true, pid: process.pid, uptimeSec: Math.round(process.uptime()) };

      case 'daemon.status':
        return {
          pid: process.pid,
          uptimeSec: Math.round(process.uptime()),
          bots: db.listBots(),
          activeTurns: db.listActiveTurns(),
          pendingQueue: db.listPendingQueue(),
          recentUsers: controller.listRecentUsers(
            typeof params.botId === 'string' ? params.botId : undefined,
          ),
        };

      case 'bot.sync':
        await controller.pool.syncFromDb();
        return { bots: db.listBots() };

      case 'bot.reload':
        if (typeof params.botId === 'string') {
          await controller.pool.reloadBot(params.botId);
        } else {
          await controller.pool.syncFromDb();
        }
        return { bots: db.listBots() };

      case 'bot.test':
        return await controller.pool.testConnection({
          appId: String(params.appId || ''),
          appSecret: String(params.appSecret || ''),
          domain: params.domain === 'lark' ? 'lark' : 'feishu',
        });

      case 'conversations.list':
        return await controller.agy.listLocalConversations(
          typeof params.pageSize === 'number' ? params.pageSize : 30,
        );

      case 'turn.interrupt':
        await controller.triggerInterrupt(
          String(params.conversationId || ''),
          String(params.actorName || 'App Console'),
        );
        return { ok: true };

      case 'turn.abortAndClear':
        return await controller.triggerAbortAndClear(
          String(params.conversationId || ''),
          String(params.actorName || 'App Console'),
        );

      case 'question.ask':
        return await controller.askQuestionsInFeishu({
          conversationId: String(params.conversationId || ''),
          questions: (params.questions || []) as QuestionSpec[],
          timeoutMs: typeof params.timeoutMs === 'number' ? params.timeoutMs : undefined,
        });

      case 'media.sendFile':
        return await controller.sendFileToConversationBinding({
          conversationId: String(params.conversationId || ''),
          filePath: String(params.filePath || ''),
          fileName: typeof params.fileName === 'string' ? params.fileName : undefined,
        });

      case 'hook.preToolUse':
        return await controller.handleHookPreToolUse(
          params as {
            conversationId: string;
            toolCall?: { name?: string; args?: Record<string, unknown> };
          },
        );

      case 'hook.preInvocation':
      case 'hook.postInvocation':
        return await controller.handleHookInvocation(params as { conversationId: string });

      case 'hook.stop':
        return await controller.handleHookStop(
          params as {
            conversationId: string;
            transcriptPath?: string;
            terminationReason?: string;
            error?: string;
          },
        );

      default:
        throw new Error(`Unknown IPC method: ${method}`);
    }
  });

  await ipc.start();
  await controller.start();

  // Periodic sync to pick up any out-of-band DB changes
  const syncInterval = setInterval(() => {
    void controller.pool.syncFromDb().catch((err) => {
      console.error('[agy-feishu] periodic bot sync error:', err);
    });
  }, 30_000);

  const shutdown = async () => {
    clearInterval(syncInterval);
    await controller.stop();
    await ipc.stop();
    db.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  console.error(`[agy-feishu] daemon started (pid=${process.pid})`);
}

main().catch((err) => {
  console.error('[agy-feishu] fatal daemon error:', err);
  process.exit(1);
});
