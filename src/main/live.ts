// Realtime live voice: one always-on WebSocket to a speech-to-speech model
// (Google Gemini Live or OpenAI Realtime). The microphone audio is streamed
// straight into the model and its spoken answer streams straight back, so Live
// mode never records a clip and never calls the batch transcription endpoint.
// The realtime model drives desktop work through function calls into Runner.
import WebSocket from 'ws';
import type { LiveEvent, LiveStartResult } from '../shared/api';
import type { Mode, RiskDecision, RunView } from '../shared/types';
import type { Runner } from './runner';
import type { Store } from './store';
import { geminiApiBase, isGeminiProvider, isOpenAiProvider, type VoiceProvider } from './voice';

export type LiveProtocol = 'gemini' | 'openai';

export interface LiveTarget {
  id: string;
  label: string;
  protocol: LiveProtocol;
  baseUrl: string;
  apiKey: string;
  models: string[];
}

export interface LiveToolDecl {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export const LIVE_TOOL_DECLS: LiveToolDecl[] = [
  {
    name: 'run_task',
    description:
      'Start a desktop task on the user\'s computer (open apps, click, type, browse, read the screen). ' +
      'Pass one clear, self-contained request in plain language. Returns immediately; the task runs in the background.',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'The complete request for the desktop agent.' },
      },
      required: ['task'],
    },
  },
  {
    name: 'stop_task',
    description: 'Stop the desktop task that is currently running.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'answer_task',
    description: 'Answer a question that the running desktop task asked the user.',
    parameters: {
      type: 'object',
      properties: {
        answer: { type: 'string', description: 'The user\'s answer.' },
      },
      required: ['answer'],
    },
  },
  {
    name: 'decide_risk',
    description: 'Approve or deny a risky action the running desktop task is waiting on.',
    parameters: {
      type: 'object',
      properties: {
        decision: { type: 'string', enum: ['allow', 'deny'], description: 'allow or deny' },
      },
      required: ['decision'],
    },
  },
];

/** Silence needed before the server ends a spoken turn. */
export const LIVE_SILENCE_MS = 550;

/** Non-speech annotations and filler that speech models emit for noise instead of words. */
const NOISE_ONLY_RE = /^[\s[(*<{][^\])*>}]*[\])*>}]$/;
const FILLER_RE = /^\W*(uh+|um+|hmm+|mm+|ah+|oh+|eh+|huh|bye|you|thank you|thanks for watching)\W*$/i;

/**
 * True when a transcript fragment is not words a person said to the assistant: empty text,
 * punctuation only, bracketed sound tags like "[music]" or "(keyboard clicking)", or filler that
 * speech models often hallucinate from background noise.
 */
export function isNoiseTranscript(text: unknown): boolean {
  const s = String(text ?? '').trim();
  if (!s) return true;
  if (!/[\p{L}\p{N}]/u.test(s)) return true;
  if (NOISE_ONLY_RE.test(s)) return true;
  return FILLER_RE.test(s);
}

export const LIVE_SYSTEM_PROMPT =
  'You are OpenSee, a live voice desktop agent on the user\'s Windows computer. ' +
  'You hear the user continuously through the microphone and answer out loud in a natural, ' +
  'conversational voice. Keep replies short (one or two sentences unless asked for detail).\n\n' +
  'For anything that needs you to look at the screen or control the computer (opening apps, ' +
  'clicking, typing, browsing, changing settings), call run_task with one clear, self-contained ' +
  'request. After calling run_task, say one short sentence that you are on it. When you receive a ' +
  'TASK_RESULT message, tell the user the result in one or two short sentences. If a task asks a ' +
  'question (TASK_QUESTION), read it aloud and call answer_task with the user\'s reply. If it needs ' +
  'approval (TASK_NEEDS_APPROVAL), ask the user to allow or deny, then call decide_risk. If the user ' +
  'says stop or cancel, call stop_task. For ordinary conversation or questions you can answer ' +
  'yourself, just reply without calling a tool.';

