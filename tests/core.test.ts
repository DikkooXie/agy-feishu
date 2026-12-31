import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildQuestionCard, buildStreamingCard } from '../src/daemon/cards.js';
import { DaemonController, parseFeishuMessageContent } from '../src/daemon/controller.js';
import { classifyIntentL1, extractClassifierJson } from '../src/daemon/intent-classifier.js';
import {
  canGrantOrRevokeInChat,
  checkQuestionAnswerPermission,
  resolveEffectiveRole,
} from '../src/daemon/rbac.js';
import { extractLatestTurn } from '../src/daemon/transcript.js';
import { AgyFeishuDB } from '../src/shared/db.js';
import { getFeishuConsoleUrls } from '../src/shared/feishu-permissions.js';
import {
  beginFeishuQrRegistration,
  pollFeishuQrRegistration,
} from '../src/shared/feishu-registration.js';
import { IpcServer, callDaemonIpc } from '../src/shared/ipc.js';

let tmpDir = '';
let db: AgyFeishuDB;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-feishu-test-'));
  process.env.AGY_FEISHU_DATA_DIR = tmpDir;
  process.env.AGY_FEISHU_SECRET_BACKEND = 'file';
  db = new AgyFeishuDB(path.join(tmpDir, 'state.db'));
});

afterEach(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('DB & Hybrid Binding Resolution', () => {
  it('resolves thread-level binding over chat-level binding and falls back cleanly', () => {
    const bot = db.createBot({ name: 'Dev Bot', appId: 'cli_dev_001' });
    const chatBind = db.upsertBinding({
      botId: bot.id,
      chatId: 'oc_group_1',
      conversationId: 'conv-chat-level',
    });
    const threadBind = db.upsertBinding({
      botId: bot.id,
      chatId: 'oc_group_1',
      threadId: 'omt_thread_42',
      conversationId: 'conv-thread-level',
    });

    expect(db.resolveBinding(bot.id, 'oc_group_1', 'omt_thread_42')?.id).toBe(threadBind.id);
    expect(db.resolveBinding(bot.id, 'oc_group_1', 'omt_other_thread')?.id).toBe(chatBind.id);
    expect(db.resolveBinding(bot.id, 'oc_group_1', null)?.id).toBe(chatBind.id);
    expect(db.resolveBinding(bot.id, 'oc_unbound', null)).toBeNull();
  });

  it('orders FIFO queue with priority preemption and cancels pending on abort-and-clear', () => {
    const bot = db.createBot({ name: 'Dev Bot', appId: 'cli_dev_002' });
    const bind = db.upsertBinding({
      botId: bot.id,
      chatId: 'oc_1',
      conversationId: 'conv-1',
    });

    const q1 = db.enqueueItem({
      conversationId: 'conv-1',
      bindingId: bind.id,
      botId: bot.id,
      chatId: 'oc_1',
      messageId: 'om_1',
      senderOpenId: 'ou_a',
      senderName: 'Alice',
      content: 'first',
    });
    const q2 = db.enqueueItem({
      conversationId: 'conv-1',
      bindingId: bind.id,
      botId: bot.id,
      chatId: 'oc_1',
      messageId: 'om_2',
      senderOpenId: 'ou_b',
      senderName: 'Bob',
      content: 'priority interrupt',
      priority: 100,
    });

    const popped = db.popNextQueueItem('conv-1');
    expect(popped?.id).toBe(q2.id);

    const cancelled = db.cancelPendingQueue('conv-1');
    expect(cancelled.map((x) => x.id)).toEqual([q1.id]);
    expect(db.listPendingQueue('conv-1')).toHaveLength(0);
  });
});

describe('RBAC & Q&A Answer Authorization', () => {
  it('resolves highest role across scopes and enforces chat grant rules', () => {
    const bot = db.createBot({ name: 'Bot', appId: 'cli_rbac' });
    db.upsertPermission({
      botId: bot.id,
      scopeType: 'global',
      scopeId: '*',
      openId: 'ou_owner',
      role: 'owner',
    });
    db.upsertPermission({
      botId: bot.id,
      scopeType: 'chat',
      scopeId: 'oc_1',
      openId: 'ou_admin',
      role: 'admin',
    });
    db.upsertPermission({
      botId: bot.id,
      scopeType: 'chat',
      scopeId: 'oc_1',
      openId: 'ou_collab',
      role: 'collaborator',
    });

    expect(resolveEffectiveRole(db, bot.id, 'ou_owner', { chatId: 'oc_999' })).toBe('owner');
    expect(resolveEffectiveRole(db, bot.id, 'ou_admin', { chatId: 'oc_1' })).toBe('admin');
    expect(resolveEffectiveRole(db, bot.id, 'ou_admin', { chatId: 'oc_other' })).toBeNull();

    expect(canGrantOrRevokeInChat('owner', 'admin')).toBe(true);
    expect(canGrantOrRevokeInChat('owner', 'collaborator')).toBe(true);
    expect(canGrantOrRevokeInChat('owner', 'owner')).toBe(false);
    expect(canGrantOrRevokeInChat('admin', 'collaborator')).toBe(true);
    expect(canGrantOrRevokeInChat('admin', 'admin')).toBe(false);
    expect(canGrantOrRevokeInChat('collaborator', 'collaborator')).toBe(false);
  });

  it('enforces Owner/Admin all-access and Collaborator self-only access for Q&A cards', () => {
    expect(checkQuestionAnswerPermission('owner', 'ou_owner', 'ou_collab_1').allowed).toBe(true);
    expect(checkQuestionAnswerPermission('admin', 'ou_admin', 'ou_collab_1').allowed).toBe(true);
    expect(checkQuestionAnswerPermission('collaborator', 'ou_collab_1', 'ou_collab_1').allowed).toBe(
      true,
    );
    expect(checkQuestionAnswerPermission('collaborator', 'ou_collab_2', 'ou_collab_1').allowed).toBe(
      false,
    );
    expect(checkQuestionAnswerPermission(null, 'ou_stranger', 'ou_collab_1').allowed).toBe(false);
  });
});

describe('Intent Classifier (L1 rules & L2 JSON parser)', () => {
  it('distinguishes INTERRUPT vs ABORT_AND_CLEAR vs QUEUE vs ambiguous', () => {
    expect(classifyIntentL1('/stop')?.intent).toBe('INTERRUPT');
    expect(classifyIntentL1('终止并且清空停止这个对话')?.intent).toBe('ABORT_AND_CLEAR');
    expect(classifyIntentL1('/clear')?.intent).toBe('ABORT_AND_CLEAR');

    const withReplacement = classifyIntentL1('停一下，改成查 nginx 日志');
    expect(withReplacement?.intent).toBe('INTERRUPT');
    expect(withReplacement?.newInstruction).toBe('改成查 nginx 日志');

    expect(classifyIntentL1('帮我写一下登录接口单测')?.intent).toBe('QUEUE');

    // Ambiguous control phrasing should return null to trigger L2 flash_lite
    expect(classifyIntentL1('算了今天先这样吧，别再跑后面的了')).toBeNull();
  });

  it('extracts strict JSON from flash_lite transcript output', () => {
    const file = path.join(tmpDir, 'classifier.jsonl');
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: 'RequestID: ab12cd34\nClassify the admin intent\nAdmin message: "stop all"',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        content:
          '{"requestId":"ab12cd34","intent":"ABORT_AND_CLEAR","newInstruction":"","reason":"User asked to stop everything"}',
      }),
    ];
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    const parsed = extractClassifierJson(file, 'ab12cd34');
    expect(parsed?.intent).toBe('ABORT_AND_CLEAR');
  });
});

