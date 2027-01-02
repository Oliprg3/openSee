// Client for the C# desktop helper (resources/bin/openSee.Desktop.exe). Newline-delimited JSON over stdio.
// No Electron imports: tests can substitute a fake HelperLike.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { ScreenWatchState } from './perception';
import type {
  ForegroundInfo,
  HelperInfo,
  ShotInfo,
  UiaResult,
  WindowSummary,
} from '../shared/types';

export interface HelperEvent {
  event: string;
  [key: string]: unknown;
}

export interface ShotOptions {
  maxWidth?: number;
  quality?: number;
  /** Crop region in physical screen pixels (relative to the virtual screen origin). */
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

export interface ObserveOptions extends ShotOptions {
  includeUi?: boolean;
  maxElements?: number;
  maxDepth?: number;
  budgetMs?: number;
}

export interface ObserveResult {
  shot: ShotInfo;
  info?: HelperInfo;
  uia?: UiaResult;
}

export interface HelperLike {
  info(): Promise<HelperInfo>;
  shot(opts?: ShotOptions): Promise<ShotInfo>;
  /** Screenshot + UIA in one helper call (overlapped inside the helper). Optional for fakes. */
  observe?(opts?: ObserveOptions): Promise<ObserveResult>;
  uia(opts?: { maxElements?: number; maxDepth?: number; budgetMs?: number }): Promise<UiaResult>;
  windows(): Promise<{ foreground?: ForegroundInfo; windows: WindowSummary[] }>;
  remember(ignorePids: number[]): Promise<{ remembered: boolean; window?: ForegroundInfo }>;
  restore(): Promise<{ ok: boolean; remembered: boolean; window?: ForegroundInfo }>;
  move(args: { x: number; y: number }): Promise<unknown>;
  click(args: { x: number; y: number; button?: string; clicks?: number }): Promise<unknown>;
  drag(args: Record<string, unknown>): Promise<unknown>;
  scroll(args: Record<string, unknown>): Promise<unknown>;
  type(args: { text: string; clear?: boolean; submit?: boolean; paste?: boolean }): Promise<unknown>;
  key(args: { vks: number[]; repeat?: number; gapMs?: number }): Promise<unknown>;
  draw(args: { shapes: unknown[] }): Promise<unknown>;
  /** Detect the large white drawing canvas of the foreground window (Paint), in physical screen pixels. */
  canvas?(): Promise<{ found: boolean; x: number; y: number; w: number; h: number }>;
  /** Put an image file (BMP/PNG) on the clipboard so it can be pasted into Paint. */
  clipboardImage?(args: { path: string }): Promise<unknown>;
  /** Background screen-change monitor (optional for fakes): thumbnail sampling with no screenshots. */
  watchStart?(opts?: { intervalMs?: number; cols?: number; rows?: number; threshold?: number }): Promise<{ running?: boolean }>;
  watchStop?(): Promise<{ running?: boolean }>;
  /** Hide the real arrow/hand/text pointers while the agent pointer is active. Optional for fakes. */
  cursorHide?(): Promise<unknown>;
  /** Restore the user's own pointers. Optional for fakes. */
  cursorShow?(): Promise<unknown>;
  watchState?(): Promise<ScreenWatchState>;
  open(args: { target: string }): Promise<unknown>;
  dispose(): void;
}

function addCrop(args: Record<string, unknown>, opts: ShotOptions): void {
  if (
    typeof opts.x === 'number' &&
    typeof opts.y === 'number' &&
    typeof opts.w === 'number' &&
    typeof opts.h === 'number' &&
    opts.w > 0 &&
    opts.h > 0
  ) {
    args.x = Math.round(opts.x);
    args.y = Math.round(opts.y);
    args.w = Math.round(opts.w);
    args.h = Math.round(opts.h);
  }
}

interface Pending {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class HelperClient implements HelperLike {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buf = '';
  private seq = 0;
  private pending = new Map<number, Pending>();
  private chain: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  onEvent: ((ev: HelperEvent) => void) | null = null;

  constructor(private exePath: string) {}

