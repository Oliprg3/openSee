// Pure decision table for how the overlay reacts to run state transitions.
// Kept free of Electron imports so it can be unit-tested directly.
import type { RunStatus } from './types';

export type PauseReason = 'user' | 'hands-off' | null;

export interface OverlaySnapshot {
  runId: string;
  status: RunStatus;
  pauseReason?: PauseReason;
  /** When status is 'awaiting': what kind of input is needed. */
  askKind?: 'question' | 'risk' | null;
}

export type OverlayAction =
  | { kind: 'none' }
  /** Tuck the overlay into the compact pill (never marks the run as manually collapsed). */
  | { kind: 'collapse' }
  /** Show the overlay; focus=true hands keyboard focus to openSee. */
  | { kind: 'expand'; focus: boolean }
  /** Run reached a final state: optionally reveal it and start the auto-collapse timer. */
  | { kind: 'finish'; expand: boolean; autoCollapse: boolean };

/**
 * Decide what the overlay should do when the run moves from `prev` to `next`.
 *
 * - A brand-new `running` run collapses the overlay so the desktop stays clear.
 * - `awaiting` (question or risk approval) and user-initiated pauses pull the overlay up focused.
 * - Hands-off pauses, and finishing runs, reveal the overlay without stealing focus.
 * - If the user collapsed the overlay themselves during this run, finishing will not pop it back up.
 * - Repeated notifications for the same state are ignored (no focus fighting mid-run).
 */
export function decideOverlay(
  prev: OverlaySnapshot,
  next: OverlaySnapshot,
  opts: { manualCollapsed: boolean; autoCollapse: boolean },
): OverlayAction {
  if (!next.runId || next.status === 'idle') return { kind: 'none' };

  const newRun = next.runId !== prev.runId;
  const changed = newRun || next.status !== prev.status;

  switch (next.status) {
    case 'running':
      return newRun ? { kind: 'collapse' } : { kind: 'none' };

    case 'awaiting':
      // A risky action can be approved right in the compact top bar — never pop the panel open for it.
      if (next.askKind === 'risk') return { kind: 'none' };
      // A question needs typed input: reveal the panel and focus it. Don't re-pop if tucked away.
      return changed ? { kind: 'expand', focus: true } : { kind: 'none' };

    case 'paused':
      if (!changed) return { kind: 'none' };
      // Hands-off pause happens because the user took over; never steal focus from them.
      return { kind: 'expand', focus: next.pauseReason !== 'hands-off' };

    case 'done':
    case 'stopped':
    case 'error':
      if (!changed) return { kind: 'none' };
      // The result message is shown in the compact top bar; the panel opens only when the user asks.
      return { kind: 'finish', expand: false, autoCollapse: false };

    default:
      return { kind: 'none' };
  }
}