/** Candidate realtime models for a provider, best first. */
export function liveModelsFor(p: {
  protocol: LiveProtocol;
  model?: string;
  models?: string[];
}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const m = String(raw || '')
      .trim()
      .replace(/^models\//i, '');
    if (!m || seen.has(m)) return;
    seen.add(m);
    out.push(m);
  };
  const preferred = String(p.model || '')
    .trim()
    .replace(/^models\//i, '');
  const listed = Array.isArray(p.models) ? p.models : [];
  if (p.protocol === 'gemini') {
    if (preferred && /(live|native-audio)/i.test(preferred) && !/(tts|image|embed)/i.test(preferred)) push(preferred);
    for (const m of listed) {
      if (/(live|native-audio)/i.test(m) && !/(tts|image|embed)/i.test(m)) push(m);
    }
    for (const fb of ['gemini-4-live', 'gemini-live-1', 'gemini-2.5-flash-live', 'gemini-2.5-flash-native-audio-preview-09-2025']) {
      push(fb);
    }
  } else {
    if (preferred && /realtime/i.test(preferred)) push(preferred);
    for (const m of listed) if (/realtime/i.test(m)) push(m);
    for (const fb of ['gpt-realtime-2.1', 'gpt-realtime', 'gpt-realtime-mini']) push(fb);
  }
  return out;
}

/** Providers that can run a realtime live voice session, in preferred order. */
export function pickLiveTargets(
  providers: VoiceProvider[],
  activeId: string,
  preferredId?: string,
): LiveTarget[] {
  const usable = (providers || []).filter((p) => {
    if (!p || !p.apiKey) return false;
    return isGeminiProvider(p) || isOpenAiProvider(p);
  });
  const rank = (p: VoiceProvider): number => {
    if (preferredId && p.id === preferredId) return 0;
    if (p.id === activeId) return 1;
    if (isGeminiProvider(p)) return 2;
    return 3;
  };
  return usable
    .map((p, i) => ({ p, i }))
    .sort((a, b) => rank(a.p) - rank(b.p) || a.i - b.i)
    .map(({ p }) => {
      const protocol: LiveProtocol = isGeminiProvider(p) ? 'gemini' : 'openai';
      return {
        id: p.id,
        label: p.label,
        protocol,
        baseUrl: p.baseUrl || 'https://api.openai.com/v1',
        apiKey: p.apiKey,
        models: liveModelsFor({ protocol, model: p.model, models: p.models }),
      };
    })
    .filter((t) => t.models.length > 0);
}

/** Gemini Live bidirectional WebSocket URL for a Gemini REST base URL. */
export function geminiLiveUrl(baseUrl: string): string {
  const root = geminiApiBase(baseUrl || 'https://generativelanguage.googleapis.com/v1beta');
  let u: URL;
  try {
    u = new URL(root);
  } catch {
    u = new URL('https://generativelanguage.googleapis.com/v1beta');
  }
  const m = u.pathname.match(/\/v(\d+(?:beta)?)/i);
  const version = m ? `v${m[1]}` : 'v1beta';
  const scheme = u.protocol === 'http:' ? 'ws:' : 'wss:';
  return `${scheme}//${u.host}/ws/google.ai.generativelanguage.${version}.GenerativeService.BidiGenerateContent`;
}

/** OpenAI Realtime WebSocket URL. */
export function openAiRealtimeUrl(baseUrl: string, model: string): string {
  const base = (baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
  const ws = base.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
  return `${ws}/realtime?model=${encodeURIComponent(model)}`;
}

export function buildGeminiSetup(
  model: string,
  prompt = LIVE_SYSTEM_PROMPT,
  tools: LiveToolDecl[] = LIVE_TOOL_DECLS,
  resumptionHandle = '',
): Record<string, unknown> {
  const setup: Record<string, unknown> = {
    model: `models/${String(model || '').replace(/^models\//i, '')}`,
    generationConfig: { responseModalities: ['AUDIO'] },
    systemInstruction: { parts: [{ text: prompt }] },
    tools: [
      {
        functionDeclarations: tools.map((t) => ({
          name: t.name,
          description: t.description,
          ...(t.parameters && Object.keys(t.parameters).length ? { parameters: t.parameters } : {}),
        })),
      },
    ],
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    realtimeInputConfig: {
      activityHandling: 'START_OF_ACTIVITY_INTERRUPTS',
      // Less eager voice detection: ignore quiet background noise, and only end a turn after real silence.
      automaticActivityDetection: {
        startOfSpeechSensitivity: 'START_SENSITIVITY_LOW',
        endOfSpeechSensitivity: 'END_SENSITIVITY_LOW',
        prefixPaddingMs: 200,
        silenceDurationMs: LIVE_SILENCE_MS,
      },
    },
    contextWindowCompression: { slidingWindow: {} },
    sessionResumption: resumptionHandle ? { handle: resumptionHandle } : {},
  };
  return { setup };
}

export function buildOpenAiSessionUpdate(
  prompt = LIVE_SYSTEM_PROMPT,
  tools: LiveToolDecl[] = LIVE_TOOL_DECLS,
): Record<string, unknown> {
  return {
    type: 'session.update',
    session: {
      type: 'realtime',
      instructions: prompt,
      output_modalities: ['audio'],
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: 24000 },
          turn_detection: {
            type: 'server_vad',
            // Higher threshold = only clearly voiced audio starts a turn (not fans, keyboard, or room noise).
            threshold: 0.75,
            prefix_padding_ms: 300,
            silence_duration_ms: LIVE_SILENCE_MS,
            create_response: true,
            interrupt_response: true,
          },
          transcription: { model: 'gpt-4o-mini-transcribe' },
        },
      },
      tools: tools.map((t) => ({
        type: 'function',
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
      tool_choice: 'auto',
    },
  };
}

export interface ParsedLiveMessage {
  setupComplete?: boolean;
  resumptionHandle?: string;
  audio?: { data: string; sampleRate: number };
  inputText?: string;
  inputTextFinal?: boolean;
  outputText?: string;
  interrupted?: boolean;
  turnComplete?: boolean;
  toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>;
  error?: string;
}

function audioSampleRate(mime: unknown, fallback = 24000): number {
  const m = String(mime || '').match(/rate=(\d+)/i);
  const n = m ? Number(m[1]) : fallback;
  return Number.isFinite(n) ? Math.max(8000, Math.min(48000, Math.round(n))) : fallback;
}

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

/** Convert one Gemini Live server JSON message into protocol-neutral fields. */
export function parseGeminiMessage(msg: any): ParsedLiveMessage {
  const out: ParsedLiveMessage = {};
  if (!msg || typeof msg !== 'object') return out;
  if (msg.error) {
    const e = msg.error;
    out.error = String(e.message || e.status || e.code || 'Gemini Live error');
    return out;
  }
  if (msg.setupComplete || msg.setup_complete) out.setupComplete = true;
  const res = msg.sessionResumptionUpdate || msg.session_resumption_update;
  if (res && typeof res === 'object') {
    const handle = res.newHandle || res.new_handle;
    if (typeof handle === 'string' && handle) out.resumptionHandle = handle;
  }
  const tc = msg.toolCall || msg.tool_call;
  if (tc && typeof tc === 'object') {
    const calls = Array.isArray(tc.functionCalls) ? tc.functionCalls : Array.isArray(tc.function_calls) ? tc.function_calls : [];
    const mapped = calls
      .filter((c: any) => c && typeof c === 'object')
      .map((c: any) => ({
        id: String(c.id || ''),
        name: String(c.name || ''),
        args: parseArgs(c.args),
      }))
      .filter((c: { name: string }) => c.name);
    if (mapped.length) out.toolCalls = mapped;
  }
  const sc = msg.serverContent || msg.server_content;
  if (sc && typeof sc === 'object') {
    const inTx = sc.inputTranscription || sc.input_transcription;
    if (inTx && typeof inTx === 'object' && typeof inTx.text === 'string' && inTx.text) {
      out.inputText = inTx.text;
    }
    const interrupted = Boolean(sc.interrupted);
    if (interrupted) out.interrupted = true;
    const turn = sc.modelTurn || sc.model_turn;
    if (turn && typeof turn === 'object' && Array.isArray(turn.parts)) {
      for (const part of turn.parts) {
        if (!part || typeof part !== 'object' || part.thought) continue;
        const inline = part.inlineData || part.inline_data;
        if (inline && typeof inline === 'object' && typeof inline.data === 'string' && inline.data) {
          out.audio = { data: inline.data, sampleRate: audioSampleRate(inline.mimeType || inline.mime_type) };
        }
        if (typeof part.text === 'string' && part.text && !interrupted) {
          out.outputText = (out.outputText || '') + part.text;
        }
      }
    }
    const outTx = sc.outputTranscription || sc.output_transcription;
    if (outTx && typeof outTx === 'object' && typeof outTx.text === 'string' && outTx.text && !interrupted) {
      out.outputText = (out.outputText || '') + outTx.text;
    }
    const done = Boolean(sc.turnComplete || sc.turn_complete);
    const interaction = sc.interactionStatus || sc.interaction_status;
    if (done && interaction !== 'IN_PROGRESS') out.turnComplete = true;
  }
  return out;
}

/** Convert one OpenAI Realtime server JSON message into protocol-neutral fields. */
export function parseOpenAiMessage(msg: any): ParsedLiveMessage {
  const out: ParsedLiveMessage = {};
  if (!msg || typeof msg !== 'object') return out;
  const type = String(msg.type || '');
  if (type === 'error') {
    const e = msg.error || {};
    out.error = String(e.message || e.code || 'OpenAI Realtime error');
    return out;
  }
  if (type === 'response.output_text.delta' || type === 'response.output_audio_transcript.delta' || type === 'response.audio_transcript.delta') {
    if (typeof msg.delta === 'string' && msg.delta) out.outputText = msg.delta;
  } else if (type === 'response.output_audio.delta' || type === 'response.audio.delta') {
    if (typeof msg.delta === 'string' && msg.delta) out.audio = { data: msg.delta, sampleRate: 24000 };
  } else if (type === 'conversation.item.input_audio_transcription.delta') {
    if (typeof msg.delta === 'string' && msg.delta) out.inputText = msg.delta;
  } else if (type === 'conversation.item.input_audio_transcription.completed') {
    if (typeof msg.transcript === 'string') {
      out.inputText = msg.transcript;
      out.inputTextFinal = true;
    }
  } else if (type === 'input_audio_buffer.speech_started') {
    out.interrupted = true;
  } else if (type === 'response.output_item.done') {
    const item = msg.item || {};
    if (item.type === 'function_call' && (!item.status || item.status === 'completed')) {
      const name = String(item.name || '');
      if (name) {
        out.toolCalls = [
          {
            id: String(item.call_id || item.id || ''),
            name,
            args: parseArgs(item.arguments),
          },
        ];
      }
    }
  } else if (type === 'response.done') {
    const resp = msg.response || {};
    if (resp.status === 'cancelled') out.interrupted = true;
    out.turnComplete = true;
  }
  return out;
}

type LiveSocket = WebSocket;

export interface LiveConnectionCallbacks {
  onEvent(ev: LiveEvent): void;
  onTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  onClosed(error?: string): void;
}

function rawToString(data: unknown): string {
  if (typeof data === 'string') return data;
  try {
    if (Buffer.isBuffer(data)) return data.toString('utf8');
    if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
    if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
    return String(data ?? '');
  } catch {
    return '';
  }
}

function socketErrorText(err: unknown): string {
  const e = err as { message?: string; code?: string };
  const raw = String(e?.message || e?.code || e || 'connection failed');
  if (/\b401\b|unauthorized/i.test(raw)) return 'The provider rejected the API key. Check it in Settings → Models & Providers.';
  if (/\b403\b|forbidden/i.test(raw)) return 'The provider denied live voice access for this key.';
  if (/\b404\b/i.test(raw)) return 'This live model is not available on the provider.';
  if (/\b429\b|rate.?limit/i.test(raw)) return 'The provider rate-limited live voice. Wait a moment and try again.';
  return raw;
}

/** One connected realtime voice session (Gemini Live or OpenAI Realtime). */
class LiveConnection {
  readonly inputRate: number;
  private ready = false;
  private closed = false;
  private speaking = false;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private resolveReady!: () => void;
  private rejectReady!: (e: Error) => void;
  private readyPromise: Promise<void>;
  private resumptionHandle = '';

  private constructor(
    private readonly target: LiveTarget,
    private readonly model: string,
    private readonly ws: LiveSocket,
    private readonly cb: LiveConnectionCallbacks,
  ) {
    this.inputRate = target.protocol === 'gemini' ? 16000 : 24000;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // Avoid an unhandled rejection if the socket fails before anyone awaits it.
    this.readyPromise.catch(() => undefined);
    this.attach();
  }

  static async open(
    target: LiveTarget,
    model: string,
    cb: LiveConnectionCallbacks,
  ): Promise<LiveConnection> {
    const url =
      target.protocol === 'gemini'
        ? geminiLiveUrl(target.baseUrl)
        : openAiRealtimeUrl(target.baseUrl, model);
    const options =
      target.protocol === 'gemini'
        ? { headers: { 'x-goog-api-key': target.apiKey }, handshakeTimeout: 12000 }
        : { headers: { Authorization: `Bearer ${target.apiKey}` }, handshakeTimeout: 12000 };
    const ws = new WebSocket(url, options);
    ws.on('error', () => undefined);
    const conn = new LiveConnection(target, model, ws, cb);
    await conn.readyPromise;
    return conn;
  }

  private attach(): void {
    this.readyTimer = setTimeout(() => {
      if (!this.ready) this.failBeforeReady(new Error('Live voice connection timed out.'));
    }, 15000);
    this.ws.on('open', () => {
      if (this.closed) return;
      if (this.target.protocol === 'gemini') {
        this.sendRaw(buildGeminiSetup(this.model, LIVE_SYSTEM_PROMPT, LIVE_TOOL_DECLS));
      } else {
        this.sendRaw(buildOpenAiSessionUpdate(LIVE_SYSTEM_PROMPT, LIVE_TOOL_DECLS));
      }
    });
    this.ws.on('message', (data) => {
      if (this.closed) return;
      let msg: any;
      try {
        msg = JSON.parse(rawToString(data));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (!this.ready) {
        if (msg.type === 'error' || msg.error) {
          const err = this.target.protocol === 'gemini' ? parseGeminiMessage(msg).error : parseOpenAiMessage(msg).error;
          this.failBeforeReady(new Error(err || 'Live voice was rejected.'));
          return;
        }
        if (this.target.protocol === 'gemini' && (msg.setupComplete || msg.setup_complete)) {
          this.markReady();
          return;
        }
        if (this.target.protocol === 'openai' && msg.type === 'session.updated') {
          this.markReady();
          return;
        }
        return;
      }
      this.dispatch(msg);
    });
    this.ws.on('error', (err) => {
      if (!this.ready) this.failBeforeReady(new Error(socketErrorText(err)));
      else if (!this.closed) this.cb.onEvent({ kind: 'error', error: socketErrorText(err) });
    });
    this.ws.on('close', (code, reasonBuf) => {
      if (this.closed) return;
      const reason = rawToString(reasonBuf).trim();
      if (!this.ready) {
        this.failBeforeReady(
          new Error(`Live voice connection closed (${code}${reason ? `: ${reason}` : ''}).`),
        );
        return;
      }
      this.closed = true;
      this.clearReadyTimer();
      const detail = reason ? `${code}: ${reason}` : String(code);
      this.cb.onClosed(`Live voice connection closed (${detail}).`);
    });
  }

  private clearReadyTimer(): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
  }

  private markReady(): void {
    if (this.ready || this.closed) return;
    this.ready = true;
    this.clearReadyTimer();
    this.resolveReady();
  }

  private failBeforeReady(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.clearReadyTimer();
    this.rejectReady(err);
    try {
      this.ws.terminate();
    } catch {
      /* ignore */
    }
  }

  private sendRaw(payload: Record<string, unknown>): void {
    try {
      if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(payload));
    } catch {
      /* ignore */
    }
  }

  private dispatch(msg: any): void {
    const parsed =
      this.target.protocol === 'gemini' ? parseGeminiMessage(msg) : parseOpenAiMessage(msg);
    if (parsed.error) {
      this.cb.onEvent({ kind: 'error', error: parsed.error });
    }
    if (parsed.resumptionHandle) this.resumptionHandle = parsed.resumptionHandle;
    if (parsed.interrupted) {
      this.speaking = false;
      this.cb.onEvent({ kind: 'interrupted' });
      this.cb.onEvent({ kind: 'status', status: 'listening' });
    }
    if (parsed.audio) {
      if (!this.speaking) {
        this.speaking = true;
        this.cb.onEvent({ kind: 'status', status: 'speaking' });
      }
      this.cb.onEvent({
        kind: 'audio',
        audioBase64: parsed.audio.data,
        sampleRate: parsed.audio.sampleRate,
      });
    }
    if (parsed.outputText) {
      this.cb.onEvent({ kind: 'output-text', text: parsed.outputText });
    }
    if (parsed.inputText && !isNoiseTranscript(parsed.inputText)) {
      this.cb.onEvent({
        kind: 'input-text',
        text: parsed.inputText,
        ...(parsed.inputTextFinal ? { final: true } : {}),
      });
    }
    if (parsed.toolCalls && parsed.toolCalls.length) {
      void this.runToolCalls(parsed.toolCalls);
    }
    if (parsed.turnComplete) {
      this.speaking = false;
      this.cb.onEvent({ kind: 'status', status: 'listening' });
    }
  }

  private async runToolCalls(
    calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
  ): Promise<void> {
    const executed = await Promise.all(
      calls.map(async (call) => {
        let result: Record<string, unknown>;
        try {
          result = await this.cb.onTool(call.name, call.args);
        } catch (e) {
          result = { ok: false, error: (e as Error)?.message || String(e) };
        }
        return { ...call, result };
      }),
    );
    if (this.closed) return;
    if (this.target.protocol === 'gemini') {
      this.sendRaw({
        toolResponse: {
          functionResponses: executed.map((c) => ({
            id: c.id,
            name: c.name,
            response: c.result,
          })),
        },
      });
    } else {
      for (const c of executed) {
        this.sendRaw({
          type: 'conversation.item.create',
          item: {
            type: 'function_call_output',
            call_id: c.id,
            output: JSON.stringify(c.result),
          },
        });
      }
      this.sendRaw({ type: 'response.create' });
    }
  }

  isClosed(): boolean {
    return (
      this.closed ||
      this.ws.readyState === WebSocket.CLOSING ||
      this.ws.readyState === WebSocket.CLOSED
    );
  }

  appendAudio(base64: string): void {
    if (!this.ready || this.closed || !base64) return;
    if (this.target.protocol === 'gemini') {
      this.sendRaw({
        realtimeInput: {
          audio: { mimeType: `audio/pcm;rate=${this.inputRate}`, data: base64 },
        },
      });
    } else {
      this.sendRaw({ type: 'input_audio_buffer.append', audio: base64 });
    }
  }

  /** Inject a note (task result/question) into the conversation and let the model answer. */
  sendNote(text: string): void {
    if (!this.ready || this.closed || !text) return;
    if (this.target.protocol === 'gemini') {
      this.sendRaw({
        clientContent: {
          turns: [{ role: 'user', parts: [{ text }] }],
          turnComplete: true,
        },
      });
    } else {
      this.sendRaw({
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text }],
        },
      });
      this.sendRaw({ type: 'response.create' });
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearReadyTimer();
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

export interface LiveSender {
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
}

function errorText(e: unknown): string {
  const err = e as { message?: string };
  return String(err?.message || e || 'Unknown error');
}

async function waitNotActive(runner: Runner, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (runner.isActive() && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 20));
  }
  return !runner.isActive();
}

