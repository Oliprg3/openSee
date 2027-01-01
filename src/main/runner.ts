// Runner: owns one task run end to end. Implements ToolRun (for executeTool), DirectEngineCtx and
// OpenCodeEngineCtx. Handles pause/resume/stop, ask-the-user, risk approval, hands-off watchdog,
// guide highlights, history, ring state and live state updates. No Electron imports (testable).
import { unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildInkShapes,
  maxInkMarker,
  mergeInkScene,
  shotPointToDip,
  type InkApplyResult,
  type InkBatch,
  type InkMapper,
  type InkPoint,
  type InkScene,
  type InkShape,
} from '../shared/ink';
import type { RiskAssessment } from '../shared/risk-types';
import { OPENCODE_TOOL_PREFIX } from '../shared/tools';
import type {
  AskView,
  EngineKind,
  GuideShow,
  HistoryRecord,
  Mode,
  RiskDecision,
  RingState,
  RunMetrics,
  RunView,
  Settings,
  ShotInfo,
  StepStatus,
  StepType,
  StepView,
  UiaResult,
} from '../shared/types';
import {
  compactOldToolText,
  runDirectEngine,
  sanitizeHistory,
  stripHistoryImages,
  type DirectEngineCtx,
} from './engine/direct';
import { isQuickCommsTask, planFastTask, taskComplexity, type FastAction } from './engine/fastpath';
import { buildPaintShapes, PAINT_SCENE_LABELS, parsePaintTask, type PaintSceneName } from './engine/paint';
import { buildPaintBmp } from './engine/paintArt';
import { resolveOpenCode, runOpenCodeEngine } from './engine/opencode';
import type { HelperLike } from './helper';
import { buildSystemPrompt } from './prompt';
import type { LlmMessage, ResolvedProvider } from './providers';
import type { Store } from './store';
import { executeTool } from './tools';
import { errorMessage, StopError, type ToolRun } from './tool-run';

export interface OpenCodeEnv {
  workspaceDir: string;
  mcpServerPath: string;
  electronExe: string;
  bridgeUrl: string;
  bridgeToken: string;
}

export interface RunnerHost {
  store: Store;
  helper: HelperLike;
  /** Convert physical screen pixels to DIP (Electron screen.screenToDipPoint). */
  toDip(x: number, y: number): { x: number; y: number };
  showGuide(g: GuideShow): void;
  hideGuide(): void;
  /** Replace the annotations drawn on the per-display overlay (empty scene clears them). */
  showInk(scene: InkScene): void;
  /** Run state (or history) changed — main pushes AppState to windows. */
  changed(): void;
  /** Hide openSee windows so a screenshot shows only the real screen. */
  hideForCapture?(): void;
  /** Show the openSee windows again after a screenshot. */
  showAfterCapture?(): void;
  /** Best-effort connection warm-up for the provider about to be called (before the first screen capture). */
  prewarmChat?(provider: ResolvedProvider): void;
  ring(state: RingState): void;
  opencodeEnv(): OpenCodeEnv;
}

export interface StartOptions {
  /** Continue from the previous run's conversation (in-memory session) instead of starting fresh. */
  followUp?: boolean;
}

export interface EngineSession {
  engine: EngineKind;
  providerId: string;
  /** The configured model this session belongs to (not the routed model that was actually called). */
  model: string;
  lastTask: string;
  lastSummary: string;
  /** Direct-engine conversation (sanitized, images stripped); empty for OpenCode. */
  messages: LlmMessage[];
}

const RECAP_TASK_CHARS = 300;
const RECAP_SUMMARY_CHARS = 500;

