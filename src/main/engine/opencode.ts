// OpenCode engine: runs `opencode run --format json --agent opensee -m <model> <task>` inside a private
// workspace whose opencode.json wires the OpenSee MCP server (OpenSee.exe + mcp-server.cjs) to our bridge.
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Mode } from '../../shared/types';
import { ensureEngineConfig } from '../integration';
import { buildTaskPrompt } from '../prompt';

export interface OpenCodeRunOptions {
  model: string;
  task: string;
  mode: Mode;
  opencodePath?: string;
  workspaceDir: string;
  mcpServerPath: string;
  electronExe: string;
  bridgeUrl: string;
  bridgeToken: string;
  systemPrompt: string;
  /** Short recap of earlier follow-up turns to prepend to the task prompt. */
  recap?: string;
  env?: NodeJS.ProcessEnv;
}

export interface OpenCodeEngineCtx {
  checkpoint(): Promise<void>;
  isStopped(): boolean;
  isFinished(): boolean;
  onStop(cb: () => void): void;
  onFinished(cb: () => void): void;
  addAssistantText(text: string, partId?: string): void;
  setActivity(text: string): void;
}

export interface LaunchSpec {
  command: string;
  args: string[];
  viaCmd: boolean;
}

export function buildOpencodeConfig(opts: OpenCodeRunOptions): Record<string, unknown> {
  return {
    $schema: 'https://opencode.ai/config.json',
    default_agent: 'opensee',
    agents: {
      opensee: {
        description: 'OpenSee desktop operator — sees the screen and controls mouse and keyboard.',
        mode: 'primary',
        system: opts.systemPrompt,
        permissions: [
          { action: '*', resource: '*', effect: 'deny' },
          { action: 'mcp__opensee__*', resource: '*', effect: 'allow' },
        ],
      },
    },
    mcp: {
      servers: {
        opensee: {
          type: 'local',
          command: [opts.electronExe, opts.mcpServerPath],
          environment: {
            ELECTRON_RUN_AS_NODE: '1',
            OPENSEE_BRIDGE_URL: opts.bridgeUrl,
            OPENSEE_BRIDGE_TOKEN: opts.bridgeToken,
          },
          codemode: false,
        },
      },
    },
  };
}

/** Global OpenCode config path (same as paths.globalOpencodeConfigPath, without Electron). */
export function globalOpencodeConfigPath(): string {
  const home = process.env.USERPROFILE || os.homedir();
  return path.join(home, '.config', 'opencode', 'opencode.json');
}

