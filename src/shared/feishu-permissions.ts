/**
 * Batch permission import JSON for Feishu Open Platform (https://open.feishu.cn/app)
 * Users can copy this directly into "权限管理 -> 批量导入/导出权限".
 */
export const FEISHU_PERMISSIONS_IMPORT_JSON = {
  scopes: {
    tenant: [
      'im:message',
      'im:message:send_as_bot',
      'im:message:update',
      'im:message.group_at_msg:readonly',
      'im:message.p2p_msg:readonly',
      'im:message.reactions:write_only',
      'im:chat:readonly',
      'im:resource',
      'contact:user.base:readonly',
    ],
    user: [],
  },
};

export const FEISHU_EVENTS_REQUIRED = [
  {
    key: 'im.message.receive_v1',
    description: '接收群聊 @ 机器人消息与单聊消息',
  },
  {
    key: 'card.action.trigger',
    description: '接收交互卡片按钮点击（打断、终止清空、问答组件选择）',
  },
];

export const FEISHU_SETUP_STEPS = [
  '1. 打开飞书开放平台 (open.feishu.cn/app) 创建「企业自建应用」，并在「添加应用能力」中开启「机器人」。',
  '2. 在「权限管理」点击「批量导入/导出权限」，粘贴下方的权限 JSON 并确认开通。',
  '3. 在「事件与回调 -> 事件配置」中选择「使用长连接接收事件（推荐）」，无需公网域名。',
  '4. 订阅事件 `im.message.receive_v1`，并在「回调配置」中同样选择长连接、添加回调 `card.action.trigger`。',
  '5. 在「版本管理与发布」中创建并发布一个版本，然后将「凭证与基础信息」中的 App ID 与 App Secret 填入下方表单。',
];

export interface FeishuConsoleUrls {
  home: string;
  baseInfo: string;
  permissions: string;
  events: string;
  versions: string;
}

export function getFeishuConsoleUrls(
  appId?: string | null,
  domain: 'feishu' | 'lark' = 'feishu',
): FeishuConsoleUrls {
  const host = domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
  const home = `${host}/app`;
  if (!appId) {
    return {
      home,
      baseInfo: home,
      permissions: home,
      events: home,
      versions: home,
    };
  }
  const base = `${host}/app/${encodeURIComponent(appId)}`;
  return {
    home,
    baseInfo: `${base}/baseinfo`,
    permissions: `${base}/auth`,
    events: `${base}/event`,
    versions: `${base}/version`,
  };
}
