import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type * as lark from '@larksuiteoapi/node-sdk';
import { ensureDataDirs, getTranscriptPaths } from '../shared/paths.js';
import type { AttachmentInfo } from '../shared/types.js';

export async function downloadMessageResource(opts: {
  client: lark.Client;
  conversationId: string;
  messageId: string;
  fileKey: string;
  type: 'image' | 'file';
  fileName?: string;
}): Promise<AttachmentInfo> {
  const { scratchDir } = getTranscriptPaths(opts.conversationId);
  const targetDir = fs.existsSync(path.dirname(scratchDir))
    ? path.join(scratchDir, 'feishu_media')
    : path.join(ensureDataDirs().mediaDir, opts.conversationId);

  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });

  const safeExt =
    opts.type === 'image' ? '.png' : path.extname(opts.fileName || '') || '.bin';
  const baseName = opts.fileName
    ? opts.fileName.replace(/[^\w.\-\u4e00-\u9fa5]/g, '_')
    : `${opts.type}_${crypto.randomBytes(4).toString('hex')}${safeExt}`;
  const localPath = path.join(targetDir, `${Date.now()}_${baseName}`);

  const resp = await opts.client.im.messageResource.get({
    path: {
      message_id: opts.messageId,
      file_key: opts.fileKey,
    },
    params: {
      type: opts.type,
    },
  });

  await resp.writeFile(localPath);

  return {
    type: opts.type,
    fileKey: opts.fileKey,
    fileName: baseName,
    localPath,
  };
}

export async function uploadAndSendLocalFile(opts: {
  client: lark.Client;
  chatId: string;
  threadId?: string | null;
  replyToMessageId?: string | null;
  replyInThread?: boolean;
  filePath: string;
  fileName?: string;
}): Promise<{ messageId?: string; kind: 'image' | 'file' }> {
  if (!fs.existsSync(opts.filePath)) {
    throw new Error(`File not found: ${opts.filePath}`);
  }
  const ext = path.extname(opts.filePath).toLowerCase();
  const isImage = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext);
  const name = opts.fileName || path.basename(opts.filePath);

  if (isImage) {
    const upload = await opts.client.im.image.create({
      data: {
        image_type: 'message',
        image: fs.createReadStream(opts.filePath),
      },
    });
    const imageKey = (upload as { image_key?: string; data?: { image_key?: string } })?.image_key ??
      (upload as { data?: { image_key?: string } })?.data?.image_key;
    if (!imageKey) {
      throw new Error('Failed to upload image to Feishu');
    }

    const content = JSON.stringify({ image_key: imageKey });
    const msgId = await sendRawMessage(opts.client, {
      chatId: opts.chatId,
      replyToMessageId: opts.replyToMessageId,
      replyInThread: opts.replyInThread ?? Boolean(opts.threadId),
      msgType: 'image',
      content,
    });
    return { messageId: msgId, kind: 'image' };
  }

  const fileTypeMap: Record<string, 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream'> = {
    '.opus': 'opus',
    '.mp4': 'mp4',
    '.pdf': 'pdf',
    '.doc': 'doc',
    '.docx': 'doc',
    '.xls': 'xls',
    '.xlsx': 'xls',
    '.ppt': 'ppt',
    '.pptx': 'ppt',
  };

  const upload = await opts.client.im.file.create({
    data: {
      file_type: fileTypeMap[ext] || 'stream',
      file_name: name,
      file: fs.createReadStream(opts.filePath),
    },
  });
  const fileKey = (upload as { file_key?: string; data?: { file_key?: string } })?.file_key ??
    (upload as { data?: { file_key?: string } })?.data?.file_key;
  if (!fileKey) {
    throw new Error('Failed to upload file to Feishu');
  }

  const content = JSON.stringify({ file_key: fileKey });
  const msgId = await sendRawMessage(opts.client, {
    chatId: opts.chatId,
    replyToMessageId: opts.replyToMessageId,
    replyInThread: opts.replyInThread ?? Boolean(opts.threadId),
    msgType: 'file',
    content,
  });
  return { messageId: msgId, kind: 'file' };
}

async function sendRawMessage(
  client: lark.Client,
  opts: {
    chatId: string;
    replyToMessageId?: string | null;
    replyInThread?: boolean;
    msgType: string;
    content: string;
  },
): Promise<string | undefined> {
  if (opts.replyToMessageId) {
    const res = await client.im.message.reply({
      path: { message_id: opts.replyToMessageId },
      data: {
        msg_type: opts.msgType,
        content: opts.content,
        reply_in_thread: opts.replyInThread,
      },
    });
    return res.data?.message_id;
  }
  const res = await client.im.message.create({
    params: { receive_id_type: 'chat_id' },
    data: {
      receive_id: opts.chatId,
      msg_type: opts.msgType,
      content: opts.content,
    },
  });
  return res.data?.message_id;
}
