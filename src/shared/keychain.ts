import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { ensureDataDirs, getPaths } from './paths.js';

const KEYCHAIN_SERVICE = 'com.agy-feishu.bot-secret';

function useKeychain(): boolean {
  if (process.env.AGY_FEISHU_SECRET_BACKEND === 'file') {
    return false;
  }
  return process.platform === 'darwin';
}

function readSecretsFile(): Record<string, string> {
  const { secretsFilePath } = ensureDataDirs();
  if (!fs.existsSync(secretsFilePath)) {
    return {};
  }
  try {
    return JSON.parse(fs.readFileSync(secretsFilePath, 'utf8')) as Record<string, string>;
  } catch {
    return {};
  }
}

function writeSecretsFile(data: Record<string, string>): void {
  const { secretsFilePath } = ensureDataDirs();
  const tmpPath = `${secretsFilePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmpPath, secretsFilePath);
  try {
    fs.chmodSync(secretsFilePath, 0o600);
  } catch {
    // ignore
  }
}

export function saveSecret(secretKey: string, secretValue: string): void {
  if (useKeychain()) {
    try {
      execFileSync(
        'security',
        [
          'add-generic-password',
          '-U',
          '-s',
          KEYCHAIN_SERVICE,
          '-a',
          secretKey,
          '-w',
          secretValue,
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
      return;
    } catch {
      // Fallback to 0600 file if keychain is locked or unavailable (e.g. headless CI)
    }
  }
  const map = readSecretsFile();
  map[secretKey] = secretValue;
  writeSecretsFile(map);
}

export function loadSecret(secretKey: string): string | null {
  if (useKeychain()) {
    try {
      const value = execFileSync(
        'security',
        ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', secretKey, '-w'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim();
      if (value) {
        return value;
      }
    } catch {
      // Fall through to file fallback
    }
  }
  const map = readSecretsFile();
  return map[secretKey] ?? null;
}

export function deleteSecret(secretKey: string): void {
  if (useKeychain()) {
    try {
      execFileSync(
        'security',
        ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', secretKey],
        { stdio: 'ignore' },
      );
    } catch {
      // ignore if not found
    }
  }
  const map = readSecretsFile();
  if (secretKey in map) {
    delete map[secretKey];
    writeSecretsFile(map);
  }
}

export function maskSecret(secret: string | null): string {
  if (!secret) return '(not set)';
  if (secret.length <= 8) return '••••••••';
  return `${secret.slice(0, 4)}••••${secret.slice(-4)}`;
}

export function getSecretsBackendInfo(): string {
  const { secretsFilePath } = getPaths();
  return useKeychain() ? `macOS Keychain (fallback: ${secretsFilePath})` : secretsFilePath;
}
