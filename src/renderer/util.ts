// Small renderer-side helpers: classnames, time formatting, labels, hooks.
import { useEffect, useState } from 'react';
import type { EngineKind, Mode, RingState, RunStatus, RunView, Settings, StepView } from '../shared/types';

/** Keep <html data-theme> in sync with the saved appearance setting. */
export function useTheme(theme: Settings['theme'] | undefined): void {
  useEffect(() => {
    document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light';
  }, [theme]);
}

export function cls(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

export const MODE_LABELS: Record<Mode, string> = {
  act: 'Act',
  dry: 'Dry run',
  guide: 'Guide',
};

export const MODE_HINTS: Record<Mode, string> = {
  act: 'OpenSee clicks and types for you — full control, with approval for risky steps.',
  dry: 'Plans every step and shows what it would do. Nothing is clicked or typed.',
  guide: 'Highlights where to click and tells you what to do. You stay in control.',
};

export const ENGINE_LABELS: Record<EngineKind, string> = {
  opencode: 'OpenCode',
  direct: 'Direct API',
};

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms < 950) return `${(ms / 1000).toFixed(1)}s`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}m ${s.toString().padStart(2, '0')}s`;
}

export function timeAgo(ts: number, now = Date.now()): string {
  const diff = Math.max(0, now - ts);
  const s = Math.floor(diff / 1000);
  if (s < 45) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  try {
    return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  } catch {
    return `${d}d ago`;
  }
}

export function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function runStatusText(run: RunView): string {
  switch (run.status) {
    case 'running':
      return 'Working';
    case 'paused':
      return run.pauseReason === 'hands-off' ? 'Paused — you took over' : 'Paused';
    case 'awaiting':
      return run.ask?.kind === 'risk' ? 'Needs your approval' : 'Waiting for your answer';
    case 'done':
      return run.outcome === 'blocked' ? 'Needs your input' : run.outcome === 'failed' ? 'Could not finish' : 'Done';
    case 'stopped':
      return 'Stopped';
    case 'error':
      return 'Run failed';
    default:
      return 'Ready';
  }
}

export function runStatusTone(run: RunView): 'idle' | 'running' | 'warn' | 'ok' | 'bad' {
  switch (run.status) {
    case 'running':
      return 'running';
    case 'paused':
    case 'awaiting':
      return 'warn';
    case 'done':
      return run.outcome === 'done' ? 'ok' : run.outcome === 'blocked' ? 'warn' : 'bad';
    case 'error':
      return 'bad';
    default:
      return 'idle';
  }
}

export function stepTone(step: StepView): 'ok' | 'bad' | 'warn' | 'muted' | 'accent' {
  if (step.status === 'error') return 'bad';
  if (step.status === 'denied') return 'warn';
  if (step.status === 'pending') return 'warn';
  if (step.type === 'message') return 'accent';
  if (step.type === 'result') return 'ok';
  if (step.type === 'error') return 'bad';
  if (step.type === 'risk' || step.type === 'ask') return 'warn';
  return 'muted';
}

export function isActiveStatus(status: RunStatus): boolean {
  return status === 'running' || status === 'paused' || status === 'awaiting';
}

export function ringClass(state: RingState): string {
  return `state-${state}`;
}

/** Ticking clock for live elapsed time while a run is in progress. */
export function useNow(active: boolean, intervalMs = 500): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [active, intervalMs]);
  return now;
}

export function truncate(s: string, n: number): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}
