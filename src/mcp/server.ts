// OpenSee MCP stdio server. Launched by OpenCode as `electron.exe mcp-server.cjs` with
// ELECTRON_RUN_AS_NODE=1 (or any Node). Exposes the OpenSee tools and forwards every tools/call
// to the OpenSee desktop app's localhost bridge (URL + bearer token from env, or bridge.json).
import fs from 'node:fs';
import path from 'node:path';
import { TOOL_DEFS } from '../shared/tools';
import type { McpContent, McpToolResult } from '../shared/types';

const VERSION = '1.0.0';
const DEFAULT_PROTOCOL = '2025-06-18';

function writeMessage(msg: unknown): void {
  try {
    process.stdout.write(JSON.stringify(msg) + '\n');
  } catch {
    /* stdout closed */
  }
}

function reply(id: unknown, result: unknown): void {
  writeMessage({ jsonrpc: '2.0', id, result });
}

function replyError(id: unknown, code: number, message: string): void {
  writeMessage({ jsonrpc: '2.0', id, error: { code, message } });
}

interface BridgeTarget {
  url: string;
  token: string;
}

function bridgeTarget(): BridgeTarget | null {
  const envUrl = process.env.OPENSEE_BRIDGE_URL;
  const envToken = process.env.OPENSEE_BRIDGE_TOKEN;
  if (envUrl && envToken) return { url: envUrl, token: envToken };
  const candidates: string[] = [];
  if (process.env.OPENSEE_BRIDGE_FILE) candidates.push(process.env.OPENSEE_BRIDGE_FILE);
  const appdata =
    process.env.APPDATA || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Roaming') : '');
  if (appdata) candidates.push(path.join(appdata, 'openSee', 'bridge.json'));
  for (const file of candidates) {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (j && typeof j.url === 'string' && typeof j.token === 'string') return { url: j.url, token: j.token };
    } catch {
      /* try next */
    }
  }
  return null;
}

function errorResult(text: string): McpToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

async function callBridge(name: string, args: unknown): Promise<McpToolResult> {
  const target = bridgeTarget();
  if (!target) {
    return errorResult(
      'Error: OpenSee is not running or its bridge is unavailable. Tell the user OpenSee needs to stay open, or finish the task as blocked.',
    );
  }
  try {
    const res = await fetch(`${target.url}/tool`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${target.token}`,
      },
      body: JSON.stringify({ name, arguments: args && typeof args === 'object' ? args : {} }),
      signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 200);
      } catch {
        /* ignore */
      }
      return errorResult(`Error: OpenSee bridge returned HTTP ${res.status}${detail ? ` (${detail})` : ''}.`);
    }
    const j: any = await res.json();
    const content: McpContent[] = Array.isArray(j?.content)
      ? j.content.filter(
          (c: any) =>
            c &&
            ((c.type === 'text' && typeof c.text === 'string') ||
              (c.type === 'image' && typeof c.data === 'string' && typeof c.mimeType === 'string')),
        )
      : [{ type: 'text', text: typeof j?.text === 'string' ? j.text : 'No result.' }];
    if (!content.length) content.push({ type: 'text', text: '' });
    const out: McpToolResult = { content };
    if (j?.isError) out.isError = true;
    return out;
  } catch (e) {
    const msg = (e as Error)?.message || String(e);
    const timedOut = (e as { name?: string })?.name === 'TimeoutError';
    return errorResult(
      timedOut
        ? 'Error: the OpenSee bridge timed out. The app may be busy or closed; finish the task as blocked if it keeps failing.'
        : `Error: could not reach OpenSee (${msg}). The app may have been closed.`,
    );
  }
}

async function handleRequest(msg: any): Promise<void> {
  const hasId = msg.id !== undefined && msg.id !== null;
  const id = msg.id;
  const method = typeof msg.method === 'string' ? msg.method : '';
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  // Notifications never get a response.
  if (method.startsWith('notifications/')) return;
  if (!hasId) return;

  try {
    switch (method) {
      case 'initialize': {
        const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        reply(id, {
          protocolVersion: requested || DEFAULT_PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'opensee', version: VERSION },
          instructions:
            'OpenSee desktop control tools: look at the screen, click, drag, scroll, type, press keys, open apps/URLs, wait, ask the user, finish.',
        });
        return;
      }
      case 'ping':
        reply(id, {});
        return;
      case 'tools/list':
        reply(id, {
          tools: TOOL_DEFS.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        });
        return;
      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : '';
        if (!name) {
          reply(id, errorResult('Error: missing tool name.'));
          return;
        }
        const result = await callBridge(name, params.arguments);
        reply(id, result);
        return;
      }
      case 'resources/list':
        reply(id, { resources: [] });
        return;
      case 'resources/templates/list':
        reply(id, { resourceTemplates: [] });
        return;
      case 'prompts/list':
        reply(id, { prompts: [] });
        return;
      default:
        replyError(id, -32601, `Method not found: ${method}`);
    }
  } catch (e) {
    replyError(id, -32603, (e as Error)?.message || 'Internal error');
  }
}

// ---- stdio framing: newline-delimited JSON (MCP stdio), with Content-Length fallback ----

let buf: Buffer = Buffer.alloc(0);
let started = false;

function consume(): void {
  while (true) {
    // Skip leading whitespace between messages.
    let skip = 0;
    while (skip < buf.length && (buf[skip] === 0x0a || buf[skip] === 0x0d || buf[skip] === 0x20 || buf[skip] === 0x09)) {
      skip++;
    }
    if (skip) buf = buf.subarray(skip);
    if (!buf.length) return;

    const head = buf.subarray(0, Math.min(buf.length, 32)).toString('latin1').toLowerCase();
    if (head.startsWith('content-length:')) {
      const sep = buf.indexOf('\r\n\r\n');
      if (sep < 0) return;
      const headerText = buf.subarray(0, sep).toString('latin1');
      const m = /content-length:\s*(\d+)/i.exec(headerText);
      if (!m) {
        buf = buf.subarray(sep + 4);
        continue;
      }
      const len = parseInt(m[1], 10);
      const start = sep + 4;
      if (buf.length < start + len) return;
      const body = buf.subarray(start, start + len).toString('utf8');
      buf = buf.subarray(start + len);
      dispatch(body);
      continue;
    }

    const nl = buf.indexOf(0x0a);
    if (nl < 0) {
      // Guard against unbounded line without a newline.
      if (buf.length > 64 * 1024 * 1024) buf = Buffer.alloc(0);
      return;
    }
    const line = buf.subarray(0, nl).toString('utf8').trim();
    buf = buf.subarray(nl + 1);
    if (!line) continue;
    dispatch(line);
  }
}

function dispatch(text: string): void {
  let msg: any;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object') return;
  if (Array.isArray(msg)) {
    for (const m of msg) void handleRequest(m);
    return;
  }
  void handleRequest(msg);
}

process.stdin.on('data', (chunk: Buffer) => {
  if (!started) started = true;
  buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
  consume();
});
process.stdin.on('end', () => {
  // Let in-flight requests finish briefly, then exit.
  setTimeout(() => process.exit(0), 50).unref?.();
});
process.stdin.on('error', () => {
  /* ignore */
});
process.stdout.on('error', () => {
  /* EPIPE when parent exits */
});
process.on('uncaughtException', () => {
  /* never crash the MCP pipe */
});
process.on('unhandledRejection', () => {
  /* ditto */
});
