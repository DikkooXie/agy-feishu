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
  const statusMap = {
    running: { title: '🟡 Antigravity 执行中…', template: 'blue' },
    done: { title: '✅ Antigravity 已完成', template: 'green' },
    interrupted: { title: '🛑 任务已中止', template: 'orange' },
    error: { title: '❌ 执行异常', template: 'red' },
  } as const;

  const meta = statusMap[opts.status];
  const { text } = truncateMarkdown(opts.bodyMarkdown || (opts.status === 'running' ? '_正在思考与分析中…_' : '_（无文本回复）_'));

  const elements: Record<string, unknown>[] = [];

  if (opts.toolSteps && opts.toolSteps.length > 0) {
    const recentSteps = opts.toolSteps.slice(-12).map((s) => `- ${s}`).join('\n');
    elements.push({
      tag: 'collapsible_panel',
      expanded: opts.status === 'running',
      header: {
        title: {
          tag: 'plain_text',
          content: `⚙️ 执行步骤（${opts.toolSteps.length} 步）`,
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

  elements.push({
    tag: 'markdown',
    content: text,
  });

  if (opts.note) {
    elements.push({
      tag: 'markdown',
      content: `> ${opts.note}`,
    });
  }

  const userLabel = formatFeishuUserLabel(opts.senderName, opts.senderOpenId);
  const convLabel = opts.conversationTitle?.trim() || '当前会话';
  const footerParts = [`发起人：${userLabel}`, `会话：${convLabel}`];
  if (typeof opts.queueCount === 'number' && opts.queueCount > 0) {
    footerParts.push(`队列待处理：${opts.queueCount}`);
  }

  elements.push({ tag: 'hr' });
  elements.push({
    tag: 'markdown',
    content: `<font color='grey'>${footerParts.join(' · ')}</font>`,
  });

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
              text: { tag: 'plain_text', content: '🛑 打断当前任务' },
              type: 'default',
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
              text: { tag: 'plain_text', content: '⛔ 终止并清空队列' },
              type: 'danger',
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
    header: {
      template: meta.template,
      title: {
        tag: 'plain_text',
        content: meta.title,
      },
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
    opts.userPrompt.length > 500 ? `${opts.userPrompt.slice(0, 500)}…` : opts.userPrompt;
  const convLabel = opts.conversationTitle?.trim() || '当前会话';

  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: 'purple',
      title: { tag: 'plain_text', content: '💻 桌面端对话同步' },
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: `**桌面端输入：**\n> ${promptPreview.replace(/\n/g, '\n> ')}`,
        },
        { tag: 'hr' },
        {
          tag: 'markdown',
          content: text,
        },
        { tag: 'hr' },
        {
          tag: 'markdown',
          content: `<font color='grey'>会话：${convLabel} · 桌面端双向同步</font>`,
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
    header: {
      template: opts.template || 'blue',
      title: { tag: 'plain_text', content: opts.title },
    },
    body: {
      elements: [{ tag: 'markdown', content: opts.markdown }],
    },
  };
}
