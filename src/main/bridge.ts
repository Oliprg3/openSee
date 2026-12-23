// Localhost HTTP bridge: the MCP stdio server (launched by OpenCode) forwards tools/call here,
// authenticated with a per-session bearer token. The executor is the shared executeTool path.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { McpContent, McpToolResult, ToolExecResult } from '../shared/types';

export type ToolExecutor = (name: string, args: unknown) => Promise<ToolExecResult>;

export interface BridgeInfo {
  url: string;
  token: string;
  pid: number;
  at: number;
}

export function toMcpResult(result: ToolExecResult): McpToolResult {
  const content: McpContent[] = [{ type: 'text', text: result.text || '' }];
  if (result.image?.data) {
    content.push({ type: 'image', data: result.image.data, mimeType: result.image.mime || 'image/jpeg' });
  }
  return result.isError ? { content, isError: true } : { content };
}

function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', (err) => reject(err));
  });
}

export class Bridge {
  private server: http.Server | null = null;
  private info: BridgeInfo | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly execute: ToolExecutor,
  ) {}

  get url(): string {
    return this.info?.url || '';
  }
  get token(): string {
    return this.info?.token || '';
  }

  async start(): Promise<BridgeInfo> {
    if (this.info && this.server) return this.info;
    const token = crypto.randomBytes(24).toString('hex');
    const server = http.createServer((req, res) => {
      void this.handle(req, res, token);
    });
    await new Promise<void>((resolve, reject) => {
      // Bound the listen call: startup must never hang here if the OS stalls it.
      const timer = setTimeout(() => {
        server.removeListener('error', onError);
        try {
          server.close();
        } catch {
          /* ignore */
        }
        reject(new Error('Bridge did not start in time.'));
      }, 5000);
      timer.unref?.();
      const onError = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        clearTimeout(timer);
        server.removeListener('error', onError);
        resolve();
      });
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    this.server = server;
    this.info = { url: `http://127.0.0.1:${port}`, token, pid: process.pid, at: Date.now() };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.info, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch {
      /* MCP server can still use the env vars passed through opencode.json */
    }
    return this.info;
  }

  async stop(): Promise<void> {
    const server = this.server;
    const info = this.info;
    this.server = null;
    this.info = null;
    if (server) {
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
          // Do not wait forever on keep-alive sockets.
          setTimeout(resolve, 600).unref?.();
        } catch {
          resolve();
        }
      });
    }
    try {
      if (info && fs.existsSync(this.file)) {
        const cur = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (cur?.token === info.token) fs.unlinkSync(this.file);
      }
    } catch {
      /* ignore */
    }
  }

  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn);
    this.chain = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse, token: string): Promise<void> {
    const send = (status: number, body: unknown): void => {
      try {
        const text = JSON.stringify(body);
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(text),
          'Cache-Control': 'no-store',
        });
        res.end(text);
      } catch {
        /* connection already closed */
      }
    };
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/health') {
        send(200, { ok: true, app: 'openSee', pid: process.pid });
        return;
      }
      if (req.method !== 'POST' || url.pathname !== '/tool') {
        send(404, { error: 'Not found' });
        return;
      }
      const auth = req.headers.authorization || '';
      if (auth !== `Bearer ${token}`) {
        send(401, { error: 'Unauthorized' });
        return;
      }
      const raw = await readBody(req, 4 * 1024 * 1024);
      let payload: any;
      try {
        payload = JSON.parse(raw);
      } catch {
        send(400, { error: 'Invalid JSON body' });
        return;
      }
      const name = typeof payload?.name === 'string' ? payload.name : '';
      const args = payload?.arguments ?? payload?.args ?? {};
      if (!name) {
        send(400, { error: 'Missing tool name' });
        return;
      }
      const result = await this.serialized(() => this.execute(name, args));
      send(200, toMcpResult(result));
    } catch (e) {
      send(200, toMcpResult({ text: `Error: ${(e as Error)?.message || String(e)}`, isError: true }));
    }
  }
}