export function writeOpencodeConfig(opts: OpenCodeRunOptions): string {
  fs.mkdirSync(opts.workspaceDir, { recursive: true });
  const file = path.join(opts.workspaceDir, 'opencode.json');
  const content = JSON.stringify(buildOpencodeConfig(opts), null, 2);
  try {
    if (fs.readFileSync(file, 'utf8') === content) return file;
  } catch {
    /* file does not exist yet */
  }
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function findWhereOpencode(): string | null {
  try {
    const out = execFileSync('where.exe', ['opencode'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const exe = lines.find((l) => /\.exe$/i.test(l));
    if (exe) return exe;
    const cmd = lines.find((l) => /\.(cmd|bat)$/i.test(l));
    if (cmd) return cmd;
    return lines[0] || null;
  } catch {
    return null;
  }
}

/** Directories where OpenCode is often installed even when that folder is not on PATH. */
function extraOpencodeDirs(): string[] {
  const dirs: string[] = [];
  const push = (d: string | undefined | null) => {
    if (d && !dirs.includes(d)) dirs.push(d);
  };
  const home = os.homedir();
  // Custom npm global prefix (env var or the user's .npmrc), e.g. D:\npm-global.
  push(process.env.npm_config_prefix);
  push(process.env.NPM_CONFIG_PREFIX);
  try {
    const npmrc = fs.readFileSync(path.join(home, '.npmrc'), 'utf8');
    const m = /^\s*prefix\s*=\s*(.+?)\s*$/m.exec(npmrc);
    if (m) push(m[1].replace(/^["']|["']$/g, ''));
  } catch {
    /* ignore */
  }
  // Default npm global bin on Windows, and other common install locations.
  if (process.env.APPDATA) push(path.join(process.env.APPDATA, 'npm'));
  push(path.join(home, '.opencode', 'bin'));
  push(path.join(home, '.bun', 'bin'));
  push(path.join(home, '.local', 'bin'));
  push(path.join(home, 'scoop', 'shims'));
  if (process.env.LOCALAPPDATA) push(path.join(process.env.LOCALAPPDATA, 'Programs', 'opencode'));
  if (process.env.LOCALAPPDATA) push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
  return dirs;
}

function findOpencodeInDirs(dirs: string[]): string | null {
  for (const dir of dirs) {
    for (const name of ['opencode.exe', 'opencode.cmd', 'opencode.ps1']) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

/**
 * Cache successful lookups: each resolution spawns `where.exe` and stats dozens of paths.
 * That work is pure startup latency on every task when OpenCode is installed off PATH.
 */
const OPENCODE_RESOLVE_TTL_MS = 30_000;
const resolveCache = new Map<string, { spec: LaunchSpec; at: number }>();

export function resolveOpenCode(override?: string): LaunchSpec | null {
  const key = (override || '').trim();
  // Only cache the PATH/directory lookup (no override). An explicit path is cheap to
  // re-resolve and may gain a sibling opencode.exe after the first lookup.
  const useCache = key === '';
  if (useCache) {
    const cached = resolveCache.get(key);
    if (cached && Date.now() - cached.at < OPENCODE_RESOLVE_TTL_MS && fs.existsSync(cached.spec.command)) {
      return cached.spec;
    }
    if (cached) resolveCache.delete(key);
  }
  const spec = resolveOpenCodeUncached(override);
  if (useCache && spec) resolveCache.set(key, { spec, at: Date.now() });
  return spec;
}

/** Locate the real OpenCode binary. Prefers the native opencode.exe when the command resolves to an npm shim. */
function resolveOpenCodeUncached(override?: string): LaunchSpec | null {
  const findAny = () => findWhereOpencode() || findOpencodeInDirs(extraOpencodeDirs());
  let candidate = override && override.trim() ? override.trim().replace(/^"|"$/g, '') : findAny();
  if (!candidate) return null;
  if (!fs.existsSync(candidate)) {
    // An override might be a bare command name like "opencode" or an app alias.
    if (!/[\\/]/.test(candidate)) {
      const found = findAny();
      if (found) candidate = found;
      else return null;
    } else {
      return null;
    }
  }
  if (/\.exe$/i.test(candidate)) return { command: candidate, args: [], viaCmd: false };
  if (/\.(cmd|bat)$/i.test(candidate)) {
    const dir = path.dirname(candidate);
    const sibling = path.join(dir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
    if (fs.existsSync(sibling)) return { command: sibling, args: [], viaCmd: false };
    return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', candidate], viaCmd: true };
  }
  if (/\.ps1$/i.test(candidate)) {
    const dir = path.dirname(candidate);
    const sibling = path.join(dir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
    if (fs.existsSync(sibling)) return { command: sibling, args: [], viaCmd: false };
    return { command: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', candidate], viaCmd: false };
  }
  // Some other executable (shim, scoop, etc.)
  return { command: candidate, args: [], viaCmd: false };
}

/**
 * Turn OpenCode's raw exit detail into an actionable message. Free-model usage limits and
 * rate limits are the most common failures, so explain what happened and what to do next.
 */
export function friendlyOpenCodeFailure(code: number | null, detail: string): string {
  const d = (detail || '').trim();
  if (/free usage limit|usage limit reached|free limit|quota exceeded|out of credits|rate[- ]?limit|too many requests|\b429\b/i.test(d)) {
    return (
      "OpenCode's free model limit was reached. Wait for it to reset, pick a different OpenCode model " +
      '(Settings → OpenCode), or switch to Direct API with your own provider key (Settings → Models & Providers).'
    );
  }
  if (/\b401\b|unauthori[sz]ed|invalid api key|authentication|not logged in|no credentials|missing api key/i.test(d)) {
    return (
      'OpenCode needs a signed-in provider for this model. Run `opencode auth login` in a terminal, ' +
      'pick a free OpenCode model, or switch to the Direct API engine with your own provider key.'
    );
  }
  if (/model not found|unknown model|invalid model|no such model|not available/i.test(d)) {
    return `OpenCode could not use that model${d ? ` (${d})` : ''}. Choose another model in Settings → OpenCode.`;
  }
  return `OpenCode exited with code ${code ?? 1}${d ? `: ${d}` : '.'} Check the model and your OpenCode setup in Settings → OpenCode.`;
}

export function quoteForCmd(arg: string): string {
  const flat = arg.replace(/\r?\n/g, ' ').replace(/"/g, '\\"');
  return `"${flat}"`;
}

export function parseOpencodeLine(line: string): any | null {
  const t = line.trim();
  if (!t || t[0] !== '{') return null;
  try {
    const v = JSON.parse(t);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

export function extractOpencodeError(err: unknown): string {
  if (!err) return '';
  if (typeof err === 'string') return err.slice(0, 400);
  const e = err as Record<string, any>;
  const cand =
    e?.data?.message ||
    e?.message ||
    e?.error?.message ||
    e?.value ||
    (typeof e?.name === 'string' && e.name !== 'UnknownError' ? e.name : '');
  if (typeof cand === 'string' && cand.trim()) return cand.replace(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/g, '[image]').slice(0, 400);
  try {
    const s = JSON.stringify(err);
    return s ? s.replace(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/g, '[image]').slice(0, 400) : '';
  } catch {
    return '';
  }
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      });
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  } catch {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
}

/**
 * Run one task through OpenCode. Resolves when the run finishes (finish tool, process exit 0, or stop).
 * The Runner finalizes the run; this function rejects with a friendly error for failures.
 */
export function runOpenCodeEngine(ctx: OpenCodeEngineCtx, opts: OpenCodeRunOptions): Promise<{ finalText: string }> {
  return new Promise((resolve, reject) => {
    const launch = resolveOpenCode(opts.opencodePath);
    if (!launch) {
      reject(
        new Error(
          'OpenCode was not found on this computer. Install it (npm i -g opencode-ai) or set the OpenCode path in Settings → OpenCode, or switch to the Direct engine in Settings → Models & Providers.',
        ),
      );
      return;
    }
    let configPath: string;
    try {
      configPath = writeOpencodeConfig(opts);
    } catch (e) {
      reject(new Error(`Could not write the OpenCode workspace config: ${(e as Error).message}`));
      return;
    }
    // OpenCode 2's shared service reads agents from the global config, not the workspace file.
    try {
      ensureEngineConfig(globalOpencodeConfigPath(), opts.electronExe, opts.mcpServerPath, opts.systemPrompt);
    } catch {
      /* keep going — the workspace config may still work */
    }

    const taskPrompt = buildTaskPrompt(opts.task, opts.mode);
    const recap = (opts.recap || '').trim();
    const fullPrompt = recap ? `${recap}\n\n${taskPrompt}` : taskPrompt;
    const runArgs = ['run', '--format', 'json', '--agent', 'opensee', '-m', opts.model, fullPrompt];
    const env: NodeJS.ProcessEnv = { ...(opts.env || process.env), OPENCODE_DISABLE_AUTOUPDATE: '1' };
    delete env.OPENCODE_CONFIG_CONTENT;
    delete env.OPENCODE_CONFIG;
    delete env.OPENCODE_CONFIG_DIR;

    let command = launch.command;
    let args: string[];
    if (launch.viaCmd) {
      args = ['/d', '/s', '/c', `"${launch.command}" ${runArgs.map(quoteForCmd).join(' ')}`];
      command = process.env.ComSpec || 'cmd.exe';
    } else {
      args = [...launch.args, ...runArgs];
    }

    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: opts.workspaceDir,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      reject(new Error(`Could not start OpenCode: ${(e as Error).message}`));
      return;
    }

    let settled = false;
    let finalText = '';
    let lastError = '';
    let stderrTail = '';
    let outBuf = '';
    const seenParts = new Set<string>();
    let cleanupKill: (() => void) | null = null;

    const finishOnce = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };

    const handleLine = (rawLine: string) => {
      const ev = parseOpencodeLine(rawLine);
      if (!ev) return;
      const type = ev.type;
      if (type === 'text') {
        const t = String(ev.part?.text ?? '').trim();
        if (!t) return;
        const partId = typeof ev.part?.id === 'string' ? ev.part.id : '';
        if (partId && seenParts.has(partId)) return;
        if (partId) seenParts.add(partId);
        finalText = t;
        ctx.addAssistantText(t, partId || undefined);
      } else if (type === 'step_start') {
        if (!ctx.isFinished()) ctx.setActivity('Thinking…');
      } else if (type === 'error') {
        const msg = extractOpencodeError(ev.error);
        if (msg) lastError = msg;
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      outBuf += chunk;
      let nl: number;
      while ((nl = outBuf.indexOf('\n')) >= 0) {
        const line = outBuf.slice(0, nl);
        outBuf = outBuf.slice(nl + 1);
        handleLine(line);
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-3000);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      const msg =
        err.code === 'ENOENT'
          ? 'OpenCode was not found. Install it (npm i -g opencode-ai) or set its path in Settings → OpenCode.'
          : `Could not start OpenCode: ${err.message}`;
      finishOnce(() => reject(new Error(msg)));
    });

    child.on('close', (code) => {
      if (outBuf.trim()) handleLine(outBuf);
      if (ctx.isFinished()) {
        finishOnce(() => resolve({ finalText }));
        return;
      }
      if (ctx.isStopped()) {
        finishOnce(() => resolve({ finalText }));
        return;
      }
      if (code === 0) {
        // The run ended without a finish tool; the text output is the answer.
        finishOnce(() => resolve({ finalText }));
        return;
      }
      const tail = stderrTail.replace(/\x1b\[[0-9;]*m/g, '').trim();
      const detail = lastError || tail.split(/\r?\n/).filter(Boolean).slice(-3).join(' ').slice(0, 400);
      const friendly = friendlyOpenCodeFailure(code, detail);
      finishOnce(() => reject(new Error(friendly)));
    });

    ctx.onStop(() => {
      killTree(child);
      finishOnce(() => resolve({ finalText }));
    });

    ctx.onFinished(() => {
      // finish tool called through the bridge: let the response flush, then stop the OpenCode process.
      const t = setTimeout(() => {
        killTree(child);
        finishOnce(() => resolve({ finalText }));
      }, 150);
      cleanupKill = () => clearTimeout(t);
    });

    void configPath;
    void cleanupKill;
  });
}
