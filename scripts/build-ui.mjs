import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');

const result = await esbuild.build({
  entryPoints: [path.join(root, 'ui/console.ts')],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  write: false,
});

const jsCode = result.outputFiles[0].text;
const template = fs.readFileSync(path.join(root, 'ui/template.html'), 'utf8');
const html = template.replace('/*__INLINE_SCRIPT__*/', () => jsCode);

const outDir = path.join(root, 'dist/ui');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'console.html'), html, 'utf8');
console.log(`Built dist/ui/console.html (${Buffer.byteLength(html)} bytes)`);
