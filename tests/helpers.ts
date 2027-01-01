// Shared fakes for unit tests: an in-memory desktop helper and a ToolRun double.
import type { HelperLike, ObserveOptions, ObserveResult, ShotOptions } from '../src/main/helper';
import type { ToolRun } from '../src/main/tool-run';
import {
  buildInkShapes,
  maxInkMarker,
  mergeInkScene,
  type InkApplyResult,
  type InkBatch,
  type InkScene,
} from '../src/shared/ink';
import type { RiskAssessment, RiskDecision } from '../src/shared/risk-types';
import {
  DEFAULT_SETTINGS,
  type ForegroundInfo,
  type HelperInfo,
  type Mode,
  type Settings,
  type ShotInfo,
  type StepStatus,
  type StepType,
  type StepView,
  type UiaResult,
  type WindowSummary,
} from '../src/shared/types';

export const TEST_SHOT: ShotInfo = {
  image: 'QUFBQQ==',
  mime: 'image/jpeg',
  originX: 0,
  originY: 0,
  screenW: 1280,
  screenH: 720,
  imgW: 1280,
  imgH: 720,
  scale: 1,
};

export const TEST_INFO: HelperInfo = {
  screen: { x: 0, y: 0, w: 1280, h: 720 },
  monitors: [{ x: 0, y: 0, w: 1280, h: 720, primary: true }],
  cursor: { x: 100, y: 100 },
  pid: 1234,
  idleMs: 60_000,
  foreground: { hwnd: 10, title: 'Notes', process: 'notepad' },
};

export const TEST_UIA: UiaResult = {
  hwnd: 10,
  title: 'Notes',
  text:
    'button "Send" @ (50,25) [80x30]\nbutton "Delete" @ (140,25) [80x30]\nbutton "Save" @ (240,25) [80x30]',
  elements: [
    { role: 'button', name: 'Send', x: 10, y: 10, w: 80, h: 30 },
    { role: 'button', name: 'Delete', x: 100, y: 10, w: 80, h: 30 },
    { role: 'button', name: 'Save', x: 200, y: 10, w: 80, h: 30 },
  ],
  count: 3,
  truncated: false,
};

export class FakeHelper implements HelperLike {
  calls: Array<{ name: string; args?: unknown }> = [];
  infoData: HelperInfo = { ...TEST_INFO };
  infoImpl: (() => Promise<HelperInfo>) | null = null;
  shotData: ShotInfo = { ...TEST_SHOT };
  uiaData: UiaResult = { ...TEST_UIA };
  uiaError: Error | null = null;
  /** Optional overlapped command; left undefined so most tests exercise the sequential path. */
  observe?(opts?: ObserveOptions): Promise<ObserveResult>;
  /** Optional Paint canvas detector (only tests that exercise the paint fast path define it). */
  canvas?: HelperLike['canvas'];
  /** Optional clipboard image uploader (paint fast path uses it when defined). */
  clipboardImage?: HelperLike['clipboardImage'];
  /** Optional background screen monitor (only tests that exercise smart waits define it). */
  watchStart?: HelperLike['watchStart'];
  watchStop?: HelperLike['watchStop'];
  watchState?: HelperLike['watchState'];

  private record(name: string, args?: unknown): void {
    this.calls.push({ name, ...(args !== undefined ? { args } : {}) });
  }
  names(): string[] {
    return this.calls.map((c) => c.name);
  }
  callsOf(name: string): Array<{ name: string; args?: unknown }> {
    return this.calls.filter((c) => c.name === name);
  }

  async info(): Promise<HelperInfo> {
    this.record('info');
    if (this.infoImpl) return this.infoImpl();
    return this.infoData;
  }
  async shot(opts?: ShotOptions): Promise<ShotInfo> {
    this.record('shot', opts);
    return { ...this.shotData };
  }
  async uia(opts?: { maxElements?: number; maxDepth?: number; budgetMs?: number }): Promise<UiaResult> {
    this.record('uia', opts);
    if (this.uiaError) throw this.uiaError;
    return this.uiaData;
  }
  async windows(): Promise<{ foreground?: ForegroundInfo; windows: WindowSummary[] }> {
    this.record('windows');
    return { foreground: this.infoData.foreground, windows: [] };
  }
  async remember(ignorePids: number[]): Promise<{ remembered: boolean; window?: ForegroundInfo }> {
    this.record('remember', ignorePids);
    return { remembered: true };
  }
  async restore(): Promise<{ ok: boolean; remembered: boolean; window?: ForegroundInfo }> {
    this.record('restore');
    return { ok: true, remembered: true };
  }
  async move(args: { x: number; y: number }): Promise<unknown> {
    this.record('move', args);
    return { ok: true };
  }
  async click(args: { x: number; y: number; button?: string; clicks?: number }): Promise<unknown> {
    this.record('click', args);
    return { ok: true };
  }
  async drag(args: Record<string, unknown>): Promise<unknown> {
    this.record('drag', args);
    return { ok: true };
  }
  async scroll(args: Record<string, unknown>): Promise<unknown> {
    this.record('scroll', args);
    return { ok: true };
  }
  async type(args: { text: string; clear?: boolean; submit?: boolean; paste?: boolean }): Promise<unknown> {
    this.record('type', args);
    return { ok: true };
  }
  async key(args: { vks: number[]; repeat?: number; gapMs?: number }): Promise<unknown> {
    this.record('key', args);
    return { ok: true };
  }
  async draw(args: { shapes: unknown[] }): Promise<unknown> {
    this.record('draw', args);
    return { ok: true };
  }
  async open(args: { target: string }): Promise<unknown> {
    this.record('open', args);
    // Simulate the launched app taking the foreground so the tool's adaptive wait finishes immediately.
    const prev = this.infoData.foreground;
    const slug = args.target.toLowerCase().replace(/[^a-z0-9]+/g, '') || 'app';
    this.infoData = {
      ...this.infoData,
      foreground: { hwnd: (prev?.hwnd ?? 10) + 1, title: args.target, process: slug },
    };
    return { opened: args.target, method: 'mock' };
  }
  dispose(): void {
    /* nothing */
  }
}

