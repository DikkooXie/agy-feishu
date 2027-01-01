import type { QuestionAnswer, QuestionSpec } from '../shared/types.js';

const MAX_MARKDOWN_CHARS = 18_000;

export function truncateMarkdown(md: string): { text: string; truncated: boolean } {
  if (md.length <= MAX_MARKDOWN_CHARS) {
    return { text: md, truncated: false };
  }
  return {
    text: `${md.slice(0, MAX_MARKDOWN_CHARS)}\n\n---\n> ⚠️ 回复内容较长，卡片已截断，完整内容已作为 \`.md\` 附件发送。`,
    truncated: true,
  };
}

function formatFeishuUserLabel(name?: string | null, openId?: string | null): string {
  if (name && !name.startsWith('ou_')) {
    return name;
  }
  if (openId && openId.startsWith('ou_')) {
    return `<at id=${openId}></at>`;
  }
  return name || '成员';
}

export interface StreamingCardOptions {
  status: 'running' | 'done' | 'interrupted' | 'error';
  botId: string;
  bindingId: string;
  conversationId: string;
  conversationTitle?: string;
  senderName: string;
  senderOpenId?: string | null;
  bodyMarkdown: string;
  toolSteps?: string[];
  queueCount?: number;
  note?: string;
}

export function buildStreamingCard(opts: StreamingCardOptions): Record<string, unknown> {
  const { text } = truncateMarkdown(
    opts.bodyMarkdown || (opts.status === 'running' ? '_思考中…_' : '_（无文本回复）_'),
  );

  const elements: Record<string, unknown>[] = [];

  if (opts.status === 'running') {
    const latestTool =
      opts.toolSteps && opts.toolSteps.length > 0
        ? opts.toolSteps[opts.toolSteps.length - 1]
        : null;
    const statusLine = latestTool
      ? `⚙️ 正在执行：${latestTool}`
      : '⏳ 思考中…';
    const queueSuffix =
      typeof opts.queueCount === 'number' && opts.queueCount > 0
        ? ` · 排队 ${opts.queueCount}`
        : '';
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>${statusLine}${queueSuffix}</font>`,
    });
  }

  elements.push({
    tag: 'markdown',
    content: text,
  });

  if (opts.toolSteps && opts.toolSteps.length > 0) {
    const recentSteps = opts.toolSteps.slice(-12).map((s) => `- ${s}`).join('\n');
    elements.push({
      tag: 'collapsible_panel',
      expanded: false,
      header: {
        title: {
          tag: 'plain_text',
          content: `执行过程（${opts.toolSteps.length} 步）`,
        },
      },
      border: { color: 'grey' },
      elements: [
        {
          tag: 'markdown',
          content: recentSteps,
        },
      ],
    });
  }

  if (opts.note) {
    const prefix = opts.status === 'error' ? '❌ ' : opts.status === 'interrupted' ? '🛑 ' : '';
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>${prefix}${opts.note}</font>`,
    });
  }

  if (opts.status === 'running') {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '打断当前' },
              type: 'default',
              size: 'small',
              value: {
                action: 'interrupt',
                botId: opts.botId,
                bindingId: opts.bindingId,
                conversationId: opts.conversationId,
              },
            },
          ],
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '终止并清空' },
              type: 'danger',
              size: 'small',
              value: {
                action: 'abort_and_clear',
                botId: opts.botId,
                bindingId: opts.bindingId,
                conversationId: opts.conversationId,
              },
            },
          ],
        },
      ],
    });
  }

  return {
    schema: '2.0',
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    body: {
      elements,
    },
  };
}

export function buildQueuedCard(opts: {
  botId: string;
  bindingId: string;
  conversationId: string;
  conversationTitle?: string;
  queueItemId: string;
  senderName: string;
  senderOpenId?: string | null;
  position: number;
  preview: string;
}): Record<string, unknown> {
  const userLabel = formatFeishuUserLabel(opts.senderName, opts.senderOpenId);
  const convLabel = opts.conversationTitle?.trim() || '当前会话';
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: 'wathet',
      title: { tag: 'plain_text', content: `⏳ 已加入排队（第 ${opts.position} 位）` },
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: `${userLabel} 的消息已进入「${convLabel}」的串行队列，当前任务完成后会自动执行。\n\n> ${opts.preview.slice(0, 180)}`,
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '❌ 取消我的排队' },
          type: 'default',
          value: {
            action: 'cancel_queue_item',
            botId: opts.botId,
            bindingId: opts.bindingId,
            conversationId: opts.conversationId,
            queueItemId: opts.queueItemId,
          },
        },
      ],
    },
  };
}