function clip(text: string, max: number): string {
  const t = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Short recap of the previous turn for engines that cannot reuse a message array (OpenCode). */
export function sessionRecap(session: Pick<EngineSession, 'lastTask' | 'lastSummary'>): string {
  const task = clip(session.lastTask, RECAP_TASK_CHARS);
  const summary = clip(session.lastSummary, RECAP_SUMMARY_CHARS);
  if (!task && !summary) return '';
  const lines = ['This is a follow-up to an earlier task in this app (its session is not available here).'];
  if (task) lines.push(`Previous task: ${task}`);
  if (summary) lines.push(`What was done: ${summary}`);
  lines.push('Continue from the current screen state and do not redo steps that are already finished.');
  return lines.join('\n');
}

type FinalOutcome = 'done' | 'blocked' | 'failed';

interface PendingAsk {
  id: string;
  kind: 'question' | 'risk';
  stepId: string;
  resolve: (v: any) => void;
  reject: (e: Error) => void;
}

const WATCHDOG_INTERVAL_MS = 300;
const HANDS_OFF_GRACE_MS = 1400;
const HANDS_OFF_IDLE_MS = 280;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function selfProcessName(): string {
  try {
    return path.basename(process.execPath).replace(/\.exe$/i, '').toLowerCase();
  } catch {
    return '';
  }
}

export function resolveDirectProvider(
  store: Store,
  settings: Settings,
): { provider: ResolvedProvider; model: string } {
  const p = store.providers.find((x) => x.id === settings.providerId);
  if (!p) {
    throw new Error(
      'No API provider is configured yet. Open Settings → Models & Providers to add one, or switch the engine to OpenCode.',
    );
  }
  if (!p.baseUrl) throw new Error(`${p.label} has no base URL. Set it in Settings → Models & Providers.`);
  if (!settings.model) throw new Error(`No model selected for ${p.label}. Pick one in Settings → Models & Providers.`);
  return {
    provider: { id: p.id, label: p.label, kind: p.kind, baseUrl: p.baseUrl, apiKey: store.getApiKey(p.id) },
    model: settings.model,
  };
}

export class Runner implements ToolRun, DirectEngineCtx {
  /** Live run view. Replaced on each new run. */
  run: RunView;
  private currentMode: Mode = 'act';
  private stopped = false;
  private paused = false;
  private finalized = false;
  private engineError = '';
  private finishInfo: { summary: string; status: FinalOutcome } | null = null;
  private lastShot: ShotInfo | null = null;
  private lastUia: UiaResult | null = null;
  private riskyAllowed = new Set<string>();
  private pending: PendingAsk | null = null;
  private stepSeq = 0;
  private askSeq = 0;
  private resumeWaiters: Array<() => void> = [];
  private stopCbs: Array<() => void> = [];
  private finishedCbs: Array<() => void> = [];
  private seenParts = new Set<string>();
  private lastOwnInputAt = 0;
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  private watchBusy = false;
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private metrics: RunMetrics = { modelCalls: 0, modelMs: 0, observeMs: 0, actionMs: 0, toolMs: 0 };
  /** Conversation of the last finished run, reused by follow-ups ("what else?"). Never persisted. */
  private session: EngineSession | null = null;
  /** Ink annotations currently shown on the user's screen (final global-DIP shapes). */
  private inkScene: InkScene = { rev: 0, shapes: [] };
  private inkSeq = 0;
  private readonly proxiedHelper: HelperLike;
  /** Focus checks are one helper round trip; share one check across rapid consecutive commands. */
  private focusCheckAt = 0;

  constructor(private host: RunnerHost) {
    this.run = this.blankRun('act');
    this.proxiedHelper = this.buildHelperProxy(host.helper);
  }

  // ---------- ToolRun ----------
  get mode(): Mode {
    return this.currentMode;
  }
  get settings(): Settings {
    return this.host.store.settings;
  }
  get helper(): HelperLike {
    return this.proxiedHelper;
  }

  // ---------- lifecycle ----------

  /** True while a run is in progress (running, paused or waiting on the user). */
  isActive(): boolean {
    const s = this.run.status;
    return !this.finalized && (s === 'running' || s === 'paused' || s === 'awaiting');
  }

  /** Forget the follow-up conversation so the next task starts fresh. */
  resetSession(): void {
    this.session = null;
    this.clearInk();
  }

  /**
   * Return the stored session when this follow-up can continue it. A follow-up reuses the
   * conversation only while the engine, provider and configured model still match.
   */
  private takeSession(ready: { engine: EngineKind; model: string; provider: ResolvedProvider | null }): EngineSession | null {
    const prev = this.session;
    if (!prev) return null;
    if (prev.engine !== ready.engine) return null;
    if (prev.providerId !== (ready.provider?.id || '')) return null;
    if (prev.model !== ready.model) return null;
    return prev;
  }

  private blankRun(mode: Mode): RunView {
    return {
      id: null,
      status: 'idle',
      task: '',
      mode,
      engine: 'opencode',
      model: '',
      steps: [],
      ask: null,
      summary: '',
      outcome: null,
      activity: '',
      stream: '',
      pauseReason: null,
      error: '',
      startedAt: 0,
      endedAt: 0,
      durationMs: 0,
      stepsCount: 0,
      metrics: { modelCalls: 0, modelMs: 0, observeMs: 0, actionMs: 0, toolMs: 0 },
    };
  }

  private validateStart(): {
    engine: EngineKind;
    model: string;
    provider: ResolvedProvider | null;
    settings: Settings;
  } {
    const settings = this.host.store.settings;
    if (settings.engine === 'direct') {
      const { provider, model } = resolveDirectProvider(this.host.store, settings);
      return { engine: 'direct', model, provider, settings };
    }
    const ocModel = (settings.opencodeModel || '').trim();
    if (!ocModel) {
      throw new Error('No OpenCode model selected. Pick one in Settings → OpenCode or Models & Providers.');
    }
    if (!resolveOpenCode(settings.opencodePath)) {
      throw new Error(
        'OpenCode was not found on this computer. Install it (npm i -g opencode-ai) or set the OpenCode path in Settings → OpenCode, or switch to the Direct engine in Settings → Models & Providers.',
      );
    }
    return { engine: 'opencode', model: ocModel, provider: null, settings };
  }

  /** Start a run. Throws a friendly error (synchronously) if the engine is not ready. */
  start(rawTask: string, mode?: Mode, opts?: StartOptions): void {
    if (this.isActive()) throw new Error('A task is already running. Pause or stop it first.');
    if (this.pending) this.rejectPending(new StopError());
    const task = String(rawTask ?? '').trim();
    if (!task) throw new Error('Type a task first.');
    const ready = this.validateStart();
    const useMode: Mode = mode === 'act' || mode === 'dry' || mode === 'guide' ? mode : ready.settings.defaultMode;
    const prevSession = opts?.followUp ? this.takeSession(ready) : null;
    // A fresh task (or a follow-up that no longer matches the engine/provider/model) discards old history.
    if (!prevSession) this.session = null;
    const now = Date.now();

    this.currentMode = useMode;
    this.stopped = false;
    this.paused = false;
    this.finalized = false;
    this.engineError = '';
    this.finishInfo = null;
    this.lastShot = null;
    this.lastUia = null;
    // A new task starts with a clean desktop: drop annotations from the previous task.
    this.clearInk();
    this.riskyAllowed = new Set();
    this.pending = null;
    this.resumeWaiters = [];
    this.stopCbs = [];
    this.finishedCbs = [];
    this.seenParts = new Set();
    this.stepSeq = 0;
    this.lastOwnInputAt = now;
    this.watchBusy = false;
    this.focusCheckAt = 0;
    this.metrics = { modelCalls: 0, modelMs: 0, observeMs: 0, actionMs: 0, toolMs: 0 };

    const run = this.blankRun(useMode);
    run.id = `run_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    run.status = 'running';
    run.task = task;
    run.engine = ready.engine;
    run.model = ready.model;
    run.activity = 'Starting…';
    run.startedAt = now;
    run.steps = [{ id: this.nextStepId(), type: 'task', title: task, at: now }];
    this.run = run;

    // Remember which real app the user was in so the first action can hand focus back from the overlay.
    try {
      void this.host.helper.remember([process.pid]).catch(() => undefined);
    } catch {
      /* ignore */
    }

    this.emitRing('running');
    this.emitNow();
    this.startWatchdog();
    void this.execute(ready.engine, task, useMode, ready.model, ready.provider, prevSession);
  }

  private async execute(
    engine: EngineKind,
    task: string,
    mode: Mode,
    model: string,
    provider: ResolvedProvider | null,
    prevSession: EngineSession | null,
  ): Promise<void> {
    let engineText = '';
    // The configured model (before smart routing) identifies the session for later follow-ups.
    const configuredModel = model;
    try {
      // Deterministic local execution first: simple tasks need no AI call at all.
      if (mode === 'act' && this.settings.fastPath !== false) {
        // "Open Paint and draw a house": open Paint, find its canvas, paint the scene with mouse strokes.
        const scene = parsePaintTask(task);
        if (scene) {
          const painted = await this.runPaint(scene);
          if (painted !== null) {
            engineText = painted;
            this.session = {
              engine,
              providerId: provider?.id || '',
              model: configuredModel,
              lastTask: task,
              lastSummary: painted || 'Done.',
              messages: [],
            };
            this.finalize(engineText);
            return;
          }
        }
        const plan = planFastTask(task);
        if (plan) {
          const fastText = await this.runFastPath(plan);
          if (fastText !== null) {
            engineText = fastText;
            this.session = {
              engine,
              providerId: provider?.id || '',
              model: configuredModel,
              lastTask: task,
              lastSummary: fastText || 'Done.',
              messages: [],
            };
            this.finalize(engineText);
            return;
          }
        }
      }
      if (engine === 'direct' && provider) {
        model = this.pickModel(task, model);
        this.run.model = model;
      }
      if (engine === 'opencode') {
        const env = this.host.opencodeEnv();
        const recap = prevSession ? sessionRecap(prevSession) : '';
        const res = await runOpenCodeEngine(this, {
          model,
          task,
          mode,
          opencodePath: this.host.store.settings.opencodePath,
          workspaceDir: env.workspaceDir,
          mcpServerPath: env.mcpServerPath,
          electronExe: env.electronExe,
          bridgeUrl: env.bridgeUrl,
          bridgeToken: env.bridgeToken,
          systemPrompt: buildSystemPrompt(OPENCODE_TOOL_PREFIX, { attached: false, quickComms: isQuickCommsTask(task) }),
          ...(recap ? { recap } : {}),
        });
        engineText = res.finalText;
        if (!this.stopped) {
          this.session = {
            engine: 'opencode',
            providerId: '',
            model: configuredModel,
            lastTask: task,
            lastSummary: this.sessionSummary(engineText),
            messages: [],
          };
        }
      } else {
        if (!provider) throw new Error('No provider resolved for the direct engine.');
        const history = prevSession && prevSession.engine === 'direct' ? prevSession.messages : [];
        // Warm DNS/TLS/keep-alive while the initial screenshot is captured, then run the loop.
        try {
          this.host.prewarmChat?.(provider);
        } catch {
          /* best-effort */
        }
        const res = await runDirectEngine(this, {
          provider,
          model,
          task,
          mode,
          systemPrompt: buildSystemPrompt('', { quickComms: isQuickCommsTask(task) }),
          maxSteps: Math.max(5, this.host.store.settings.maxSteps || 30),
          run: this,
          ...(history.length ? { history } : {}),
        });
        engineText = res.finalText;
        if (!this.stopped) {
          const summary = this.sessionSummary(engineText);
          this.session = {
            engine: 'direct',
            providerId: provider.id,
            model: configuredModel,
            lastTask: task,
            lastSummary: summary,
            messages: this.buildSessionMessages(res.messages, summary),
          };
        }
      }
    } catch (e) {
      if (!this.stopped) this.engineError = errorMessage(e) || 'Unknown error';
    }
    this.finalize(engineText);
  }

  /** Summary of the turn just finished, used for follow-up recaps and the stored conversation. */
  private sessionSummary(engineText: string): string {
    return (this.finishInfo?.summary || engineText || this.run.summary || '').trim() || 'Done.';
  }

  /** Compact, image-free, sanitized conversation for follow-up context. */
  private buildSessionMessages(messages: LlmMessage[], summary: string): LlmMessage[] {
    try {
      let stored = stripHistoryImages(messages);
      const last = stored[stored.length - 1];
      if (!last || last.role !== 'assistant' || (last.toolCalls && last.toolCalls.length > 0)) {
        // The run ended through the finish tool (or similar) — close the turn with the summary.
        stored = [...stored, { role: 'assistant', content: summary, toolCalls: [] }];
      }
      compactOldToolText(stored);
      return sanitizeHistory(stored);
    } catch {
      return [];
    }
  }

  /** Fast/advanced model routing: use the configured fast model for simple tasks. */
  private pickModel(task: string, mainModel: string): string {
    const s = this.settings;
    const fast = (s.fastModel || '').trim();
    if (!s.smartRouting || !fast || fast === mainModel) return mainModel;
    return taskComplexity(task) === 'low' ? fast : mainModel;
  }

  /**
   * Run a deterministic plan of simple actions. Returns the summary text on success,
   * or null when the first action fails (so the AI engine can take over).
   */
  private async runFastPath(plan: FastAction[]): Promise<string | null> {
    this.addStep({ type: 'info', title: 'Fast path — local actions, no AI call', status: 'ok' });
    const done: string[] = [];
    for (let i = 0; i < plan.length; i++) {
      const action = plan[i];
      const before = action.name === 'open' ? await this.foregroundKey() : '';
      const res = await executeTool(this, action.name, action.args, { skipShot: true });
      if (res.isError) {
        if (done.length === 0) return null;
        this.finish(`Fast path stopped: ${res.text}`, 'blocked');
        return res.text;
      }
      if (action.name === 'open') {
        const next = plan[i + 1];
        // Only wait for the new window when the next step must type or press keys in it.
        if (next && (next.name === 'type' || next.name === 'key')) {
          // Adaptive wait: poll the foreground window instead of a fixed sleep.
          const deadline = Date.now() + 1400;
          while (Date.now() < deadline) {
            if (this.isStopped()) return '';
            const now = await this.foregroundKey();
            if (now && now !== before && !now.startsWith(selfProcessName() + '|')) break;
            await sleep(25);
          }
        }
      }
      done.push(this.describeFastAction(action));
    }
    if (this.isStopped()) return '';
    const summary = done.join('. ') + '.';
    if (!this.finishInfo) this.applyFastFinish(summary);
    return summary;
  }

  private applyFastFinish(summary: string): void {
    this.finish(summary, 'done');
  }

  /**
   * Paint a known scene in Paint with no model call: open Paint, wait for its window, find the
   * white canvas, then send all the mouse strokes in one draw call. Returns the summary text, or
   * null when Paint or its canvas was not found (the AI engine then takes over).
   */
  private async runPaint(scene: PaintSceneName): Promise<string | null> {
    const canvasFn = this.helper.canvas;
    if (typeof canvasFn !== 'function') return null;
    try {
      await this.helper.open({ target: 'Paint' });
    } catch {
      return null;
    }
    // Wait for Paint's window to come to the front.
    const deadline = Date.now() + 5000;
    let isPaint = false;
    while (Date.now() < deadline) {
      if (this.isStopped()) return '';
      const fg = await this.foregroundKey();
      if (/paint/i.test(fg)) {
        isPaint = true;
        break;
      }
      await sleep(40);
    }
    if (!isPaint) return null;
    this.addStep({ type: 'info', title: 'Fast path — painting in Paint, no AI call', status: 'ok' });
    // Let the window finish drawing, then find the canvas (retry briefly while it loads).
    let rect: { found: boolean; x: number; y: number; w: number; h: number } | null = null;
    for (let i = 0; i < 4; i++) {
      await sleep(i === 0 ? 260 : 180);
      if (this.isStopped()) return '';
      try {
        const c = await canvasFn.call(this.helper);
        if (c && c.found && c.w >= 120 && c.h >= 120) {
          rect = c;
          break;
        }
      } catch {
        /* try again */
      }
    }
    if (!rect) return null;
    // Preferred: render a full-color picture, put it on the clipboard and paste it into Paint.
    if (typeof this.helper.clipboardImage === 'function') {
      let tmp = '';
      try {
        let iw = Math.max(160, Math.min(1400, rect.w));
        let ih = Math.round((iw * 3) / 4);
        if (ih > rect.h) {
          ih = Math.max(120, rect.h);
          iw = Math.round((ih * 4) / 3);
        }
        const bmp = buildPaintBmp(scene, iw, ih);
        tmp = path.join(os.tmpdir(), `opensee-paint-${process.pid}-${Date.now().toString(36)}.bmp`);
        writeFileSync(tmp, bmp);
        await this.helper.clipboardImage({ path: tmp });
        // Click the canvas so Paint has focus, then paste, accept any enlarge prompt, and deselect.
        await this.helper.click({
          x: Math.round(rect.x + rect.w / 2),
          y: Math.round(rect.y + rect.h / 2),
          button: 'left',
          clicks: 1,
        });
        await sleep(60);
        await this.helper.key({ vks: [0x11, 0x56] });
        await sleep(500);
        await this.helper.key({ vks: [0x0d] });
        await sleep(120);
        await this.helper.key({ vks: [0x11, 0x44] });
        await sleep(80);
        if (this.isStopped()) return '';
        const pasted = `Opened Paint and painted ${PAINT_SCENE_LABELS[scene]}.`;
        this.addStep({
          type: 'tool',
          title: `Painted ${PAINT_SCENE_LABELS[scene]} in Paint`,
          detail: `Full-color picture, ${iw}×${ih}`,
          status: 'ok',
        });
        if (!this.finishInfo) this.applyFastFinish(pasted);
        return pasted;
      } catch {
        /* fall back to mouse strokes below */
      } finally {
        if (tmp) {
          try {
            unlinkSync(tmp);
          } catch {
            /* ignore */
          }
        }
      }
    }
    const shapes = buildPaintShapes(scene, rect);
    if (!shapes.length) return null;
    try {
      await this.helper.draw({ shapes });
    } catch {
      return null;
    }
    if (this.isStopped()) return '';
    const summary = `Opened Paint and painted ${PAINT_SCENE_LABELS[scene]}.`;
    this.addStep({ type: 'tool', title: `Painted ${PAINT_SCENE_LABELS[scene]} in Paint`, detail: `${shapes.length} strokes`, status: 'ok' });
    if (!this.finishInfo) this.applyFastFinish(summary);
    return summary;
  }

  private describeFastAction(a: FastAction): string {
    if (a.name === 'open') return `Opened ${String(a.args.target || '')}`;
    if (a.name === 'type') {
      const t = String(a.args.text || '');
      return `Typed "${t.length > 40 ? t.slice(0, 39) + '…' : t}"`;
    }
    if (a.name === 'key') {
      const repeat = Number(a.args.repeat);
      const combo = String(a.args.combo || '');
      return `Pressed ${combo}${Number.isFinite(repeat) && repeat > 1 ? ` ×${Math.round(repeat)}` : ''}`;
    }
    return `Waited ${a.args.ms ?? 800} ms`;
  }

  private async foregroundKey(): Promise<string> {
    try {
      const info = await this.host.helper.info();
      const fg = info.foreground;
      return fg ? `${(fg.process || '').toLowerCase()}|${fg.title || ''}` : '';
    } catch {
      return '';
    }
  }

  // ---------- user controls ----------

  pause(reason: 'user' | 'hands-off' = 'user'): void {
    if (this.stateStatus() !== 'running') return;
    this.paused = true;
    this.run.pauseReason = reason;
    this.run.status = 'paused';
    this.run.stream = '';
    this.clearEmitTimer();
    this.emitRing('paused');
    this.emitNow();
  }

  resume(): void {
    if (this.run.status !== 'paused') return;
    this.paused = false;
    this.run.pauseReason = null;
    this.run.status = 'running';
    this.run.activity = 'Resuming…';
    this.lastOwnInputAt = Date.now();
    this.emitRing('running');
    for (const r of this.resumeWaiters.splice(0)) r();
    this.emitNow();
  }

  stop(): void {
    if (this.finalized || this.stopped) return;
    const s = this.run.status;
    if (!(s === 'running' || s === 'paused' || s === 'awaiting')) return;
    this.stopped = true;
    this.paused = false;
    this.run.stream = '';
    this.clearEmitTimer();
    for (const cb of this.stopCbs.splice(0)) {
      try {
        cb();
      } catch {
        /* ignore */
      }
    }
    this.rejectPending(new StopError());
    for (const r of this.resumeWaiters.splice(0)) r();
    this.emitNow();
  }

  /** Deliver the user's answer to a pending ask() question. */
  answerAsk(text: string): boolean {
    const p = this.pending;
    if (!p || p.kind !== 'question') return false;
    const answer = String(text ?? '').trim();
    if (!answer) return false;
    this.pending = null;
    this.run.ask = null;
    p.resolve(answer);
    return true;
  }

  /** Deliver the user's decision to a pending risk confirmation. */
  decideRisk(decision: RiskDecision): boolean {
    const p = this.pending;
    if (!p || p.kind !== 'risk') return false;
    if (decision !== 'allow' && decision !== 'allow_run' && decision !== 'deny') return false;
    this.pending = null;
    this.run.ask = null;
    p.resolve(decision);
    return true;
  }

  private stateStatus() {
    return this.run.status;
  }

  private rejectPending(err: Error): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    this.run.ask = null;
    try {
      p.reject(err);
    } catch {
      /* ignore */
    }
  }

  private finalize(engineText: string): void {
    if (this.finalized) return;
    this.finalized = true;
    this.stopWatchdog();
    this.clearEmitTimer();
    if (this.emitTimer) clearTimeout(this.emitTimer);
    this.emitTimer = null;
    this.rejectPending(new StopError());
    for (const r of this.resumeWaiters.splice(0)) r();

    const st = this.run;
    st.endedAt = Date.now();
    st.durationMs = Math.max(0, st.endedAt - st.startedAt);
    st.stream = '';
    st.activity = '';
    st.ask = null;

    if (this.stopped) {
      // An interrupted task has no usable conversation for follow-ups ("what else?").
      this.session = null;
      st.status = 'stopped';
      st.outcome = 'stopped';
      st.pauseReason = null;
      st.summary = '';
      st.steps.push({
        id: this.nextStepId(),
        type: 'info',
        title: 'Stopped by the user',
        status: 'ok',
        at: st.endedAt,
      });
    } else if (this.engineError) {
      st.status = 'error';
      st.outcome = 'failed';
      st.pauseReason = null;
      st.error = this.engineError;
      st.steps.push({
        id: this.nextStepId(),
        type: 'error',
        title: 'Run failed',
        detail: this.engineError,
        status: 'error',
        at: st.endedAt,
      });
    } else {
      if (!this.finishInfo) {
        const text = engineText.trim();
        this.applyFinish(text || 'Finished.', 'done');
      }
      st.status = 'done';
      st.outcome = this.finishInfo!.status;
      st.summary = this.finishInfo!.summary;
      st.pauseReason = null;
    }
    st.metrics = { ...this.metrics };
    if (this.metrics.modelCalls > 0 || this.metrics.observeMs > 0) {
      const sec = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
      st.steps.push({
        id: this.nextStepId(),
        type: 'info',
        title: `Latency: ${sec(this.metrics.modelMs)} in ${this.metrics.modelCalls} model call${this.metrics.modelCalls === 1 ? '' : 's'} · screen ${sec(this.metrics.observeMs)} · actions ${sec(this.metrics.actionMs)} · total ${sec(st.durationMs)}`,
        status: 'ok',
        at: st.endedAt,
      });
    }
    st.stepsCount = st.steps.filter(
      (s) =>
        s.type === 'tool' ||
        s.type === 'plan' ||
        s.type === 'guide' ||
        s.type === 'error' ||
        s.type === 'message' ||
        s.type === 'ask' ||
        s.type === 'risk',
    ).length;

    const histStatus: HistoryRecord['status'] =
      st.status === 'stopped'
        ? 'stopped'
        : st.status === 'error'
          ? 'error'
          : st.outcome === 'blocked'
            ? 'blocked'
            : st.outcome === 'failed'
              ? 'failed'
              : 'done';
    try {
      this.host.store.pushHistory({
        id: st.id || `run_${st.startedAt}`,
        task: st.task,
        mode: st.mode,
        engine: st.engine,
        model: st.model,
        status: histStatus,
        summary: st.summary || st.error || '',
        startedAt: st.startedAt,
        endedAt: st.endedAt,
        steps: st.stepsCount,
      });
    } catch {
      /* history is best-effort */
    }

    const ring: RingState =
      st.status === 'error' || st.outcome === 'failed' ? 'error' : st.status === 'done' && st.outcome === 'done' ? 'done' : 'idle';
    this.emitRing(ring);
    try {
      this.host.hideGuide();
    } catch {
      /* ignore */
    }
    void this.releaseFocusIfOurs();
    this.emitNow();
  }

  private async releaseFocusIfOurs(): Promise<void> {
    try {
      const info = await this.host.helper.info();
      const fp = (info.foreground?.process || '').toLowerCase();
      if (fp && fp === selfProcessName()) await this.host.helper.restore();
    } catch {
      /* ignore */
    }
  }

  destroy(): void {
    this.stopWatchdog();
    this.clearEmitTimer();
    if (this.emitTimer) clearTimeout(this.emitTimer);
    this.emitTimer = null;
    this.stopped = true;
    for (const cb of this.stopCbs.splice(0)) {
      try {
        cb();
      } catch {
        /* ignore */
      }
    }
    this.rejectPending(new StopError());
    for (const r of this.resumeWaiters.splice(0)) r();
    this.clearInk();
  }

  // ---------- ToolRun ----------

  async checkpoint(): Promise<void> {
    while (true) {
      if (this.stopped) throw new StopError();
      if (!this.paused) return;
      await new Promise<void>((resolve) => this.resumeWaiters.push(resolve));
    }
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

  private nextStepId(): string {
    return `s${++this.stepSeq}`;
  }

  addStep(step: { type: StepType; title: string; detail?: string; status?: StepStatus }): StepView {
    const view: StepView = {
      id: this.nextStepId(),
      type: step.type,
      title: step.title,
      at: Date.now(),
      ...(step.detail ? { detail: step.detail } : {}),
      ...(step.status ? { status: step.status } : {}),
    };
    this.run.steps.push(view);
    // Keep long logs bounded for IPC/rendering.
    if (this.run.steps.length > 400) this.run.steps.splice(1, this.run.steps.length - 400);
    this.emitSoon();
    return view;
  }

  private updateStep(id: string, patch: Partial<Pick<StepView, 'status' | 'detail' | 'title'>>): void {
    const s = this.run.steps.find((x) => x.id === id);
    if (!s) return;
    if (patch.status !== undefined) s.status = patch.status;
    if (patch.detail !== undefined) s.detail = patch.detail;
    if (patch.title !== undefined) s.title = patch.title;
    this.emitSoon();
  }

  setActivity(text: string): void {
    const t = String(text ?? '');
    if (this.run.activity === t) return;
    this.run.activity = t;
    this.emitSoon();
  }

  markOwnInput(): void {
    this.lastOwnInputAt = Date.now();
  }

  async askUser(question: string, options?: string[]): Promise<string> {
    await this.checkpoint();
    if (this.stopped) throw new StopError();
    const id = `ask_${++this.askSeq}_${Date.now().toString(36)}`;
    const opts = Array.isArray(options) && options.length ? options.slice(0, 6) : undefined;
    const step = this.addStep({
      type: 'ask',
      title: question,
      detail: opts ? `Options: ${opts.join(' · ')}` : undefined,
      status: 'pending',
    });
    const ask: AskView = { id, kind: 'question', question, ...(opts ? { options: opts } : {}) };
    this.run.ask = ask;
    this.run.status = 'awaiting';
    this.run.activity = '';
    this.run.stream = '';
    this.emitRing('paused');
    this.emitNow();
    try {
      const answer = await new Promise<string>((resolve, reject) => {
        this.pending = { id, kind: 'question', stepId: step.id, resolve, reject };
      });
      this.updateStep(step.id, { status: 'ok', detail: `You answered: ${answer.slice(0, 300)}` });
      return answer;
    } catch (e) {
      this.updateStep(step.id, { status: 'denied' });
      throw e;
    } finally {
      if (this.pending?.id === id) this.pending = null;
      if (!this.stopped && !this.finalized) {
        this.run.ask = null;
        if (this.run.status === 'awaiting') {
          this.run.status = this.paused ? 'paused' : 'running';
          this.lastOwnInputAt = Date.now();
          this.emitRing(this.paused ? 'paused' : 'running');
        }
      }
      this.emitNow();
    }
  }

  async confirmRisk(risk: RiskAssessment): Promise<RiskDecision> {
    await this.checkpoint();
    if (this.stopped) throw new StopError();
    const id = `risk_${++this.askSeq}_${Date.now().toString(36)}`;
    const step = this.addStep({
      type: 'risk',
      title: `Approve: ${risk.label}`,
      detail: risk.reason,
      status: 'pending',
    });
    const ask: AskView = {
      id,
      kind: 'risk',
      question: `Allow “${risk.label}”?`,
      detail: `${risk.reason}.`,
      options: ['Allow once', 'Allow for this run', 'Deny'],
    };
    this.run.ask = ask;
    this.run.status = 'awaiting';
    this.run.activity = '';
    this.run.stream = '';
    this.emitRing('paused');
    this.emitNow();
    try {
      const decision = await new Promise<RiskDecision>((resolve, reject) => {
        this.pending = { id, kind: 'risk', stepId: step.id, resolve, reject };
      });
      this.updateStep(
        step.id,
        decision === 'deny'
          ? { status: 'denied', detail: `Denied — ${risk.reason}` }
          : {
              status: 'ok',
              detail: `${decision === 'allow_run' ? 'Allowed for this run' : 'Allowed once'} — ${risk.reason}`,
            },
      );
      return decision;
    } catch (e) {
      this.updateStep(step.id, { status: 'denied' });
      throw e;
    } finally {
      if (this.pending?.id === id) this.pending = null;
      if (!this.stopped && !this.finalized) {
        this.run.ask = null;
        if (this.run.status === 'awaiting') {
          this.run.status = this.paused ? 'paused' : 'running';
          this.lastOwnInputAt = Date.now();
          this.emitRing(this.paused ? 'paused' : 'running');
        }
      }
      this.emitNow();
    }
  }

  isRiskyAllowed(key: string): boolean {
    return this.riskyAllowed.has(key);
  }
  allowRisk(key: string): void {
    this.riskyAllowed.add(key);
  }

  highlight(physX: number, physY: number, label: string): void {
    try {
      const dip = this.host.toDip(physX, physY);
      this.host.showGuide({ x: dip.x, y: dip.y, label });
    } catch {
      /* ignore */
    }
  }

  // ---------- ink annotations (ToolRun.annotate) ----------

  /** Remove every on-screen annotation (new task, new conversation, or shutdown). */
  private clearInk(): void {
    if (!this.inkScene.shapes.length) return;
    this.inkScene = { rev: this.inkScene.rev + 1, shapes: [] };
    try {
      this.host.showInk(this.inkScene);
    } catch {
      /* ignore */
    }
  }

  /**
   * Add/replace/clear annotations. Draft shapes arrive in pixels of `shot`; map each point to
   * global DIP through the host's physical→DIP conversion and keep the merged scene for later calls.
   */
  annotate(ink: InkBatch, shot: ShotInfo | null): InkApplyResult {
    const wipe = ink.clear || ink.replace;
    const drafts = ink.shapes;
    if (drafts.length && !shot) throw new Error('A screenshot is needed to place annotations.');
    const added: InkShape[] = [];
    if (drafts.length && shot) {
      const toDip = (px: number, py: number): { x: number; y: number } => this.host.toDip(px, py);
      // Probe the display's DIP-per-physical-pixel scale at the screenshot center (1000 px each axis).
      const cx = Math.round(shot.originX + shot.imgW / 2 / shot.scale);
      const cy = Math.round(shot.originY + shot.imgH / 2 / shot.scale);
      let perPhys = 1;
      try {
        const base = this.host.toDip(cx, cy);
        const hx = this.host.toDip(cx + 1000, cy);
        const vy = this.host.toDip(cx, cy + 1000);
        const sx = Math.abs(hx.x - base.x) / 1000;
        const sy = Math.abs(vy.y - base.y) / 1000;
        if (sx > 0 && sy > 0) perPhys = (sx + sy) / 2;
        else if (sx > 0) perPhys = sx;
        else if (sy > 0) perPhys = sy;
      } catch {
        /* fall back to 1 DIP per physical pixel */
      }
      // DIPs per screenshot pixel (screenshots are downscaled by shot.scale).
      const perShotPx = perPhys / Math.max(0.01, shot.scale);
      const mapper: InkMapper = {
        point: (p: InkPoint) => shotPointToDip(shot, p, toDip),
        length: (px: number) => px * perShotPx,
      };
      const startMarker = wipe ? 0 : maxInkMarker(this.inkScene.shapes);
      added.push(
        ...buildInkShapes(drafts, mapper, {
          color: ink.color,
          startMarker,
          nextId: () => `ink_${++this.inkSeq}`,
        }),
      );
    }
    const prev = this.inkScene;
    const merged = mergeInkScene(prev, added, { clear: wipe });
    const changed = merged.scene !== prev;
    if (changed) {
      this.inkScene = merged.scene;
      try {
        this.host.showInk(this.inkScene);
      } catch {
        /* ignore */
      }
    }
    return {
      added: added.length,
      removed: merged.removed,
      cleared: merged.cleared,
      total: this.inkScene.shapes.length,
      changed,
    };
  }

  finish(summary: string, status: 'done' | 'blocked' | 'failed'): void {
    if (this.finishInfo || this.stopped || this.finalized) return;
    this.applyFinish(summary, status);
    this.run.stream = '';
    this.run.activity = '';
    this.clearEmitTimer();
    this.emitNow();
    for (const cb of this.finishedCbs.splice(0)) {
      try {
        cb();
      } catch {
        /* ignore */
      }
    }
  }

  private applyFinish(summary: string, status: FinalOutcome): void {
    const text = String(summary ?? '').trim() || 'Done.';
    this.finishInfo = { summary: text, status };
    this.run.summary = text;
    this.run.outcome = status;
    this.run.activity = '';
    this.run.steps.push({
      id: this.nextStepId(),
      type: 'result',
      title: status === 'done' ? 'Finished' : status === 'blocked' ? 'Needs your input' : 'Could not finish',
      detail: text,
      status: status === 'failed' ? 'error' : 'ok',
      at: Date.now(),
    });
  }

  // ---------- engine ctx ----------

  recordModel(ms: number): void {
    this.metrics.modelCalls++;
    this.metrics.modelMs += Math.max(0, ms);
  }

  recordTool(ms: number): void {
    this.metrics.toolMs += Math.max(0, ms);
  }

  isFinished(): boolean {
    return Boolean(this.finishInfo);
  }

  onStop(cb: () => void): void {
    if (this.stopped) {
      try {
        cb();
      } catch {
        /* ignore */
      }
      return;
    }
    this.stopCbs.push(cb);
  }

  onFinished(cb: () => void): void {
    if (this.finishInfo) {
      try {
        cb();
      } catch {
        /* ignore */
      }
      return;
    }
    this.finishedCbs.push(cb);
  }

  addAssistantText(text: string, partId?: string): void {
    const t = String(text ?? '').trim();
    if (!t) return;
    if (partId) {
      if (this.seenParts.has(partId)) return;
      this.seenParts.add(partId);
    }
    this.run.steps.push({
      id: this.nextStepId(),
      type: 'message',
      title: t.length > 700 ? t.slice(0, 699) + '…' : t,
      detail: t.length > 700 ? t : undefined,
      at: Date.now(),
    });
    this.emitSoon();
  }

  streamDelta(delta: string): void {
    if (!delta || this.run.status !== 'running') return;
    const next = this.run.stream + delta;
    this.run.stream = next.length > 1400 ? next.slice(-1400) : next;
    this.emitSoon();
  }

  endStream(): void {
    if (!this.run.stream) return;
    this.run.stream = '';
    this.emitSoon();
  }

  // ---------- emit helpers ----------

  private emitNow(): void {
    this.clearEmitTimer();
    try {
      this.host.changed();
    } catch {
      /* ignore */
    }
  }

  private emitSoon(): void {
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      try {
        this.host.changed();
      } catch {
        /* ignore */
      }
    }, 30);
  }

  private clearEmitTimer(): void {
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
  }

  private emitRing(state: RingState): void {
    try {
      this.host.ring(state);
    } catch {
      /* ignore */
    }
  }

  // ---------- hands-off watchdog ----------

  private startWatchdog(): void {
    this.stopWatchdog();
    this.watchTimer = setInterval(() => {
      void this.watchdogTick();
    }, WATCHDOG_INTERVAL_MS);
    // Do not keep Node alive just for the watchdog (tests / shutdown).
    (this.watchTimer as { unref?: () => void }).unref?.();
  }

  private stopWatchdog(): void {
    if (this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = null;
    }
  }

  private async watchdogTick(): Promise<void> {
    if (this.watchBusy || this.finalized || this.stopped) return;
    if (this.run.status !== 'running' || this.paused) return;
    if (!this.host.store.settings.handsOff) return;
    if (Date.now() - this.lastOwnInputAt < HANDS_OFF_GRACE_MS) return;
    this.watchBusy = true;
    try {
      const info = await this.host.helper.info();
      if (this.finalized || this.stopped || this.paused || this.run.status !== 'running') return;
      if (!this.host.store.settings.handsOff) return;
      const fp = (info.foreground?.process || '').toLowerCase();
      // The user interacting with openSee's own overlay is not "taking over the computer".
      if (fp && fp === selfProcessName()) return;
      const idle = typeof info.idleMs === 'number' ? info.idleMs : null;
      if (idle != null && idle >= 0 && idle < HANDS_OFF_IDLE_MS) {
        this.pause('hands-off');
      }
    } catch {
      /* helper unavailable — ignore this tick */
    } finally {
      this.watchBusy = false;
    }
  }

  // ---------- helper proxy: hand focus back to the real app before physical input ----------

  private async ensureTargetFocus(): Promise<void> {
    // Consecutive commands in one action/batch happen within milliseconds; nothing steals OS
    // foreground between them except our own open/restore (which invalidate this cache).
    if (Date.now() - this.focusCheckAt < 250) return;
    this.focusCheckAt = Date.now();
    try {
      const info = await this.host.helper.info();
      const fp = (info.foreground?.process || '').toLowerCase();
      if (fp && fp === selfProcessName()) {
        await this.host.helper.restore();
        this.focusCheckAt = Date.now();
      }
    } catch {
      this.focusCheckAt = 0;
    }
  }

  private buildHelperProxy(h: HelperLike): HelperLike {
    const before = () => this.ensureTargetFocus();
    const timed = async <T>(bucket: 'observeMs' | 'actionMs', fn: () => Promise<T>): Promise<T> => {
      const t = Date.now();
      try {
        return await fn();
      } finally {
        this.metrics[bucket] += Date.now() - t;
      }
    };
    const proxy: HelperLike = {
      info: () => timed('observeMs', () => h.info()),
      shot: (o) =>
        timed('observeMs', async () => {
          await before();
          try {
            this.host.hideForCapture?.();
            await sleep(2);
            return await h.shot(o);
          } finally {
            this.host.showAfterCapture?.();
          }
        }),
      uia: (o) =>
        timed('observeMs', async () => {
          await before();
          return h.uia(o);
        }),
      windows: () => h.windows(),
      remember: (p) => h.remember(p),
      restore: async () => {
        this.focusCheckAt = 0;
        const res = await h.restore();
        this.focusCheckAt = Date.now();
        return res;
      },
      move: (a) =>
        timed('actionMs', async () => {
          await before();
          return h.move(a);
        }),
      click: (a) =>
        timed('actionMs', async () => {
          await before();
          return h.click(a);
        }),
      drag: (a) =>
        timed('actionMs', async () => {
          await before();
          return h.drag(a);
        }),
      scroll: (a) =>
        timed('actionMs', async () => {
          await before();
          return h.scroll(a);
        }),
      type: (a) =>
        timed('actionMs', async () => {
          await before();
          return h.type(a);
        }),
      key: (a) =>
        timed('actionMs', async () => {
          await before();
          return h.key(a);
        }),
      draw: (a) =>
        timed('actionMs', async () => {
          await before();
          return h.draw(a);
        }),
      open: (a) =>
        timed('actionMs', async () => {
          await before();
          try {
            return await h.open(a);
          } finally {
            // A launched app may take or lose the foreground; re-check before the next command.
            this.focusCheckAt = 0;
          }
        }),
      ...(typeof h.canvas === 'function'
        ? {
            canvas: () =>
              timed('observeMs', async () => {
                await before();
                return h.canvas!();
              }),
          }
        : {}),
      ...(typeof h.clipboardImage === 'function'
        ? {
            clipboardImage: (a: { path: string }) =>
              timed('actionMs', async () => {
                await before();
                return h.clipboardImage!(a);
              }),
          }
        : {}),
      dispose: () => {
        /* the runner does not own the helper's lifetime */
      },
    };
    // Background screen-change monitor passthroughs (passive, no focus changes or screenshots).
    if (typeof h.watchStart === 'function') {
      const watchStart = h.watchStart.bind(h);
      proxy.watchStart = (o) => watchStart(o);
    }
    if (typeof h.watchStop === 'function') {
      const watchStop = h.watchStop.bind(h);
      proxy.watchStop = () => watchStop();
    }
    if (typeof h.watchState === 'function') {
      const watchState = h.watchState.bind(h);
      proxy.watchState = () => watchState();
    }
    if (typeof h.observe === 'function') {
      const observe = h.observe.bind(h);
      proxy.observe = (o) =>
        timed('observeMs', async () => {
          await before();
          try {
            this.host.hideForCapture?.();
            await sleep(2);
            return await observe(o);
          } finally {
            this.host.showAfterCapture?.();
          }
        });
    }
    return proxy;
  }
}