describe('Transcript Parser, Message Parser & Cards', () => {
  it('extracts latest user prompt, tool steps, and final reply from Antigravity transcript.jsonl', () => {
    const file = path.join(tmpDir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\n帮我检查报错\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        content: '我先查看一下日志。',
        tool_calls: [
          { name: 'update_focus', args: { focus: 'Checking logs' } },
          { name: 'run_command', args: { CommandLine: 'tail -n 20 app.log', toolSummary: 'Inspect app log' } },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        content: '定位完成：端口 8080 被占用。',
      }),
    ];
    fs.writeFileSync(file, lines.join('\n'), 'utf8');

    const turn = extractLatestTurn(file, -1);
    expect(turn?.userPrompt).toBe('帮我检查报错');
    expect(turn?.assistantText).toBe('定位完成：端口 8080 被占用。');
    expect(turn?.toolSteps).toEqual(['`run_command`: Inspect app log']);
    expect(turn?.hasFinalAnswer).toBe(true);
    expect(extractLatestTurn(file, 0)).toBeNull();
  });

  it('strips bot mention while keeping other mentions readable', () => {
    const parsed = parseFeishuMessageContent(
      'text',
      JSON.stringify({ text: '@_user_1 给 @_user_2 开协作者权限' }),
      [
        { key: '@_user_1', openId: 'ou_bot', name: 'agy-feishu' },
        { key: '@_user_2', openId: 'ou_alice', name: 'Alice' },
      ],
      'ou_bot',
    );
    expect(parsed.text).toBe('给 @Alice 开协作者权限');
  });

  it('builds lightweight conversational cards for streaming/done and Q&A', () => {
    const runningCard = buildStreamingCard({
      status: 'running',
      botId: 'b1',
      bindingId: 'bind1',
      conversationId: '12345678-1234-1234-1234-1234567890ab',
      conversationTitle: '飞书插件开发会话',
      senderName: 'ou_5286fddcfd0a6b4fcd17a1bd0c11499a',
      senderOpenId: 'ou_5286fddcfd0a6b4fcd17a1bd0c11499a',
      bodyMarkdown: 'Working...',
      toolSteps: ['`read_file`: index.ts'],
      queueCount: 2,
    });
    expect(runningCard.schema).toBe('2.0');
    expect(runningCard.header).toBeUndefined();

    const doneCard = buildStreamingCard({
      status: 'done',
      botId: 'b1',
      bindingId: 'bind1',
      conversationId: '12345678-1234-1234-1234-1234567890ab',
      senderName: 'Alice',
      bodyMarkdown: '搞定了，已经修好。',
    });
    expect(doneCard.header).toBeUndefined();
    const doneBody = (doneCard.body as { elements: unknown[] }).elements;
    expect(doneBody).toHaveLength(1);

    const qCard = buildQuestionCard({
      questionId: 'ask_1',
      botId: 'b1',
      conversationId: '12345678-1234-1234-1234-1234567890ab',
      conversationTitle: '飞书插件开发会话',
      initiatorName: 'Alice',
      questions: [
        { question: '选哪个数据库？', options: ['SQLite', 'Postgres'], is_multi_select: false },
      ],
    });
    expect(qCard.schema).toBe('2.0');
  });
});

