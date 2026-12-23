// Single-instance takeover guard. Each running openSee writes a small record file with a
// heartbeat. A new launch reads the record: if the old owner is healthy it lets Electron's
// single-instance lock hand the click to it, but if the old owner is stuck (main loop
// frozen, or startup never finished) the new launch kills it and takes over.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface InstanceRecord {
  pid: number;
  exe: string;
  startedAt: number;
  readyAt: number;
  heartbeatAt: number;
}

export const HEARTBEAT_MS = 1000;
/** No heartbeat for this long means the old main process is frozen. */
export const STALE_MS = 6000;
/** Startup may take a few seconds; after this long without ready it counts as stuck. */
export const STARTUP_GRACE_MS = 20000;

export type OwnerState = 'free' | 'starting' | 'healthy' | 'stuck';

export function classifyOwner(rec: InstanceRecord | null, now: number, selfPid: number, alive: boolean): OwnerState {
  if (!rec || rec.pid === selfPid || !alive) return 'free';
  if (now - rec.heartbeatAt > STALE_MS) return 'stuck';
  if (rec.readyAt > 0) return 'healthy';
  return now - rec.startedAt > STARTUP_GRACE_MS ? 'stuck' : 'starting';
}

/**
 * True when a command line belongs to a real openSee desktop app instance, not a helper that
 * merely runs under the same exe name. This matters because Electron-as-node helpers — above
 * all the OpenCode MCP server (`openSee.exe mcp-server.cjs` with ELECTRON_RUN_AS_NODE=1) — are
 * also `openSee.exe` processes, and Chromium children carry `--type=...`. They must never be
 * mistaken for a stuck app instance and killed (that kills OpenCode's MCP connection).
 */