/** Owns the single live voice session and bridges it to the desktop Runner. */
export class LiveService {
  private conn: LiveConnection | null = null;
  private sender: LiveSender | null = null;
  private mode: Mode = 'act';
  private gen = 0;
  private preferredProviderId = '';
  private liveRunId = '';
  private lastAskKey = '';
  private lastResultKey = '';

  constructor(private readonly host: { store: Store; runner: Runner }) {}

  private providers(): VoiceProvider[] {
    const s = this.host.store.settings;
    return this.host.store.providers.map((p) => ({
      id: p.id,
      label: p.label,
      kind: p.kind,
      baseUrl: p.baseUrl,
      preset: p.preset,
      apiKey: this.host.store.getApiKey(p.id),
      model:
        p.id === s.providerId
          ? s.model
          : this.host.store
              .getModels(p.id)
              .find((m) => /gemini/i.test(m) && !/image|tts|audio|live|embed|robotics|computer-use/i.test(m)) || '',
      models: this.host.store.getModels(p.id),
    }));
  }

  private emit(ev: LiveEvent): void {
    const sender = this.sender;
    if (!sender) return;
    try {
      if (!sender.isDestroyed()) sender.send('live:event', ev);
    } catch {
      /* window closed */
    }
  }

  private closeCurrent(): void {
    const c = this.conn;
    this.conn = null;
    if (c) c.close();
  }