export function buildQuestionCard(opts: {
  questionId: string;
  botId: string;
  conversationId: string;
  conversationTitle?: string;
  initiatorName: string | null;
  initiatorOpenId?: string | null;
  questions: QuestionSpec[];
  answered?: {
    byName: string;
    byOpenId?: string | null;
    answers: QuestionAnswer[];
  };
}): Record<string, unknown> {
  const convLabel = opts.conversationTitle?.trim() || '当前会话';
  if (opts.answered) {
    const summaryLines = opts.answered.answers.map((a, idx) => {
      const chosen = [...a.selected, ...(a.customText ? [`自定义：${a.customText}`] : [])].join('、');
      return `**Q${idx + 1}. ${a.question}**\n> 已选择：${chosen || '（空）'}`;
    });
    const answererLabel = formatFeishuUserLabel(opts.answered.byName, opts.answered.byOpenId);

    return {
      schema: '2.0',
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        template: 'green',
        title: { tag: 'plain_text', content: '✅ 问题已作答' },
      },
      body: {
        elements: [
          {
            tag: 'markdown',
            content: summaryLines.join('\n\n'),
          },
          { tag: 'hr' },
          {
            tag: 'markdown',
            content: `<font color='grey'>回答者：${answererLabel} · 会话：${convLabel}</font>`,
          },
        ],
      },
    };
  }

  const formElements: Record<string, unknown>[] = [];
  opts.questions.forEach((q, idx) => {
    formElements.push({
      tag: 'markdown',
      content: `**Q${idx + 1}. ${q.question}**${q.is_multi_select ? ' _（可多选）_' : ' _（单选）_'}`,
    });

    const selectOptions = q.options.map((opt) => ({
      text: { tag: 'plain_text', content: opt },
      value: opt,
    }));

    formElements.push({
      tag: q.is_multi_select ? 'multi_select_static' : 'select_static',
      name: `q_${idx}`,
      placeholder: {
        tag: 'plain_text',
        content: q.is_multi_select ? '请选择一个或多个选项' : '请选择一个选项',
      },
      options: selectOptions,
      width: 'fill',
    });

    formElements.push({
      tag: 'input',
      name: `q_${idx}_custom`,
      placeholder: { tag: 'plain_text', content: '可选：补充自定义说明（Other）' },
      width: 'fill',
    });
  });

  formElements.push({
    tag: 'button',
    name: 'submit_btn',
    text: { tag: 'plain_text', content: '提交选择' },
    type: 'primary',
    form_action_type: 'submit',
    value: {
      action: 'submit_question',
      questionId: opts.questionId,
      botId: opts.botId,
      conversationId: opts.conversationId,
    },
  });

  const initiatorLabel =
    opts.initiatorName || opts.initiatorOpenId
      ? formatFeishuUserLabel(opts.initiatorName, opts.initiatorOpenId)
      : null;
  const permHint = initiatorLabel
    ? `仅任务发起人（${initiatorLabel}）、Admin 或 Owner 可提交作答。`
    : '仅 Admin 或 Owner 可提交作答。';

  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: 'indigo',
      title: { tag: 'plain_text', content: '❓ Antigravity 需要你确认以下问题' },
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: `<font color='grey'>${permHint}</font>`,
        },
        {
          tag: 'form',
          name: `ask_form_${opts.questionId}`,
          elements: formElements,
        },
      ],
    },
  };
}

export function buildDesktopSyncCard(opts: {
  conversationId: string;
  conversationTitle?: string;
  userPrompt: string;
  assistantReply: string;
}): Record<string, unknown> {
  const { text } = truncateMarkdown(opts.assistantReply || '_（无文本输出）_');
  const promptPreview =
    opts.userPrompt.length > 300 ? `${opts.userPrompt.slice(0, 300)}…` : opts.userPrompt;

  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: `<font color='grey'>💻 桌面端对话同步</font>\n> ${promptPreview.replace(/\n/g, '\n> ')}`,
        },
        {
          tag: 'markdown',
          content: text,
        },
      ],
    },
  };
}

export function buildNoticeCard(opts: {
  title: string;
  markdown: string;
  template?: 'blue' | 'green' | 'orange' | 'red' | 'grey';
}): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: `**${opts.title}**\n\n${opts.markdown}`,
        },
      ],
    },
  };
}

export function buildRoutePickerCard(opts: {
  routeId: string;
  botId: string;
  chatId: string;
  preview: string;
  candidates: Array<{ bindingId: string; title: string; isThread: boolean }>;
  resolvedLabel?: string;
}): Record<string, unknown> {
  if (opts.resolvedLabel) {
    return {
      schema: '2.0',
      config: { wide_screen_mode: true, update_multi: true },
      body: {
        elements: [
          {
            tag: 'markdown',
            content: `<font color='grey'>已路由至：${opts.resolvedLabel}</font>`,
          },
        ],
      },
    };
  }

  const buttons: Record<string, unknown>[] = opts.candidates.slice(0, 6).map((c) => ({
    tag: 'column',
    width: 'auto',
    elements: [
      {
        tag: 'button',
        text: { tag: 'plain_text', content: `${c.isThread ? '话题 · ' : ''}${c.title.slice(0, 18)}` },
        type: 'default',
        size: 'small',
        value: {
          action: 'pick_route_binding',
          routeId: opts.routeId,
          botId: opts.botId,
          bindingId: c.bindingId,
        },
      },
    ],
  }));

  buttons.push({
    tag: 'column',
    width: 'auto',
    elements: [
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '+ 新开分支话题' },
        type: 'primary',
        size: 'small',
        value: {
          action: 'pick_route_new_branch',
          routeId: opts.routeId,
          botId: opts.botId,
          chatId: opts.chatId,
        },
      },
    ],
  });

  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: `**当前群有多个活跃会话，请选择要发往的目标：**\n> ${opts.preview.slice(0, 120)}`,
        },
        {
          tag: 'column_set',
          flex_mode: 'none',
          columns: buttons,
        },
      ],
    },
  };
}