export class FakeRun implements ToolRun {
  mode: Mode = 'act';
  settings: Settings = { ...DEFAULT_SETTINGS };
  helper: HelperLike;
  steps: Array<StepView & { index: number }> = [];
  activities: string[] = [];
  highlights: Array<{ x: number; y: number; label: string }> = [];
  inkCalls: Array<{ ink: InkBatch; shot: ShotInfo | null }> = [];
  inkScene: InkScene = { rev: 0, shapes: [] };
  finished: { summary: string; status: 'done' | 'blocked' | 'failed' } | null = null;
  stopped = false;
  ownInputs = 0;
  checkpointCalls = 0;
  riskShown: RiskAssessment[] = [];
  riskDecisions: RiskDecision[] = [];
  askShown: Array<{ question: string; options?: string[] }> = [];
  askAnswers: string[] = [];
  private allowed = new Set<string>();
  private lastShot: ShotInfo | null = null;
  private lastUia: UiaResult | null = null;
  private seq = 0;

  constructor(helper: HelperLike = new FakeHelper(), init: { mode?: Mode; settings?: Partial<Settings> } = {}) {
    this.helper = helper;
    if (init.mode) this.mode = init.mode;
    if (init.settings) this.settings = { ...this.settings, ...init.settings };
  }

  async checkpoint(): Promise<void> {
    this.checkpointCalls++;
  }
  isStopped(): boolean {
    return this.stopped;
  }
  getLastShot(): ShotInfo | null {
    return this.lastShot;
  }
  setLastShot(s: ShotInfo | null): void {
    this.lastShot = s;
  }
  getLastUia(): UiaResult | null {
    return this.lastUia;
  }
  setLastUia(u: UiaResult | null): void {
    this.lastUia = u;
  }
  addStep(step: { type: StepType; title: string; detail?: string; status?: StepStatus }): StepView {
    const view: StepView = {
      id: `s${++this.seq}`,
      type: step.type,
      title: step.title,
      at: Date.now(),
      ...(step.detail ? { detail: step.detail } : {}),
      ...(step.status ? { status: step.status } : {}),
    };
    this.steps.push({ ...view, index: this.steps.length });
    return view;
  }
  setActivity(text: string): void {
    this.activities.push(text);
  }
  markOwnInput(): void {
    this.ownInputs++;
  }
  async askUser(question: string, options?: string[]): Promise<string> {
    this.askShown.push({ question, ...(options ? { options } : {}) });
    const a = this.askAnswers.shift();
    if (a === undefined) throw new Error('FakeRun: no ask answer queued');
    return a;
  }
  async confirmRisk(risk: RiskAssessment): Promise<RiskDecision> {
    this.riskShown.push(risk);
    const d = this.riskDecisions.shift();
    if (d === undefined) throw new Error('FakeRun: no risk decision queued');
    return d;
  }
  isRiskyAllowed(key: string): boolean {
    return this.allowed.has(key);
  }
  allowRisk(key: string): void {
    this.allowed.add(key);
  }
  highlight(physX: number, physY: number, label: string): void {
    this.highlights.push({ x: physX, y: physY, label });
  }
  annotate(ink: InkBatch, shot: ShotInfo | null): InkApplyResult {
    this.inkCalls.push({ ink, shot });
    const wipe = ink.clear || ink.replace;
    const added = buildInkShapes(
      ink.shapes,
      { point: (p) => ({ x: p.x, y: p.y }), length: (px) => px },
      { color: ink.color, startMarker: wipe ? 0 : maxInkMarker(this.inkScene.shapes), nextId: () => `ink_${++this.seq}` },
    );
    const merged = mergeInkScene(this.inkScene, added, { clear: wipe });
    const changed = merged.scene !== this.inkScene;
    this.inkScene = merged.scene;
    return {
      added: added.length,
      removed: merged.removed,
      cleared: merged.cleared,
      total: this.inkScene.shapes.length,
      changed,
    };
  }
  finish(summary: string, status: 'done' | 'blocked' | 'failed'): void {
    this.finished = { summary, status };
  }
}

/** Let pending microtasks/timers run. */
export async function flush(ms = 0): Promise<void> {
  await new Promise<void>((r) => setTimeout(r, ms));
}
