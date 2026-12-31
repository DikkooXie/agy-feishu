import fs from 'node:fs';
import http from 'node:http';
import { ensureDataDirs, getPaths } from './paths.js';

export type IpcHandler = (method: string, params: Record<string, unknown>) => Promise<unknown>;

export class IpcServer {
  private server: http.Server | null = null;
  private socketPath: string;

  constructor(
    private handler: IpcHandler,
    socketPath?: string,
  ) {
    const paths = ensureDataDirs();
    this.socketPath = socketPath || paths.socketPath;
  }

  async start(): Promise<void> {
    if (fs.existsSync(this.socketPath)) {
      try {
        fs.unlinkSync(this.socketPath);
      } catch {
        // ignore
      }
    }

    this.server = http.createServer(async (req, res) => {
      if (req.method !== 'POST' || !req.url?.startsWith('/rpc/')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Not found' }));
        return;
      }

      const method = decodeURIComponent(req.url.slice('/rpc/'.length));
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }

      let params: Record<string, unknown> = {};
      if (chunks.length > 0) {
        try {
          params = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
          return;
        }
      }

      try {
        const result = await this.handler(method, params);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: message }));
      }
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.socketPath, () => {
        try {
          fs.chmodSync(this.socketPath, 0o600);
        } catch {
          // ignore
        }
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
    if (fs.existsSync(this.socketPath)) {
      try {
        fs.unlinkSync(this.socketPath);
      } catch {
        // ignore
      }
    }
  }
}

export async function callDaemonIpc<T = unknown>(
  method: string,
  params: Record<string, unknown> = {},
  options?: { socketPath?: string; timeoutMs?: number },
): Promise<T> {
  const socketPath = options?.socketPath || getPaths().socketPath;
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const body = JSON.stringify(params);

  return new Promise<T>((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: `/rpc/${encodeURIComponent(method)}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const parsed = JSON.parse(text) as { ok: boolean; result?: T; error?: string };
            if (parsed.ok) {
              resolve(parsed.result as T);
            } else {
              reject(new Error(parsed.error || `IPC error (${res.statusCode})`));
            }
          } catch {
            reject(new Error(`Invalid IPC response: ${text.slice(0, 200)}`));
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`IPC timeout after ${timeoutMs}ms calling ${method}`));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

export async function isDaemonReachable(socketPath?: string): Promise<boolean> {
  try {
    await callDaemonIpc('ping', {}, { socketPath, timeoutMs: 1500 });
    return true;
  } catch {
    return false;
  }
}
