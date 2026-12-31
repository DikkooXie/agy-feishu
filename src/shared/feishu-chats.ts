import * as lark from '@larksuiteoapi/node-sdk';
import type { FeishuBrand } from './feishu-registration.js';

export interface FeishuChatSummary {
  chatId: string;
  name: string;
  description: string;
  chatMode: string;
  avatar?: string;
}

export interface FeishuThreadSummary {
  threadId: string;
  messageId: string;
  preview: string;
  createTime: string;
}

function makeClient(appId: string, appSecret: string, domain: FeishuBrand): lark.Client {
  return new lark.Client({
    appId,
    appSecret,
    domain: domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu,
    loggerLevel: lark.LoggerLevel.error,
  });
}

export async function listBotFeishuChats(input: {
  appId: string;
  appSecret: string;
  domain: FeishuBrand;
}): Promise<{ ok: boolean; chats: FeishuChatSummary[]; error?: string }> {
  try {
    const client = makeClient(input.appId, input.appSecret, input.domain);
    const chats: FeishuChatSummary[] = [];
    let pageToken: string | undefined;

    for (let page = 0; page < 3; page++) {
      const resp = await client.im.chat.list({
        params: {
          page_size: 100,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      if (resp.code && resp.code !== 0) {
        return { ok: false, chats: [], error: resp.msg || `Feishu error ${resp.code}` };
      }
      const items = resp.data?.items || [];
      for (const item of items) {
        if (!item.chat_id) continue;
        chats.push({
          chatId: item.chat_id,
          name: item.name || `未命名群聊 (${item.chat_id.slice(-6)})`,
          description: item.description || '',
          chatMode: (item as { chat_mode?: string }).chat_mode || 'group',
          avatar: item.avatar || undefined,
        });
      }
      if (!resp.data?.has_more || !resp.data?.page_token) break;
      pageToken = resp.data.page_token;
    }

    return { ok: true, chats };
  } catch (err) {
    return {
      ok: false,
      chats: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function listChatFeishuThreads(input: {
  appId: string;
  appSecret: string;
  domain: FeishuBrand;
  chatId: string;
}): Promise<{ ok: boolean; threads: FeishuThreadSummary[]; error?: string }> {
  try {
    const client = makeClient(input.appId, input.appSecret, input.domain);
    const resp = await client.im.message.list({
      params: {
        container_id_type: 'chat',
        container_id: input.chatId,
        sort_type: 'ByCreateTimeDesc',
        page_size: 30,
      },
    });
    if (resp.code && resp.code !== 0) {
      return { ok: false, threads: [], error: resp.msg || `Feishu error ${resp.code}` };
    }

    const seen = new Set<string>();
    const threads: FeishuThreadSummary[] = [];
    for (const m of resp.data?.items || []) {
      const threadKey = m.thread_id || m.message_id;
      if (!threadKey || seen.has(threadKey)) continue;
      seen.add(threadKey);

      let preview = '';
      try {
        const parsed = JSON.parse(m.body?.content || '{}') as Record<string, unknown>;
        if (typeof parsed.text === 'string') preview = parsed.text;
        else if (typeof parsed.title === 'string') preview = parsed.title;
      } catch {
        preview = m.body?.content || '';
      }
      preview = preview.replace(/@_user_\d+/g, '').replace(/\s+/g, ' ').trim();
      if (!preview) preview = `[${m.msg_type || 'message'}]`;

      const tsMs = Number(m.create_time || 0);
      const createTime = tsMs ? new Date(tsMs).toISOString() : '';

      threads.push({
        threadId: threadKey,
        messageId: m.message_id || threadKey,
        preview: preview.slice(0, 72),
        createTime,
      });
    }

    return { ok: true, threads };
  } catch (err) {
    return {
      ok: false,
      threads: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function createFeishuCollabChat(input: {
  appId: string;
  appSecret: string;
  domain: FeishuBrand;
  name: string;
  description?: string;
  memberOpenIds?: string[];
}): Promise<{ ok: boolean; chat?: FeishuChatSummary; error?: string }> {
  try {
    const client = makeClient(input.appId, input.appSecret, input.domain);
    const resp = await client.im.chat.create({
      params: {
        user_id_type: 'open_id',
        set_bot_manager: true,
      },
      data: {
        name: input.name.trim(),
        description: input.description?.trim() || 'Antigravity 多人协作群（由 agy-feishu 创建）',
        user_id_list: (input.memberOpenIds || []).filter(Boolean),
        chat_mode: 'group',
        chat_type: 'private',
      },
    });
    if (resp.code && resp.code !== 0) {
      return { ok: false, error: resp.msg || `Feishu error ${resp.code}` };
    }
    const chatId = resp.data?.chat_id;
    if (!chatId) {
      return { ok: false, error: '飞书未返回新建群的 chat_id' };
    }
    return {
      ok: true,
      chat: {
        chatId,
        name: resp.data?.name || input.name.trim(),
        description: resp.data?.description || input.description || '',
        chatMode: 'group',
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