export function buildSessionListCard(opts: {
  botId: string;
  chatId: string;
  threadId: string | null;
  canManage: boolean;
  routingMode: 'router' | 'pinned';
  sessions: Array<{
    id: string;
    title: string;
    runState: string;
    boundLabel?: string;
  }>;
}): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      content: `**Antigravity 活跃会话（${opts.sessions.length}）** · <font color='grey'>当前路由：${opts.routingMode === 'router' ? '智能多会话路由' : '固定主会话'}</font>`,
    },
  ];

  if (opts.sessions.length === 0) {
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>暂无未归档会话，可点击下方「+ 新建分支会话」开始。</font>`,
    });
  } else {
    for (const s of opts.sessions.slice(0, 10)) {
      const stateTag = s.runState === 'RUN_STATE_RUNNING' ? ' · 运行中' : '';
      const boundTag = s.boundLabel ? ` · ${s.boundLabel}` : '';
      const cols: Record<string, unknown>[] = [
        {
          tag: 'column',
          width: 'weighted',
          weight: 5,
          elements: [
            {
              tag: 'markdown',
              content: `**${s.title.slice(0, 32)}**\n<font color='grey'>${s.id.slice(0, 8)}${stateTag}${boundTag}</font>`,
            },
          ],
        },
      ];

      if (opts.canManage) {
        cols.push(
          {
            tag: 'column',
            width: 'auto',
            elements: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: '切换至此' },
                type: 'default',
                size: 'small',
                value: {
                  action: 'session_switch',
                  botId: opts.botId,
                  chatId: opts.chatId,
                  threadId: opts.threadId || '',
                  conversationId: s.id,
                  title: s.title,
                },
              },
            ],
          },
          {
            tag: 'column',
            width: 'auto',
            elements: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: '归档' },
                type: 'danger',
                size: 'small',
                value: {
                  action: 'session_archive',
                  botId: opts.botId,
                  chatId: opts.chatId,
                  threadId: opts.threadId || '',
                  conversationId: s.id,
                  title: s.title,
                },
              },
            ],
          },
        );
      }

      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        columns: cols,
      });
    }
  }

  const footerCols: Record<string, unknown>[] = [
    {
      tag: 'column',
      width: 'auto',
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '刷新列表' },
          type: 'default',
          size: 'small',
          value: {
            action: 'session_list_refresh',
            botId: opts.botId,
            chatId: opts.chatId,
            threadId: opts.threadId || '',
          },
        },
      ],
    },
  ];

  if (opts.canManage) {
    footerCols.push({
      tag: 'column',
      width: 'auto',
      elements: [
        {
          tag: 'button',
          text: {
            tag: 'plain_text',
            content: opts.routingMode === 'router' ? '切为固定主会话' : '切为智能多会话路由',
          },
          type: 'default',
          size: 'small',
          value: {
            action: 'toggle_routing_mode',
            botId: opts.botId,
            chatId: opts.chatId,
            threadId: opts.threadId || '',
          },
        },
      ],
    });
  }

  elements.push({ tag: 'hr' });
  elements.push({
    tag: 'column_set',
    flex_mode: 'none',
    columns: footerCols,
  });

  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    body: { elements },
  };
}

export function buildQuickMenuCard(opts: {
  botId: string;
  chatId: string;
  threadId: string | null;
  routingMode: 'router' | 'pinned';
  canManage: boolean;
}): Record<string, unknown> {
  const cols: Record<string, unknown>[] = [
    {
      tag: 'column',
      width: 'auto',
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '会话列表与归档' },
          type: 'primary',
          size: 'small',
          value: {
            action: 'session_list_refresh',
            botId: opts.botId,
            chatId: opts.chatId,
            threadId: opts.threadId || '',
          },
        },
      ],
    },
  ];

  if (opts.canManage) {
    cols.push({
      tag: 'column',
      width: 'auto',
      elements: [
        {
          tag: 'button',
          text: {
            tag: 'plain_text',
            content: opts.routingMode === 'router' ? '切为固定主会话' : '切为智能路由',
          },
          type: 'default',
          size: 'small',
          value: {
            action: 'toggle_routing_mode',
            botId: opts.botId,
            chatId: opts.chatId,
            threadId: opts.threadId || '',
          },
        },
      ],
    });
  }

  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: [
            '**快捷操作** · 输入 `/` 可随时唤出飞书命令提示菜单',
            `<font color='grey'>当前群模式：${opts.routingMode === 'router' ? '智能多会话路由（自动匹配/开分支话题）' : '固定主会话'} · 常用：/list · /new · /archive · /stop · /clear</font>`,
          ].join('\n'),
        },
        {
          tag: 'column_set',
          flex_mode: 'none',
          columns: cols,
        },
      ],
    },
  };
}
