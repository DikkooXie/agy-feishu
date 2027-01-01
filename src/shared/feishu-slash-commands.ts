import type * as lark from '@larksuiteoapi/node-sdk';

export interface SlashCommandSpec {
  command: string;
  descriptionEn: string;
  descriptionZh: string;
}

export const AGY_FEISHU_SLASH_COMMANDS: SlashCommandSpec[] = [
  {
    command: 'list',
    descriptionEn: 'List active Antigravity sessions (switch or archive)',
    descriptionZh: '查看活跃会话列表（支持切换与归档）',
  },
  {
    command: 'new',
    descriptionEn: 'Start a new branch conversation in a dedicated Feishu thread',
    descriptionZh: '开启新的分支会话（自动在话题中隔离）',
  },
  {
    command: 'archive',
    descriptionEn: 'Archive the bound conversation and unbind (Admin/Owner)',
    descriptionZh: '归档当前会话并解绑（管理员）',
  },
  {
    command: 'status',
    descriptionEn: 'Show current group/thread bindings, routing mode, and queue',
    descriptionZh: '查看当前绑定、路由模式与排队状态',
  },
  {
    command: 'stop',
    descriptionEn: 'Interrupt only the currently running turn (Admin/Owner)',
    descriptionZh: '打断当前正在执行的任务（管理员）',
  },
  {
    command: 'clear',
    descriptionEn: 'Abort current turn and clear all queued tasks (Admin/Owner)',
    descriptionZh: '终止当前任务并清空所有排队（管理员）',
  },
  {
    command: 'menu',
    descriptionEn: 'Open quick action menu card',
    descriptionZh: '呼出快捷操作卡片菜单',
  },
];

interface RemoteSlashCommand {
  command_id?: string;
  command?: string;
  description?: {
    default_value?: string;
    i18n?: Record<string, string>;
  };
}

/**
 * Idempotently registers agy-feishu slash commands onto a Feishu/Lark bot via
 * /open-apis/application/v7/app_slash_commands so users get native `/` autocomplete in Feishu.
 */
export async function syncBotSlashCommands(
  client: lark.Client,
): Promise<{ ok: boolean; created: number; updated: number; total: number; error?: string }> {
  try {
    const listResp = (await client.request({
      method: 'GET',
      url: '/open-apis/application/v7/app_slash_commands',
    })) as {
      code?: number;
      msg?: string;
      data?: { items?: RemoteSlashCommand[] };
    };

    if (listResp?.code && listResp.code !== 0) {
      return {
        ok: false,
        created: 0,
        updated: 0,
        total: 0,
        error: listResp.msg || `Feishu error ${listResp.code}`,
      };
    }

    const existingMap = new Map<string, RemoteSlashCommand>();
    for (const item of listResp?.data?.items || []) {
      if (item.command) existingMap.set(item.command, item);
    }

    let created = 0;
    let updated = 0;

    for (const spec of AGY_FEISHU_SLASH_COMMANDS) {
      const existing = existingMap.get(spec.command);
      const body = {
        command: spec.command,
        description: {
          default_value: spec.descriptionZh,
          i18n: {
            zh_cn: spec.descriptionZh,
            en_us: spec.descriptionEn,
          },
        },
      };

      if (!existing) {
        await client.request({
          method: 'POST',
          url: '/open-apis/application/v7/app_slash_commands',
          data: body,
        });
        created++;
      } else if (
        existing.command_id &&
        existing.description?.default_value !== spec.descriptionZh
      ) {
        await client.request({
          method: 'PATCH',
          url: `/open-apis/application/v7/app_slash_commands/${encodeURIComponent(existing.command_id)}`,
          data: { description: body.description },
        });
        updated++;
      }
    }

    return {
      ok: true,
      created,
      updated,
      total: AGY_FEISHU_SLASH_COMMANDS.length,
    };
  } catch (err) {
    const e = err as { response?: { data?: { msg?: string; code?: number } }; message?: string };
    const msg = e?.response?.data?.msg || e?.message || String(err);
    return { ok: false, created: 0, updated: 0, total: 0, error: msg };
  }
}