describe('IPC Server & Hook Cooperative Interrupt', () => {
  it('routes hook.preToolUse and hook.preInvocation over Unix socket and enforces interrupt', async () => {
    const sockPath = path.join(tmpDir, 'test.sock');
    const controller = new DaemonController(db);
    const server = new IpcServer(async (method, params) => {
      if (method === 'hook.preToolUse') {
        return controller.handleHookPreToolUse(
          params as { conversationId: string; toolCall?: { name?: string } },
        );
      }
      if (method === 'hook.preInvocation') {
        return controller.handleHookInvocation(params as { conversationId: string });
      }
      return { ok: true };
    }, sockPath);

    await server.start();
    try {
      // No active interrupt -> allow
      const allowRes = await callDaemonIpc<{ decision: string }>(
        'hook.preToolUse',
        { conversationId: 'conv-ipc-1', toolCall: { name: 'run_command' } },
        { socketPath: sockPath },
      );
      expect(allowRes.decision).toBe('allow');

      // Trigger interrupt -> PreToolUse denies, PreInvocation terminates
      await controller.triggerInterrupt('conv-ipc-1', 'Admin');

      const denyRes = await callDaemonIpc<{ decision: string }>(
        'hook.preToolUse',
        { conversationId: 'conv-ipc-1', toolCall: { name: 'run_command' } },
        { socketPath: sockPath },
      );
      expect(denyRes.decision).toBe('deny');

      const termRes = await callDaemonIpc<{ terminationBehavior: string }>(
        'hook.preInvocation',
        { conversationId: 'conv-ipc-1' },
        { socketPath: sockPath },
      );
      expect(termRes.terminationBehavior).toBe('terminate');
    } finally {
      await server.stop();
    }
  });
});

