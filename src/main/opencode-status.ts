// Detects the locally installed OpenCode CLI: version and available models (for the settings UI).
// Runs `opencode --version` and `opencode models` with strict timeouts; never logs secrets.
import { execFile } from 'node:child_process';
import { OPENCODE_SUGGESTED_MODELS } from '../shared/providers';
import type { OpencodeStatus } from '../shared/types';
import { resolveOpenCode, type LaunchSpec } from './engine/opencode';

interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

const FRESH_MS = 5 * 60_000;

function runLaunch(launch: LaunchSpec, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    let exe = launch.command;
    let fullArgs = [...launch.args, ...args];
    if (launch.viaCmd) {
      const script = launch.args[launch.args.length - 1] || '';
      const inner = [`"${script}"`, ...args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))].join(' ');
      exe = process.env.ComSpec || 'cmd.exe';
      fullArgs = ['/d', '/s', '/c', `"${inner}"`];
    }
    execFile(
      exe,
      fullArgs,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const errOut = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        if (err) {
          const e = err as NodeJS.ErrnoException & { killed?: boolean };
          resolve({
            ok: false,
            stdout: out,
            stderr: errOut,
            error: e.killed ? 'OpenCode timed out.' : e.message || String(err),
          });
        } else {
          resolve({ ok: true, stdout: out, stderr: errOut });
        }
      },
    );
  });
}

export function parseOpencodeVersion(text: string): string {
  const clean = (text || '').replace(/\x1b\[[0-9;]*m/g, ' ');
  const m = /v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(clean);
  if (m) return m[1];
  const first = clean.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  return first.slice(0, 40);
}

export function parseOpencodeModels(text: string): string[] {
  const clean = (text || '').replace(/\x1b\[[0-9;]*m/g, '');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of clean.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /\s/.test(line)) continue;
    if (!/^[A-Za-z0-9][\w.-]*\/[\w.\-:/@+]+$/.test(line)) continue;
    if (!seen.has(line)) {
      seen.add(line);
      out.push(line);
    }
    if (out.length >= 600) break;
  }
  return out.sort((a, b) => a.localeCompare(b));
}

export class OpencodeStatusService {
  status: OpencodeStatus = {
    installed: false,
    version: '',
    path: '',
    models: [...OPENCODE_SUGGESTED_MODELS],
    checking: true,
  };
  private lastCheck = 0;
  private inflight: Promise<OpencodeStatus> | null = null;

  constructor(
    private readonly onChange: () => void,
    private readonly getOverride: () => string,
  ) {}

  refresh(force = false): Promise<OpencodeStatus> {
    const now = Date.now();
    if (!force && this.lastCheck && now - this.lastCheck < FRESH_MS && !this.inflight) {
      return Promise.resolve(this.status);
    }
    if (this.inflight) return this.inflight;
    this.inflight = this.doRefresh().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async doRefresh(): Promise<OpencodeStatus> {
    this.status = { ...this.status, checking: true };
    try {
      this.onChange();
    } catch {
      /* ignore */
    }
    let launch: LaunchSpec | null = null;
    try {
      launch = resolveOpenCode(this.getOverride());
    } catch {
      launch = null;
    }
    if (!launch) {
      this.status = {
        installed: false,
        version: '',
        path: '',
        models: [...OPENCODE_SUGGESTED_MODELS],
        checking: false,
        error: 'OpenCode was not found. Install it with "npm i -g opencode-ai" or set its path in Settings → OpenCode.',
      };
      this.lastCheck = Date.now();
      try {
        this.onChange();
      } catch {
        /* ignore */
      }
      return this.status;
    }
    const shownPath = launch.viaCmd ? launch.args[launch.args.length - 1] || launch.command : launch.command;
    const [ver, mod] = await Promise.all([
      runLaunch(launch, ['--version'], 9000),
      runLaunch(launch, ['models'], 30000),
    ]);
    const version = parseOpencodeVersion(ver.stdout || ver.stderr || '');
    const parsedModels = mod.ok ? parseOpencodeModels(mod.stdout) : [];
    const installed = ver.ok || Boolean(version);
    const merged = Array.from(new Set([...OPENCODE_SUGGESTED_MODELS, ...parsedModels]));
    this.status = {
      installed,
      version,
      path: shownPath,
      models: merged,
      checking: false,
      ...(installed
        ? {}
        : { error: ver.error ? `OpenCode did not respond: ${ver.error}` : 'OpenCode did not respond.' }),
    };
    this.lastCheck = Date.now();
    try {
      this.onChange();
    } catch {
      /* ignore */
    }
    return this.status;
  }
}