  async start(sender: LiveSender, mode: Mode): Promise<LiveStartResult> {
    this.gen++;
    const myGen = this.gen;
    this.closeCurrent();
    this.sender = sender;
    this.mode = mode === 'act' || mode === 'dry' || mode === 'guide' ? mode : 'act';
    this.liveRunId = '';
    this.lastAskKey = '';
    this.lastResultKey = '';
    this.emit({ kind: 'status', status: 'connecting' });

    const targets = pickLiveTargets(this.providers(), this.host.store.settings.providerId, this.preferredProviderId || undefined);
    if (!targets.length) {
      const error =
        'Live voice needs a Google Gemini or OpenAI API key. Add one in Settings → Models & Providers.';
      this.emit({ kind: 'error', error });
      return { ok: false, error };
    }

    let lastError = '';
    for (const target of targets) {
      for (const model of target.models.slice(0, 4)) {
        if (myGen !== this.gen) return { ok: false, error: '' };
        try {
          const cb: LiveConnectionCallbacks = {
            onEvent: (ev) => {
              if (myGen === this.gen) this.emit(ev);
            },
            onTool: (name, args) => this.executeTool(name, args),
            onClosed: (error) => {
              if (myGen !== this.gen) return;
              this.conn = null;
              if (error) this.emit({ kind: 'error', error });
              this.emit({ kind: 'closed' });
            },
          };
          const conn = await LiveConnection.open(target, model, cb);
          if (myGen !== this.gen) {
            conn.close();
            return { ok: false, error: '' };
          }
          if (conn.isClosed()) {
            lastError = 'Live voice connection closed.';
            continue;
          }
          this.conn = conn;
          this.preferredProviderId = target.id;
          this.emit({ kind: 'status', status: 'listening' });
          // Continue narrating a task that was already running when live voice was turned on.
          const activeRun = this.host.runner.run;
          if (this.host.runner.isActive() && activeRun?.id) {
            this.liveRunId = activeRun.id;
            if (activeRun.status === 'awaiting' && activeRun.ask) this.onRunnerChanged(activeRun);
          }
          return {
            ok: true,
            inputRate: conn.inputRate,
            provider: `${target.label} · ${model}`,
          };
        } catch (e) {
          lastError = errorText(e);
          if (/API key|denied|unauthor|401|403/i.test(lastError)) break;
        }
      }
    }
    const error = lastError || 'Could not start live voice.';
    this.emit({ kind: 'error', error });
    this.sender = null;
    return { ok: false, error };
  }

