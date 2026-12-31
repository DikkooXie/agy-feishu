import fs from 'node:fs';
import { callDaemonIpc } from '../shared/ipc.js';
import { getPaths } from '../shared/paths.js';

interface HookStdinPayload {
  conversationId?: string;
  rootConversationId?: string;
  hookEventName?: string;
  transcriptPath?: string;
  terminationReason?: string;
  error?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function writeOut(obj: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function main(): Promise<void> {
  const mode = process.argv[2] || '';
  const { socketPath } = getPaths();

  // Fast-path fail-open if sidecar daemon is not running
  if (!fs.existsSync(socketPath)) {
    writeOut(mode === 'pre-tool' || mode === 'pre-tool-ask' ? { decision: 'allow' } : {});
    return;
  }

  let payload: HookStdinPayload = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) {
      payload = JSON.parse(raw) as HookStdinPayload;
    }
  } catch {
    writeOut(mode === 'pre-tool' || mode === 'pre-tool-ask' ? { decision: 'allow' } : {});
    return;
  }

  const conversationId = payload.conversationId || payload.rootConversationId || '';
  if (!conversationId) {
    writeOut(mode === 'pre-tool' || mode === 'pre-tool-ask' ? { decision: 'allow' } : {});
    return;
  }

  try {
    if (mode === 'pre-tool') {
      // Skip ask_question here because it has its own dedicated long-timeout handler
      if (payload.toolCall?.name === 'ask_question') {
        writeOut({ decision: 'allow' });
        return;
      }
      const res = await callDaemonIpc<Record<string, unknown>>(
        'hook.preToolUse',
        { conversationId, toolCall: payload.toolCall },
        { timeoutMs: 3500 },
      );
      writeOut(res || { decision: 'allow' });
      return;
    }

    if (mode === 'pre-tool-ask') {
      const res = await callDaemonIpc<Record<string, unknown>>(
        'hook.preToolUse',
        { conversationId, toolCall: payload.toolCall },
        { timeoutMs: 255_000 },
      );
      writeOut(res || { decision: 'allow' });
      return;
    }

    if (mode === 'pre-invocation') {
      const res = await callDaemonIpc<Record<string, unknown>>(
        'hook.preInvocation',
        { conversationId },
        { timeoutMs: 3500 },
      );
      writeOut(res || {});
      return;
    }

    if (mode === 'post-invocation') {
      const res = await callDaemonIpc<Record<string, unknown>>(
        'hook.postInvocation',
        { conversationId },
        { timeoutMs: 3500 },
      );
      writeOut(res || {});
      return;
    }

    if (mode === 'stop') {
      const res = await callDaemonIpc<Record<string, unknown>>(
        'hook.stop',
        {
          conversationId,
          transcriptPath: payload.transcriptPath,
          terminationReason: payload.terminationReason,
          error: payload.error,
        },
        { timeoutMs: 12_000 },
      );
      writeOut(res || {});
      return;
    }

    writeOut({});
  } catch {
    // Always fail open cleanly so hooks never break unrelated conversations
    writeOut(mode === 'pre-tool' || mode === 'pre-tool-ask' ? { decision: 'allow' } : {});
  }
}

void main();
