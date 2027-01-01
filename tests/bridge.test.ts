import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import { Bridge, toMcpResult, type ToolExecutor } from '../src/main/bridge';

const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'opensee-bridge-'));
  tmpDirs.push(d);
  return d;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()!();
    } catch {
      /* ignore */
    }
  }
  while (tmpDirs.length) {
    try {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

async function startBridge(exec: ToolExecutor) {
  const file = path.join(tmpDir(), 'bridge.json');
  const bridge = new Bridge(file, exec);
  const info = await bridge.start();
  cleanups.push(() => bridge.stop());
  return { bridge, info, file };
}

function post(url: string, body: string, token?: string) {
  return fetch(`${url}/tool`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body,
  });
}

describe('toMcpResult', () => {
  it('wraps text and optional image data', () => {
    expect(toMcpResult({ text: 'hello' })).toEqual({ content: [{ type: 'text', text: 'hello' }] });
    expect(toMcpResult({ text: 'shot', image: { data: 'AAA', mime: 'image/jpeg' } })).toEqual({
      content: [
        { type: 'text', text: 'shot' },
        { type: 'image', data: 'AAA', mimeType: 'image/jpeg' },
      ],
    });
    expect(toMcpResult({ text: 'oops', isError: true })).toEqual({
      content: [{ type: 'text', text: 'oops' }],
      isError: true,
    });
  });
});

describe('Bridge', () => {
  it('starts on localhost, writes bridge.json, and answers health checks', async () => {
    const { info, file, bridge } = await startBridge(async () => ({ text: 'ok' }));
    expect(info.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(info.token).toMatch(/^[0-9a-f]{48}$/);
    expect(info.pid).toBe(process.pid);
    expect(bridge.url).toBe(info.url);
    expect(bridge.token).toBe(info.token);

    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(onDisk).toEqual(info);

    const health = await fetch(`${info.url}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, app: 'openSee' });
  });

  it('requires the bearer token and only accepts POST /tool', async () => {
    let called = 0;
    const { info } = await startBridge(async () => {
      called++;
      return { text: 'ok' };
    });
    expect((await post(info.url, JSON.stringify({ name: 'look' }))).status).toBe(401);
    expect((await post(info.url, JSON.stringify({ name: 'look' }), 'wrong')).status).toBe(401);
    expect((await fetch(`${info.url}/tool`)).status).toBe(404);
    expect((await fetch(`${info.url}/nope`)).status).toBe(404);
    expect(called).toBe(0);
  });

  it('forwards tool calls, serializes them, and returns MCP results', async () => {
    const seen: Array<{ name: string; args: unknown }> = [];
    let releaseFirst: (() => void) | null = null;
    const { info } = await startBridge(async (name, args) => {
      seen.push({ name, args });
      if (name === 'look') {
        if (!releaseFirst) {
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
        }
        return { text: 'Screenshot taken', image: { data: 'AAAA', mime: 'image/jpeg' } };
      }
      if (name === 'click' || name.endsWith('__click')) return { text: 'Action failed', isError: true };
      return { text: `ran ${name}` };
    });

    const p1 = post(info.url, JSON.stringify({ name: 'look', arguments: { includeUi: true } }), info.token);
    // Give the first request time to reach the executor, then queue a second call.
    await new Promise((r) => setTimeout(r, 30));
    const p2 = post(info.url, JSON.stringify({ name: 'mcp__opensee__click', arguments: { x: 1, y: 2 } }), info.token);
    await new Promise((r) => setTimeout(r, 30));
    expect(seen).toHaveLength(1); // calls are serialized behind the first one
    releaseFirst!();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({
      content: [
        { type: 'text', text: 'Screenshot taken' },
        { type: 'image', data: 'AAAA', mimeType: 'image/jpeg' },
      ],
    });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ content: [{ type: 'text', text: 'Action failed' }], isError: true });
    expect(seen.map((s) => s.name)).toEqual(['look', 'mcp__opensee__click']);
    expect(seen[0].args).toEqual({ includeUi: true });
    expect(seen[1].args).toEqual({ x: 1, y: 2 });

    const r3 = await post(info.url, JSON.stringify({ name: 'wait' }), info.token);
    expect(await r3.json()).toEqual({ content: [{ type: 'text', text: 'ran wait' }] });
    expect(seen[2].args).toEqual({});
  });

  it('rejects malformed bodies and missing tool names with 400', async () => {
    const { info } = await startBridge(async () => ({ text: 'ok' }));
    expect((await post(info.url, '{not json', info.token)).status).toBe(400);
    expect((await post(info.url, JSON.stringify({ arguments: {} }), info.token)).status).toBe(400);
  });

  it('turns executor exceptions into MCP error results', async () => {
    const { info } = await startBridge(async () => {
      throw new Error('desktop exploded');
    });
    const res = await post(info.url, JSON.stringify({ name: 'click', arguments: {} }), info.token);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.isError).toBe(true);
    expect(body.content[0].text).toContain('Error: desktop exploded');
  });

  it('removes bridge.json on stop', async () => {
    const file = path.join(tmpDir(), 'bridge.json');
    const bridge = new Bridge(file, async () => ({ text: 'ok' }));
    await bridge.start();
    expect(fs.existsSync(file)).toBe(true);
    await bridge.stop();
    expect(fs.existsSync(file)).toBe(false);
    expect(bridge.url).toBe('');
  });
});

describe('MCP stdio server ↔ Bridge', () => {
  const serverPath = path.resolve(process.cwd(), 'dist-electron', 'mcp-server.cjs');

  it('exposes the tool catalog and forwards tools/call to the bridge', async () => {
    if (!fs.existsSync(serverPath)) throw new Error(`Build the app first: missing ${serverPath}`);
    const calls: Array<{ name: string; args: unknown }> = [];
    const { info } = await startBridge(async (name, args) => {
      calls.push({ name, args });
      if (name === 'look') return { text: 'Screenshot: 1280x720', image: { data: 'QUJD', mime: 'image/jpeg' } };
      return { text: `executed ${name}` };
    });

    const child = spawn(process.execPath, [serverPath], {
      env: { ...process.env, OPENSEE_BRIDGE_URL: info.url, OPENSEE_BRIDGE_TOKEN: info.token },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    cleanups.push(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    });

    const waiting = new Map<number, (msg: any) => void>();
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      const resolve = waiting.get(msg.id);
      if (resolve) {
        waiting.delete(msg.id);
        resolve(msg);
      }
    });
    let nextId = 1;
    const request = (method: string, params?: unknown, framing: 'line' | 'length' = 'line') => {
      const id = nextId++;
      const msg = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
      const promise = new Promise<any>((resolve) => waiting.set(id, resolve));
      if (framing === 'length') {
        const body = JSON.stringify(msg);
        child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
      } else {
        child.stdin.write(JSON.stringify(msg) + '\n');
      }
      return promise;
    };

    const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }, 'length');
    expect(init.result.serverInfo).toEqual({ name: 'opensee', version: '1.0.0' });
    expect(init.result.protocolVersion).toBe('2025-06-18');
    expect(init.result.capabilities.tools).toBeDefined();

    // Notifications produce no reply and must not break the stream.
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const list = await request('tools/list');
    expect(list.result.tools.map((t: any) => t.name)).toEqual([
      'look',
      'zoom',
      'click',
      'drag',
      'scroll',
      'type',
      'key',
      'draw',
      'paint',
      'annotate',
      'open',
      'batch',
      'wait',
      'ask',
      'finish',
    ]);

    const look = await request('tools/call', { name: 'look', arguments: { includeUi: false } });
    expect(look.result).toEqual({
      content: [
        { type: 'text', text: 'Screenshot: 1280x720' },
        { type: 'image', data: 'QUJD', mimeType: 'image/jpeg' },
      ],
    });
    const finish = await request('tools/call', { name: 'finish', arguments: { summary: 'done' } });
    expect(finish.result).toEqual({ content: [{ type: 'text', text: 'executed finish' }] });
    expect(calls).toEqual([
      { name: 'look', args: { includeUi: false } },
      { name: 'finish', args: { summary: 'done' } },
    ]);

    const unknown = await request('no/such/method');
    expect(unknown.error.code).toBe(-32601);
  });
});