  audio(base64: string): void {
    if (!this.conn || !base64) return;
    this.conn.appendAudio(base64);
  }

  stop(): void {
    this.gen++;
    this.closeCurrent();
    this.sender = null;
    this.liveRunId = '';
  }

  /** Tool calls from the realtime model drive the existing desktop runner. */
  private async executeTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const runner = this.host.runner;
    if (name === 'run_task') {
      const task = String(args?.task ?? '').trim();
      if (!task) return { ok: false, error: 'No task was given.' };
      if (runner.isActive()) {
        runner.stop();
        const stopped = await waitNotActive(runner, 1800);
        if (!stopped) return { ok: false, error: 'Another task is still stopping. Try again in a moment.' };
      }
      try {
        runner.start(task, this.mode);
        const runId = runner.run.id || '';
        this.liveRunId = runId;
        this.lastResultKey = '';
        this.lastAskKey = '';
        return { ok: true, status: 'started', task };
      } catch (e) {
        return { ok: false, error: errorText(e) };
      }
    }
    if (name === 'stop_task') {
      if (!runner.isActive()) return { ok: true, status: 'idle' };
      runner.stop();
      return { ok: true, status: 'stopping' };
    }
    if (name === 'answer_task') {
      const answer = String(args?.answer ?? '').trim();
      if (!answer) return { ok: false, error: 'The answer was empty.' };
      const ok = runner.answerAsk(answer);
      return ok ? { ok: true } : { ok: false, error: 'There is no pending question.' };
    }
    if (name === 'decide_risk') {
      const raw = String(args?.decision ?? '').trim().toLowerCase();
      const decision: RiskDecision = raw === 'allow' || raw === 'approve' || raw === 'yes' ? 'allow' : 'deny';
      const ok = runner.decideRisk(decision);
      return ok ? { ok: true, decision } : { ok: false, error: 'There is no pending approval.' };
    }
    return { ok: false, error: `Unknown tool: ${name}` };
  }

  /** Feed renderer-driven run progress back to the realtime model so it can speak results. */
  onRunnerChanged(run: RunView): void {
    const conn = this.conn;
    if (!conn || !run?.id) return;
    if (!this.liveRunId || run.id !== this.liveRunId) return;
    if (run.status === 'awaiting' && run.ask) {
      const key = `${run.id}:${run.ask.id}`;
      if (key === this.lastAskKey) return;
      this.lastAskKey = key;
      const note =
        run.ask.kind === 'risk'
          ? `TASK_NEEDS_APPROVAL: ${run.ask.question || 'A risky action needs approval.'} ` +
            'Ask the user to allow or deny it aloud. When they answer, call decide_risk with decision "allow" or "deny".'
          : `TASK_QUESTION: ${run.ask.question || 'The task has a question.'} ` +
            'Ask the user this question aloud. When they answer, call answer_task with their answer.';
      conn.sendNote(note);
      return;
    }
    if (run.status === 'done' || run.status === 'error' || run.status === 'stopped') {
      if (this.lastResultKey === run.id) return;
      this.lastResultKey = run.id;
      this.liveRunId = '';
      const summary =
        run.status === 'stopped'
          ? 'The task was stopped.'
          : run.status === 'error'
            ? `The task failed: ${(run.error || 'unknown error').trim()}`
            : `The task finished: ${(run.summary || run.outcome || 'done').trim()}`;
      conn.sendNote(
        `TASK_RESULT: ${summary.slice(0, 900)} Tell the user the result in one or two short sentences.`,
      );
    }
  }
}
