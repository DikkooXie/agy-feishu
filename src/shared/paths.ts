import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface AgyFeishuPaths {
  dataDir: string;
  dbPath: string;
  socketPath: string;
  mediaDir: string;
  secretsFilePath: string;
  logsDir: string;
  antigravityAppDataDir: string;
}

export function getPaths(): AgyFeishuPaths {
  const home = os.homedir();
  const antigravityAppDataDir =
    process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(home, '.gemini', 'antigravity');
  const dataDir =
    process.env.AGY_FEISHU_DATA_DIR || path.join(antigravityAppDataDir, 'agy-feishu');

  return {
    dataDir,
    dbPath: path.join(dataDir, 'state.db'),
    socketPath: path.join(dataDir, 'daemon.sock'),
    mediaDir: path.join(dataDir, 'media'),
    secretsFilePath: path.join(dataDir, 'secrets.json'),
    logsDir: path.join(dataDir, 'logs'),
    antigravityAppDataDir,
  };
}

export function ensureDataDirs(paths: AgyFeishuPaths = getPaths()): AgyFeishuPaths {
  for (const dir of [paths.dataDir, paths.mediaDir, paths.logsDir]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }
  try {
    fs.chmodSync(paths.dataDir, 0o700);
  } catch {
    // Ignore on platforms where chmod is unsupported
  }
  return paths;
}

export function getTranscriptPaths(conversationId: string): {
  brainDir: string;
  scratchDir: string;
  transcriptPath: string;
  transcriptFullPath: string;
} {
  const { antigravityAppDataDir } = getPaths();
  const brainDir = path.join(antigravityAppDataDir, 'brain', conversationId);
  const logsDir = path.join(brainDir, '.system_generated', 'logs');
  return {
    brainDir,
    scratchDir: path.join(brainDir, 'scratch'),
    transcriptPath: path.join(logsDir, 'transcript.jsonl'),
    transcriptFullPath: path.join(logsDir, 'transcript_full.jsonl'),
  };
}

export function findAgentApiBinary(): string {
  const envBin = process.env.AGY_FEISHU_AGENTAPI_BIN;
  if (envBin && fs.existsSync(envBin)) {
    return envBin;
  }
  const { antigravityAppDataDir } = getPaths();
  const candidate = path.join(antigravityAppDataDir, 'bin', 'agentapi');
  if (fs.existsSync(candidate)) {
    return candidate;
  }
  return 'agentapi';
}
