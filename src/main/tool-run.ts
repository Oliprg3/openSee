import type { RiskAssessment } from '../shared/risk-types';
import type { InkApplyResult, InkBatch } from '../shared/ink';
import type { HelperLike } from './helper';
import type {
  Mode,
  RiskDecision,
  Settings,
  ShotInfo,
  StepStatus,
  StepType,
  StepView,
  UiaResult,
} from '../shared/types';

/** Thrown when the user stops the run; unwinds engines and tool execution. */
export class StopError extends Error {
  constructor() {
    super('Stopped by user');
    this.name = 'StopError';
  }
}

export function isStopError(e: unknown): boolean {
  return e instanceof StopError || (e as { name?: string } | null)?.name === 'StopError';
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

/** What the tool executor needs from the active run (implemented by Runner). */
export interface ToolRun {
  readonly mode: Mode;
  readonly settings: Settings;
  readonly helper: HelperLike;
  checkpoint(): Promise<void>;
  isStopped(): boolean;
  getLastShot(): ShotInfo | null;
  setLastShot(s: ShotInfo | null): void;
  getLastUia(): UiaResult | null;
  setLastUia(u: UiaResult | null): void;
  addStep(step: { type: StepType; title: string; detail?: string; status?: StepStatus }): StepView;
  setActivity(text: string): void;
  markOwnInput(): void;
  askUser(question: string, options?: string[]): Promise<string>;
  confirmRisk(risk: RiskAssessment): Promise<RiskDecision>;
  isRiskyAllowed(key: string): boolean;
  allowRisk(key: string): void;
  /** Highlight a point given in PHYSICAL screen pixels (converted to DIP by the runner). */
  highlight(physX: number, physY: number, label: string): void;
  /**
   * Draw ink annotations on the on-screen overlay. Shape coordinates in `ink` are pixels of `shot`
   * (the runner maps them onto the desktop); `shot` may be null only for clear-only batches.
   */
  annotate(ink: InkBatch, shot: ShotInfo | null): InkApplyResult;
  finish(summary: string, status: 'done' | 'blocked' | 'failed'): void;
}
