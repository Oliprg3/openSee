// Pure helpers for the desktop helper's background screen-change monitor (watch* commands
// in helper/Desktop.cs). The helper samples a tiny thumbnail of the screen on its own thread
// and reports when enough pixels changed; Node decides when that means "the screen settled"
// so waits can end early instead of sleeping a fixed time, without extra screenshots.

export interface ScreenWatchState {
  running: boolean;
  /** Increments every time a sampled frame differs from the previous one beyond the threshold. */
  version: number;
  /** Epoch ms of the last detected change (0 when none since the watch started). */
  lastChangeAt: number;
  /** Helper-computed age of the last change, or -1 when none. */
  lastChangeAgeMs: number;
  /** Changed thumbnail pixels per thousand in the latest sample (0..1000). */
  score: number;
  samples: number;
  cols: number;
  rows: number;
}

function finiteNumber(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** Validate/sanitize the `watchState` helper reply; null when it is not a watch state object. */
export function parseWatchState(raw: unknown): ScreenWatchState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!('running' in r) && !('version' in r)) return null;
  return {
    running: r.running === true,
    version: Math.max(0, Math.round(finiteNumber(r.version))),
    lastChangeAt: Math.max(0, Math.round(finiteNumber(r.lastChangeAt))),
    lastChangeAgeMs: Math.round(finiteNumber(r.lastChangeAgeMs, -1)),
    score: Math.max(0, Math.min(1000, Math.round(finiteNumber(r.score)))),
    samples: Math.max(0, Math.round(finiteNumber(r.samples))),
    cols: Math.max(0, Math.round(finiteNumber(r.cols))),
    rows: Math.max(0, Math.round(finiteNumber(r.rows))),
  };
}

export interface ScreenChangeEvent {
  version: number;
  score: number;
  at: number;
}

/** Parse a helper `screenChange` event notification; null for malformed/other events. */
export function parseScreenChange(ev: Record<string, unknown> | null | undefined): ScreenChangeEvent | null {
  if (!ev || ev.event !== 'screenChange') return null;
  const version = Math.round(finiteNumber(ev.version, -1));
  if (version <= 0) return null;
  const at = Math.round(finiteNumber(ev.at));
  return {
    version,
    score: Math.max(0, Math.min(1000, Math.round(finiteNumber(ev.score)))),
    at: at > 0 ? at : 0,
  };
}

export interface SettleInput {
  elapsedMs: number;
  timeoutMs: number;
  /** True once the watch version changed since the wait began. */
  changed: boolean;
  /** Milliseconds since the monitor last saw a significant change. */
  sinceLastChangeMs: number;
  /** How long the screen must stay quiet before it counts as settled. */
  quietMs: number;
  /** Never consider the screen settled before this much time passed in the wait. */
  minWaitMs: number;
}

export type SettleDecision = 'wait' | 'settled' | 'timeout';

/**
 * Decide whether a wait-for-screen-to-settle should keep waiting. `settled` is only returned
 * after an actual change was observed and the screen then stayed quiet for `quietMs`; when
 * nothing changes we keep the caller's full timeout (a slow page load may start after a delay).
 */
export function decideSettle(input: SettleInput): SettleDecision {
  const elapsed = Math.max(0, input.elapsedMs);
  const timeout = Math.max(0, input.timeoutMs);
  if (elapsed >= timeout) return 'timeout';
  if (!input.changed) return 'wait';
  if (elapsed < Math.max(0, input.minWaitMs)) return 'wait';
  if (input.sinceLastChangeMs >= Math.max(0, input.quietMs)) return 'settled';
  return 'wait';
}

export interface PerceptionSnapshot {
  version: number;
  lastChangeAt: number;
  observedVersion: number;
  observedAt: number;
  changedSinceObserved: boolean;
}

/**
 * Main-process view of background screen changes: records change events and lets the runner
 * note when it last took/used a screenshot, so callers can tell whether the screen moved on.
 */
export class ScreenPerception {
  private version = 0;
  private lastChangeAt = 0;
  private observedVersion = 0;
  private observedAt = 0;

  /** Record a screen-change event (ignores stale/duplicate versions). Returns true if accepted. */
  noteChange(ev: ScreenChangeEvent): boolean {
    if (!ev || ev.version <= this.version) return false;
    this.version = ev.version;
    this.lastChangeAt = ev.at > 0 ? ev.at : Date.now();
    return true;
  }

  /** Mark that the screen was just observed (screenshot taken or delivered to the model). */
  markObserved(at = Date.now()): void {
    this.observedVersion = this.version;
    this.observedAt = at;
  }

  hasChangedSinceObserved(): boolean {
    return this.version > this.observedVersion;
  }

  snapshot(): PerceptionSnapshot {
    return {
      version: this.version,
      lastChangeAt: this.lastChangeAt,
      observedVersion: this.observedVersion,
      observedAt: this.observedAt,
      changedSinceObserved: this.version > this.observedVersion,
    };
  }
}
