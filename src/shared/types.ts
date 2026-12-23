// Shared types used by the main process, preload, MCP server and renderer.

export type Mode = 'act' | 'dry' | 'guide';
export type EngineKind = 'direct' | 'opencode';
export type ProviderKind = 'openai' | 'anthropic';

export interface Settings {
  onboarded: boolean;
  theme: 'light' | 'dark';
  engine: EngineKind;
  defaultMode: Mode;
  providerId: string;
  model: string;
  opencodeModel: string;
  opencodePath: string;
  confirmRisky: boolean;
  confirmAll: boolean;
  handsOff: boolean;
  autoCollapse: boolean;
  launchAtLogin: boolean;
  maxSteps: number;
  /** Optional faster/cheaper model used for simple tasks (empty = same model). */
  fastModel: string;
  /** Use fastModel for simple tasks and the main model for hard ones. */
  smartRouting: boolean;
  /** Run simple, predictable tasks locally without an AI call. */
  fastPath: boolean;
  /** Global shortcut that starts or stops voice listening ("Off" disables it). */
  voiceHotkey: string;
}

export const DEFAULT_SETTINGS: Settings = {
  onboarded: false,
  theme: 'light',
  engine: 'opencode',
  defaultMode: 'act',
  providerId: '',
  model: '',
  opencodeModel: 'opencode/nemotron-3.5-super-vl-free',
  opencodePath: '',
  confirmRisky: true,
  confirmAll: false,
  handsOff: true,
  autoCollapse: true,
  launchAtLogin: false,
  maxSteps: 30,
  fastModel: '',
  smartRouting: true,
  fastPath: true,
  voiceHotkey: 'Ctrl+Alt+V',
};

export interface ProviderConfig {
  id: string;
  label: string;
  kind: ProviderKind;
  baseUrl: string;
  preset?: string;
  addedAt: number;
}

export interface ProviderInput {
  id?: string;
  label: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey?: string;
  clearKey?: boolean;
  preset?: string;
}

export interface PublicProvider extends ProviderConfig {
  hasKey: boolean;
  keyHint?: string;
  models: string[];
}

export type RunStatus = 'idle' | 'running' | 'paused' | 'awaiting' | 'done' | 'stopped' | 'error';
export type Outcome = 'done' | 'blocked' | 'failed' | 'stopped';
export type StepType = 'task' | 'tool' | 'plan' | 'guide' | 'message' | 'result' | 'info' | 'error' | 'ask' | 'risk';
export type StepStatus = 'ok' | 'error' | 'denied' | 'pending' | 'planned';

export interface StepView {
  id: string;
  type: StepType;
  title: string;
  detail?: string;
  status?: StepStatus;
  at: number;
}

export interface AskView {
  id: string;
  kind: 'question' | 'risk';
  question: string;
  detail?: string;
  options?: string[];
}

export interface RunView {
  id: string | null;
  status: RunStatus;
  task: string;
  mode: Mode;
  engine: EngineKind;
  model: string;
  steps: StepView[];
  ask: AskView | null;
  summary: string;
  outcome: Outcome | null;
  activity: string;
  stream: string;
  pauseReason: 'user' | 'hands-off' | null;
  error: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  stepsCount: number;
  /** Latency breakdown for the last run. */
  metrics?: RunMetrics;
}

export interface RunMetrics {
  modelCalls: number;
  modelMs: number;
  observeMs: number;
  actionMs: number;
  toolMs: number;
}

export function emptyRun(mode: Mode = 'act'): RunView {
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
  };
}

export interface HistoryRecord {
  id: string;
  task: string;
  mode: Mode;
  engine: EngineKind;
  model: string;
  status: 'done' | 'blocked' | 'failed' | 'stopped' | 'error';
  summary: string;
  startedAt: number;
  endedAt: number;
  steps: number;
}

export interface OpencodeStatus {
  installed: boolean;
  version: string;
  path: string;
  models: string[];
  checking: boolean;
  error?: string;
  serviceUrl?: string;
}

export interface IntegrationStatus {
  connected: boolean;
  configPath: string;
  error?: string;
}

export type RingState = 'idle' | 'running' | 'paused' | 'done' | 'error';

export interface AppState {
  run: RunView;
  settings: Settings;
  providers: PublicProvider[];
  history: HistoryRecord[];
  opencode: OpencodeStatus;
  integration: IntegrationStatus;
  version: string;
  activeProviderReady: boolean;
}

export type RiskDecision = 'allow' | 'allow_run' | 'deny';

export interface GuideShow {
  x: number;
  y: number;
  label: string;
}

// ---- MCP tool result shape (what the bridge returns and the MCP server forwards) ----
export type McpContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface McpToolResult {
  content: McpContent[];
  isError?: boolean;
}

export interface ToolImage {
  data: string;
  mime: string;
}

export interface ToolExecResult {
  text: string;
  image?: ToolImage;
  isError?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Provider-specific data that must be sent back with the call (e.g. Gemini thought_signature). */
  extraContent?: Record<string, unknown>;
}

// Screenshot facts returned by the desktop helper.
export interface ShotInfo {
  image: string;
  mime: string;
  originX: number;
  originY: number;
  screenW: number;
  screenH: number;
  imgW: number;
  imgH: number;
  scale: number;
}

export interface ForegroundInfo {
  hwnd: number;
  title: string;
  process: string;
  className?: string;
  minimized?: boolean;
  foreground?: boolean;
}

export interface HelperInfo {
  screen: { x: number; y: number; w: number; h: number };
  monitors: Array<{ x: number; y: number; w: number; h: number; primary: boolean }>;
  cursor: { x: number; y: number };
  pid: number;
  idleMs?: number;
  foreground?: ForegroundInfo;
  remembered?: ForegroundInfo;
}

export interface UiaElement {
  role: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  focused?: boolean;
  value?: string;
}

export interface UiaResult {
  hwnd: number;
  title: string;
  className?: string;
  text: string;
  elements: UiaElement[];
  count: number;
  truncated: boolean;
  focused?: UiaElement;
}

export interface WindowSummary {
  hwnd: number;
  title: string;
  process: string;
  x: number;
  y: number;
  w: number;
  h: number;
  minimized?: boolean;
}
