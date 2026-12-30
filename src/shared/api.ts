// Typed contract between the preload bridge (window.openSee) and the renderer windows.
import type { InkPayload } from './ink';
import type {
  AppState,
  GuideShow,
  IntegrationStatus,
  Mode,
  OpencodeStatus,
  ProviderInput,
  ProviderKind,
  PublicProvider,
  RingState,
  RiskDecision,
  Settings,
} from './types';

export interface OverlayUiState {
  /** Top bar is open (false = mascot icon only). */
  expanded: boolean;
  /** Full panel is open (false while only the top bar is shown). */
  panel: boolean;
  /** Cursor is over the interactive area, so clicks/keyboard reach the overlay. */
  hit: boolean;
  visible: boolean;
}

export interface ActionResult {
  ok: boolean;
  error?: string;
}

export interface ProviderTestInput {
  id?: string;
  label: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey?: string;
  preset?: string;
}

export interface ProviderResult {
  ok: boolean;
  error?: string;
  providerId?: string;
  models?: string[];
  /** Set when the provider was saved but listing models failed. */
  warning?: string;
}

/** Visual feedback events for the always-on-top agent cursor overlay. */
/** Result of a voice-command transcription request. */
export interface VoiceResult {
  ok: boolean;
  text?: string;
  error?: string;
  provider?: string;
}

/** Result of a spoken-reply request (active provider voice, or Gemini TTS). Audio is base64. */
export interface SpeakResult {
  ok: boolean;
  audioBase64?: string;
  mime?: string;
  error?: string;
  provider?: string;
  /** True when audio was already delivered in chunks (see onSpeakChunk). */
  streamed?: boolean;
  /** True when the reply was stopped/cancelled before it finished. */
  cancelled?: boolean;
}

export interface LiveStartResult {
  ok: boolean;
  error?: string;
  /** PCM16 mono sample rate the renderer should send microphone audio at. */
  inputRate?: number;
  /** Provider/model that answered the live session. */
  provider?: string;
}

export type LiveVoiceStatus = 'connecting' | 'listening' | 'speaking' | 'working';

export type LiveEvent =
  | { kind: 'audio'; audioBase64: string; sampleRate: number }
  | { kind: 'status'; status: LiveVoiceStatus }
  | { kind: 'input-text'; text: string; final?: boolean }
  | { kind: 'output-text'; text: string }
  | { kind: 'interrupted' }
  | { kind: 'error'; error: string }
  | { kind: 'closed' };

/** One streamed PCM16 audio chunk of a spoken reply. */
export interface SpeakChunk {
  audioBase64: string;
  sampleRate: number;
  /** Echo of the request token passed to speakText, to ignore stale chunks. */
  requestId?: string;
}

export interface CursorEvent {
  kind: 'glide' | 'click' | 'typing' | 'typed' | 'label';
  /** Display-local DIP coordinates. */
  x?: number;
  y?: number;
  fromX?: number;
  fromY?: number;
  toX?: number;
  toY?: number;
  durationMs?: number;
  button?: string;
  index?: number;
  count?: number;
  chars?: number;
  /** Typing snippet (typing) or on-screen label text (label). */
  text?: string;
}

export interface RunStartOptions {
  /** Continue from the previous run's conversation ("what else?" follow-ups). */
  followUp?: boolean;
}

export interface OpenSeeApi {
  getState(): Promise<AppState>;
  onState(cb: (state: AppState) => void): () => void;

  // ---- overlay ----
  onOverlay(cb: (state: OverlayUiState) => void): () => void;
  onRing(cb: (state: RingState) => void): () => void;
  onGuide(cb: (guide: GuideShow | null) => void): () => void;
  onCursor(cb: (event: CursorEvent) => void): () => void;
  /** Ink annotations to draw on this display (scene in global DIP + this display's bounds). */
  onInk(cb: (payload: InkPayload) => void): () => void;
  runStart(task: string, mode: Mode, opts?: RunStartOptions): Promise<ActionResult>;
  /** Forget the previous conversation so the next task starts fresh. */
  runNew(): Promise<void>;
  runPause(): Promise<void>;
  runResume(): Promise<void>;
  runStop(): Promise<void>;
  runAnswer(text: string): Promise<boolean>;
  runRisk(decision: RiskDecision): Promise<boolean>;
  /** Transcribe a short WAV voice clip (base64) into command text. */
  transcribeAudio(audioBase64: string, mime?: string): Promise<VoiceResult>;
  /** Speak a reply with the active provider's voice. Returns base64 audio, or streams chunks. */
  speakText(text: string, requestId?: string): Promise<SpeakResult>;
  /** Stop any in-flight spoken reply synthesis so it does not keep using the network. */
  cancelSpeech(): void;
  /** Streamed PCM16 audio chunks for a spoken reply (arrives before speakText resolves). */
  onSpeakChunk(cb: (chunk: SpeakChunk) => void): () => void;
  /** Start a realtime live-voice session (continuous mic streaming, no transcription step). */
  startLive(mode: Mode): Promise<LiveStartResult>;
  /** Send one base64 PCM16 microphone chunk to the active live-voice session. */
  sendLiveAudio(audioBase64: string): void;
  /** End the active live-voice session. */
  stopLive(): void;
  /** Live-voice events: model audio, status, transcripts, interruptions and errors. */
  onLiveEvent(cb: (event: LiveEvent) => void): () => void;
  /** Quit openSee completely (same as the tray "Quit" item). */
  quitApp(): void;
  /** Fired when the global voice hotkey is pressed. */
  onVoiceToggle(cb: () => void): () => void;
  /** Fired when voice capture should be aborted immediately (e.g. Esc Esc). */
  onVoiceCancel(cb: () => void): () => void;
  overlayCollapse(): void;
  overlayExpand(focusInput?: boolean): void;
  overlayBar(): void;
  overlayHide(): void;
  /** Begin/end moving the overlay window from a custom drag handle. */
  overlayDragStart(): void;
  overlayDragEnd(): void;

  // ---- settings ----
  updateSettings(patch: Partial<Settings>): Promise<Settings>;
  saveProvider(input: ProviderInput): Promise<ProviderResult>;
  testProvider(input: ProviderTestInput): Promise<ProviderResult>;
  removeProvider(id: string): Promise<{ ok: boolean; providers: PublicProvider[] }>;
  refreshModels(id: string): Promise<{ ok: boolean; models: string[]; error?: string }>;
  refreshOpencode(): Promise<OpencodeStatus>;
  connectIntegration(): Promise<{ ok: boolean; integration: IntegrationStatus }>;
  disconnectIntegration(): Promise<{ ok: boolean; integration: IntegrationStatus }>;
  clearHistory(): Promise<void>;
  openSettings(section?: string): void;
  openExternal(url: string): void;
  hideSettings(): void;
  onNavigate(cb: (section: string) => void): () => void;
  onFocusInput(cb: () => void): () => void;
}

declare global {
  interface Window {
    openSee: OpenSeeApi;
  }
}