export function isAppMainCommandLine(commandLine: string): boolean {
  const cmd = (commandLine || '').trim();
  if (!cmd) return false;
  if (/--type(?:=|\s)/i.test(cmd)) return false;
  if (/mcp-server(?:\.[cm]?js)?(?=$|[\s"])/i.test(cmd)) return false;
  return true;
}

function sleep(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* ignore */
  }
}

export class InstanceGuard {
  private record: InstanceRecord | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly pid = process.pid;
  private readonly exeName: string;

  constructor(
    private readonly file: string,
    private readonly exe: string,
  ) {
    this.exeName = path.basename(exe);
  }

  /** Run before requestSingleInstanceLock(): kill a stuck old owner so the lock is free. */
  clearStuckOwner(): void {
    let rec = this.read();
    if (!rec) {
      // No record: an old build (or a broken copy) may hold the lock. Give a fresh
      // launch a moment to write its record, then remove leftover copies of this app.
      if (!this.otherPids().length) return;
      sleep(700);
      rec = this.read();
      if (!rec) {
        const others = this.otherPids();
        for (const p of others) this.killTree(p);
        this.waitGone(others, 1500);
        return;
      }
    }
    if (rec.pid === this.pid) return;
    const alive = this.isAlive(rec.pid) && this.sameExe(rec.pid);
    if (classifyOwner(rec, Date.now(), this.pid, alive) !== 'stuck') return;
    // Guard against PID reuse: only kill the recorded pid if it is still an app process and
    // not, say, an OpenCode MCP helper that happens to share the exe name.
    if (!this.isAppMainPid(rec.pid)) return;
    this.killTree(rec.pid);
    this.waitGone([rec.pid], 1500);
    this.removeRecord();
  }

  /** Call only after requestSingleInstanceLock() returned true. */
  start(): void {
    this.record = {
      pid: this.pid,
      exe: this.exe,
      startedAt: Date.now(),
      readyAt: 0,
      heartbeatAt: Date.now(),
    };
    this.writeRecord();
    this.timer = setInterval(() => this.beat(), HEARTBEAT_MS);
    this.timer.unref?.();
  }

  /** Startup finished and the overlay exists: this instance can now accept clicks. */
  markReady(): void {
    if (!this.record) return;
    this.record.readyAt = Date.now();
    this.beat();
  }

  beat(): void {
    if (!this.record) return;
    this.record.heartbeatAt = Date.now();
    this.writeRecord();
  }

  /** Quitting: stop the heartbeat and remove our record. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.record = null;
    this.removeRecord();
  }

  // ---------------- record file ----------------

  private read(): InstanceRecord | null {
    try {
      if (!fs.existsSync(this.file)) return null;
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!raw || typeof raw !== 'object') return null;
      const pid = Number(raw.pid);
      const startedAt = Number(raw.startedAt);
      const readyAt = Number(raw.readyAt);
      const heartbeatAt = Number(raw.heartbeatAt);
      if (!(pid > 0) || !Number.isFinite(startedAt) || !Number.isFinite(readyAt) || !Number.isFinite(heartbeatAt)) {
        return null;
      }
      return { pid, exe: String(raw.exe || ''), startedAt, readyAt, heartbeatAt };
    } catch {
      return null;
    }
  }

  private writeRecord(): void {
    if (!this.record) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${this.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.record), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch {
      /* the guard is best-effort; never block startup */
    }
  }

  private removeRecord(): void {
    try {
      const cur = this.read();
      if (cur && cur.pid !== this.pid) return;
      if (fs.existsSync(this.file)) fs.unlinkSync(this.file);
    } catch {
      /* ignore */
    }
  }

  // ---------------- process helpers ----------------

  private isAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException)?.code === 'EPERM';
    }
  }

  private waitGone(pids: number[], ms: number): void {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (pids.every((p) => !this.isAlive(p))) return;
      sleep(50);
    }
  }

  /** True when pid is a process of the same executable as this one. */
  private sameExe(pid: number): boolean {
    try {
      if (process.platform === 'win32') {
        const out = execFileSync(
          'tasklist',
          ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
          { windowsHide: true, encoding: 'utf8', timeout: 4000 },
        );
        return out.toLowerCase().includes(`"${this.exeName.toLowerCase()}"`);
      }
      const out = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], {
        encoding: 'utf8',
        timeout: 4000,
      });
      return path.basename(out.trim()) === this.exeName;
    } catch {
      return false;
    }
  }

  /** Other processes of this executable name (any path), not including this process. */
  private exePids(): number[] {
    const pids: number[] = [];
    try {
      if (process.platform === 'win32') {
        const out = execFileSync(
          'tasklist',
          ['/FI', `IMAGENAME eq ${this.exeName}`, '/FO', 'CSV', '/NH'],
          { windowsHide: true, encoding: 'utf8', timeout: 4000 },
        );
        for (const line of out.split(/\r?\n/)) {
          const cols = line.match(/"([^"]*)"/g);
          if (!cols || cols.length < 2) continue;
          const name = cols[0].slice(1, -1);
          if (name.toLowerCase() !== this.exeName.toLowerCase()) continue;
          const pid = Number(cols[1].slice(1, -1));
          if (pid > 0 && pid !== this.pid) pids.push(pid);
        }
      } else {
        const out = execFileSync('pgrep', ['-x', this.exeName], { encoding: 'utf8', timeout: 4000 });
        for (const line of out.split(/\r?\n/)) {
          const pid = Number(line.trim());
          if (pid > 0 && pid !== this.pid) pids.push(pid);
        }
      }
    } catch {
      /* no matching process */
    }
    return pids;
  }

  /** Windows only: command line per pid for every `openSee.exe` process, or null if unavailable. */
  private winCommandLines(): Map<number, string> | null {
    const map = new Map<number, string>();
    try {
      const name = this.exeName.replace(/'/g, "''");
      const script =
        `Get-CimInstance Win32_Process -Filter "Name='${name}'" | ` +
        'ForEach-Object { [string]$_.ProcessId + [char]9 + [string]$_.CommandLine }';
      const out = execFileSync(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, encoding: 'utf8', timeout: 8000 },
      );
      for (const line of out.split(/\r?\n/)) {
        const tab = line.indexOf('\t');
        if (tab <= 0) continue;
        const pid = Number(line.slice(0, tab).trim());
        if (pid > 0) map.set(pid, line.slice(tab + 1).trim());
      }
    } catch {
      return null;
    }
    return map;
  }

  /**
   * Other real openSee app processes (not Chromium children and not Electron-as-node helpers such
   * as the OpenCode MCP server, which OpenCode owns and keeps running across app launches).
   */
  private otherPids(): number[] {
    const raw = this.exePids();
    if (!raw.length || process.platform !== 'win32') return raw;
    const lines = this.winCommandLines();
    if (!lines) return [];
    return raw.filter((pid) => {
      const cmd = lines.get(pid);
      return typeof cmd === 'string' && isAppMainCommandLine(cmd);
    });
  }

  private isAppMainPid(pid: number): boolean {
    if (process.platform !== 'win32') return true;
    const lines = this.winCommandLines();
    if (!lines) return false;
    return isAppMainCommandLine(lines.get(pid) || '');
  }

  private killTree(pid: number): void {
    if (pid === this.pid) return;
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 5000,
        });
      } else {
        process.kill(pid, 'SIGKILL');
      }
    } catch {
      /* ignore */
    }
  }
}
