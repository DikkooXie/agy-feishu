import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const pluginsDir = path.join(os.homedir(), '.gemini', 'config', 'plugins');
const targetPath = path.join(pluginsDir, 'agy-feishu');

console.log('Building agy-feishu...');
execSync('pnpm run build', { cwd: repoRoot, stdio: 'inherit' });

fs.mkdirSync(pluginsDir, { recursive: true });

if (fs.existsSync(targetPath)) {
  const stat = fs.lstatSync(targetPath);
  if (stat.isSymbolicLink()) {
    const current = fs.readlinkSync(targetPath);
    if (path.resolve(current) === repoRoot) {
      console.log(`Symlink already installed: ${targetPath} -> ${repoRoot}`);
      process.exit(0);
    }
    fs.unlinkSync(targetPath);
  } else {
    throw new Error(
      `${targetPath} already exists and is not a symlink. Remove or back it up before installing.`,
    );
  }
}

fs.symlinkSync(repoRoot, targetPath, 'dir');
console.log(`Installed plugin symlink: ${targetPath} -> ${repoRoot}`);