  private ensure(): ChildProcessWithoutNullStreams {
    if (this.disposed) throw new Error('Desktop helper is shut down.');
    if (this.child && !this.child.killed && this.child.exitCode === null) return this.child;
    const child = spawn(this.exePath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    this.child = child;
    this.buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onData(chunk));
    child.stderr.on('data', () => {
      /* stderr noise is ignored; errors come back as JSON */
    });
    child.on('error', (err) => {
      this.failAll(new Error(`Desktop helper failed to start: ${err.message}`));
    });
    child.on('exit', () => {
      if (this.child === child) this.child = null;
      this.failAll(new Error('Desktop helper stopped unexpectedly.'));
    });
    child.stdin.on('error', () => {
      /* handled via exit/error */
    });
    return child;
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let idx: number;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).replace(/\r$/, '');
      this.buf = this.buf.slice(idx + 1);
      if (!line.trim()) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg && typeof msg.event === 'string') {
        try {
          this.onEvent?.(msg as HelperEvent);
        } catch {
          /* listener errors are not fatal */
        }
        continue;
      }
      if (msg && msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error || 'Desktop helper error'));
      }
    }
  }

  private failAll(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private rawCall<T>(cmd: string, args: Record<string, unknown>, timeoutMs: number): Promise<T> {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.ensure();
    } catch (e) {
      return Promise.reject(e);
    }
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`Desktop helper timed out on "${cmd}".`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ id, cmd, args }) + '\n');
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private call<T>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 25000): Promise<T> {
    const run = () => this.rawCall<T>(cmd, args, timeoutMs);
    const p = this.chain.then(run, run);
    this.chain = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  }

  info(): Promise<HelperInfo> {
    return this.call('info', {}, 8000);
  }
  shot(opts: ShotOptions = {}): Promise<ShotInfo> {
    const args: Record<string, unknown> = { maxWidth: opts.maxWidth ?? 1024, quality: opts.quality ?? 64 };
    addCrop(args, opts);
    return this.call('shot', args, 15000);
  }
  observe(opts: ObserveOptions = {}): Promise<ObserveResult> {
    const args: Record<string, unknown> = {
      maxWidth: opts.maxWidth ?? 1024,
      quality: opts.quality ?? 64,
      includeUi: opts.includeUi !== false,
      maxElements: opts.maxElements ?? 60,
      maxDepth: opts.maxDepth ?? 12,
      budgetMs: opts.budgetMs ?? 160,
    };
    addCrop(args, opts);
    return this.call('observe', args, 15000);
  }
  uia(opts: { maxElements?: number; maxDepth?: number; budgetMs?: number } = {}): Promise<UiaResult> {
    return this.call(
      'uia',
      { maxElements: opts.maxElements ?? 60, maxDepth: opts.maxDepth ?? 12, budgetMs: opts.budgetMs ?? 160 },
      15000,
    );
  }
  windows(): Promise<{ foreground?: ForegroundInfo; windows: WindowSummary[] }> {
    return this.call('windows', {}, 8000);
  }
  remember(ignorePids: number[]): Promise<{ remembered: boolean; window?: ForegroundInfo }> {
    return this.call('remember', { ignorePids }, 6000);
  }
  restore(): Promise<{ ok: boolean; remembered: boolean; window?: ForegroundInfo }> {
    return this.call('restore', {}, 6000);
  }
  move(args: { x: number; y: number }): Promise<unknown> {
    return this.call('move', args, 6000);
  }
  click(args: { x: number; y: number; button?: string; clicks?: number }): Promise<unknown> {
    return this.call('click', args, 10000);
  }
  drag(args: Record<string, unknown>): Promise<unknown> {
    return this.call('drag', args, 10000);
  }
  scroll(args: Record<string, unknown>): Promise<unknown> {
    return this.call('scroll', args, 10000);
  }
  type(args: { text: string; clear?: boolean; submit?: boolean; paste?: boolean }): Promise<unknown> {
    return this.call('type', args, 45000);
  }
  key(args: { vks: number[]; repeat?: number; gapMs?: number }): Promise<unknown> {
    const repeat = Math.max(1, Math.min(25, Math.round(args.repeat ?? 1)));
    return this.call('key', args, 8000 + repeat * 400);
  }
  draw(args: { shapes: unknown[] }): Promise<unknown> {
    return this.call('draw', args, 30000);
  }
  canvas(): Promise<{ found: boolean; x: number; y: number; w: number; h: number }> {
    return this.call('canvas', {}, 6000);
  }
  clipboardImage(args: { path: string }): Promise<unknown> {
    return this.call('clipboardImage', args, 10000);
  }
  open(args: { target: string }): Promise<unknown> {
    return this.call('open', args, 10000);
  }
  watchStart(opts: { intervalMs?: number; cols?: number; rows?: number; threshold?: number } = {}): Promise<{ running?: boolean }> {
    return this.call(
      'watchStart',
      {
        intervalMs: opts.intervalMs ?? 150,
        cols: opts.cols ?? 80,
        rows: opts.rows ?? 45,
        threshold: opts.threshold ?? 1,
      },
      5000,
    );
  }
  cursorHide(): Promise<unknown> {
    return this.call('cursorHide', {}, 5000);
  }
  cursorShow(): Promise<unknown> {
    return this.call('cursorShow', {}, 5000);
  }
  watchStop(): Promise<{ running?: boolean }> {
    return this.call('watchStop', {}, 5000);
  }
  watchState(): Promise<ScreenWatchState> {
    return this.call('watchState', {}, 5000);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    const child = this.child;
    this.child = null;
    this.failAll(new Error('Desktop helper is shut down.'));
    if (child) {
      try {
        child.stdin.write(JSON.stringify({ id: 0, cmd: 'exit', args: {} }) + '\n');
      } catch {
        /* ignore */
      }
      const killer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      }, 400);
      child.once('exit', () => clearTimeout(killer));
    }
  }
}