describe('Feishu One-Click QR Registration', () => {
  it('generates inline SVG QR code on begin and parses pending/completed poll states', async () => {
    const mockFetch: typeof fetch = (async (_url, init) => {
      const body = String(init?.body || '');
      if (body.includes('action=begin')) {
        return new Response(
          JSON.stringify({
            device_code: 'dev_123',
            user_code: 'ABCD-1234',
            verification_uri: 'https://open.feishu.cn/page/launcher',
            verification_uri_complete: 'https://open.feishu.cn/page/launcher?user_code=ABCD-1234',
            expires_in: 600,
            interval: 5,
          }),
          { status: 200 },
        );
      }
      if (body.includes('device_code=dev_pending')) {
        return new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 400 });
      }
      return new Response(
        JSON.stringify({
          client_id: 'cli_auto_999',
          client_secret: 'sec_auto_999',
          user_info: { open_id: 'ou_creator_1', tenant_brand: 'feishu' },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const begin = await beginFeishuQrRegistration('feishu', mockFetch);
    expect(begin.deviceCode).toBe('dev_123');
    expect(begin.userCode).toBe('ABCD-1234');
    expect(begin.qrSvg).toContain('<svg');

    const pending = await pollFeishuQrRegistration('dev_pending', 'feishu', mockFetch);
    expect(pending.status).toBe('pending');

    const done = await pollFeishuQrRegistration('dev_123', 'feishu', mockFetch);
    expect(done.status).toBe('completed');
    expect(done.clientId).toBe('cli_auto_999');
    expect(done.clientSecret).toBe('sec_auto_999');
    expect(done.userOpenId).toBe('ou_creator_1');
  });
});

describe('Model Inheritance for Mounted Conversations', () => {
  it('does not override the mounted conversation model when dispatching messages', async () => {
    const sentCalls: Array<{ conversationId: string; model?: string; content: string }> = [];
    const fakeAgy = {
      sendMessageAsUser: async (opts: { conversationId: string; model?: string; content: string }) => {
        sentCalls.push(opts);
      },
      getConversationTitle: async () => 'Mounted Pro Session',
    } as unknown as import('../src/daemon/agentapi.js').AntigravityClient;

    const bot = db.createBot({ name: 'Dev Bot', appId: 'cli_model_test', defaultModel: 'flash' });
    const bind = db.upsertBinding({
      botId: bot.id,
      chatId: 'oc_model_chat',
      conversationId: 'conv-mounted-pro',
    });
    const item = db.enqueueItem({
      conversationId: 'conv-mounted-pro',
      bindingId: bind.id,
      botId: bot.id,
      chatId: 'oc_model_chat',
      messageId: 'om_m1',
      senderOpenId: 'ou_u1',
      senderName: 'Alice',
      content: 'hello',
    });

    const controller = new DaemonController(db, fakeAgy);
    await controller.dispatchNext('conv-mounted-pro', item.id);

    expect(sentCalls).toHaveLength(1);
    expect(sentCalls[0].conversationId).toBe('conv-mounted-pro');
    expect(sentCalls[0].model).toBeUndefined();
  });

  it('builds exact Feishu and Lark Open Platform app homepage URL for a bot appId', () => {
    const feishu = getFeishuConsoleUrls('cli_abc123', 'feishu');
    expect(feishu.appHome).toBe('https://open.feishu.cn/app/cli_abc123');

    const lark = getFeishuConsoleUrls('cli_xyz789', 'lark');
    expect(lark.appHome).toBe('https://open.larksuite.com/app/cli_xyz789');
  });
});
