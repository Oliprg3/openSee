// Pure audio helpers for voice commands: downsample to 16 kHz mono, PCM16 WAV encoding, RMS.

export const VOICE_SAMPLE_RATE = 16000;

/** Downsample mono float samples to `outRate` using box averaging (good anti-aliasing). */
export function downsample(input: Float32Array, inRate: number, outRate = VOICE_SAMPLE_RATE): Float32Array {
  if (!input || !input.length) return new Float32Array(0);
  if (!inRate || inRate <= 0) return new Float32Array(input);
  if (inRate === outRate) return input.slice();
  const ratio = inRate / outRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.max(start + 1, Math.round((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j];
    out[i] = sum / (end - start);
  }
  return out;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

/** Encode mono float samples (-1..1) as a 16-bit PCM WAV file. */
export function encodeWavPcm16(samples: Float32Array, sampleRate = VOICE_SAMPLE_RATE): Uint8Array {
  const dataLen = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataLen);
  const view = new DataView(buffer);
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataLen, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataLen, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

/** Encode float samples (-1..1) as base64 little-endian PCM16 (streaming live audio). */
export function floatPcm16ToBase64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
  }
  return bytesToBase64(bytes);
}

/** Base64-encode bytes without blowing the call stack on large buffers. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const end = Math.min(bytes.length, i + chunk);
    for (let j = i; j < end; j++) binary += String.fromCharCode(bytes[j]);
  }
  return btoa(binary);
}

/** Root-mean-square amplitude of a chunk. */
export function rms(chunk: Float32Array): number {
  if (!chunk || !chunk.length) return 0;
  let sum = 0;
  for (let i = 0; i < chunk.length; i++) sum += chunk[i] * chunk[i];
  return Math.sqrt(sum / chunk.length);
}

/** Live mode: frames quieter than this (RMS) are room noise, not speech. */
export const LIVE_GATE_RMS = 0.02;
/** Live mode: keep passing audio this long after the last loud frame so word endings survive. */
export const LIVE_GATE_HANGOVER_MS = 400;

/**
 * Decide whether a live-mode frame is speech. Returns open=false for quiet frames after the
 * hangover; the caller should then send silence (zeros) for that frame, not drop it, so the
 * server still sees a continuous stream and can detect the end of a turn.
 */
export function gateFrame(
  samples: Float32Array,
  lastVoiceAt: number,
  now: number,
  gate = LIVE_GATE_RMS,
  hangoverMs = LIVE_GATE_HANGOVER_MS,
): { open: boolean; lastVoiceAt: number } {
  if (rms(samples) >= gate) return { open: true, lastVoiceAt: now };
  return { open: now - lastVoiceAt < hangoverMs, lastVoiceAt };
}

/** Concatenate recorded chunks into one buffer. */
export function concatChunks(chunks: Float32Array[]): Float32Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ---- spoken replies: provider voice audio (streamed PCM16 or one clip) played through Web Audio ----
// A speech session queues sentences from the streaming text and synthesizes them one at a time,
// scheduling each returned clip/chunk back-to-back on the same audio clock so playback never waits
// for the whole reply. Starting/cancelling a session aborts in-flight synthesis in the main process.
export interface SpeechOutcome {
  ok: boolean;
  error?: string;
  cancelled?: boolean;
}

export interface SpeechSession {
  /** Queue more text to speak after anything already queued. */
  enqueue(text: string): void;
  /** No more text will arrive. Resolves once everything queued has played, failed or was cancelled. */
  finish(): Promise<SpeechOutcome>;
  /** Stop right away: drop queued text, stop scheduled audio and abort in-flight synthesis. */
  cancel(): void;
  /** True while this is still the active, uncancelled speech session. */
  isActive(): boolean;
}

interface SpeechState {
  id: number;
  queue: string[];
  closed: boolean;
  cancelled: boolean;
  failed: string;
  pumping: boolean;
  pumpPromise: Promise<void> | null;
  requestId: string;
  requestSeq: number;
  issued: string[];
  sources: AudioBufferSourceNode[];
  nextAt: number;
  chunks: number;
  finishPromise: Promise<SpeechOutcome> | null;
}

let speakCtx: AudioContext | null = null;
let activeSpeech: SpeechState | null = null;
let speechIdSeq = 0;

type SpeakingListener = (speaking: boolean) => void;
const speakingListeners = new Set<SpeakingListener>();
let lastSpeakingNotified = false;

function notifySpeaking(): void {
  const speaking = Boolean(activeSpeech && !activeSpeech.cancelled && !activeSpeech.failed);
  if (speaking === lastSpeakingNotified) return;
  lastSpeakingNotified = speaking;
  for (const cb of Array.from(speakingListeners)) {
    try {
      cb(speaking);
    } catch {
      /* listener errors are not fatal */
    }
  }
}

/** Subscribe to whether a spoken reply is currently being synthesized/played. */
export function onSpeakingChange(cb: SpeakingListener): () => void {
  speakingListeners.add(cb);
  try {
    cb(Boolean(activeSpeech && !activeSpeech.cancelled && !activeSpeech.failed));
  } catch {
    /* ignore */
  }
  return () => {
    speakingListeners.delete(cb);
  };
}

function ensureSpeakCtx(): AudioContext | null {
  try {
    const Ctor: typeof AudioContext =
      window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    if (!speakCtx) speakCtx = new Ctor();
    if (speakCtx.state === 'suspended') {
      void speakCtx.resume().catch(() => undefined);
    }
    return speakCtx;
  } catch {
    return null;
  }
}

/** Prepare the audio output from a click handler so the first spoken word is not delayed. */
export function primeSpeech(): void {
  ensureSpeakCtx();
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function stopSessionSources(s: SpeechState): void {
  const list = s.sources;
  s.sources = [];
  for (const src of list) {
    try {
      src.stop();
    } catch {
      /* already stopped */
    }
  }
}

function clearActiveSpeech(s: SpeechState, sendCancel: boolean): void {
  s.cancelled = true;
  s.closed = true;
  s.queue = [];
  s.requestId = '';
  stopSessionSources(s);
  if (activeSpeech === s) {
    activeSpeech = null;
    notifySpeaking();
    if (sendCancel) {
      try {
        window.openSee.cancelSpeech();
      } catch {
        /* bridge unavailable */
      }
    }
  }
}

function outcomeNow(s: SpeechState): SpeechOutcome | null {
  if (s.cancelled) return { ok: true, cancelled: true };
  if (s.failed) return { ok: false, error: s.failed };
  return null;
}

function appendBuffer(s: SpeechState, ctx: AudioContext, buffer: AudioBuffer): void {
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(ctx.destination);
  const startAt = Math.max(ctx.currentTime + 0.03, s.nextAt);
  src.start(startAt);
  s.nextAt = startAt + buffer.duration;
  s.sources.push(src);
  src.onended = () => {
    s.sources = s.sources.filter((x) => x !== src);
  };
}

async function scheduleClip(s: SpeechState, audioBase64: string): Promise<void> {
  const ctx = ensureSpeakCtx();
  if (!ctx) throw new Error('Audio playback is not available here.');
  const bytes = base64ToBytes(audioBase64);
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const buffer = await ctx.decodeAudioData(copy);
  if (s.cancelled || s.failed) return;
  const ctxNow = ensureSpeakCtx();
  if (!ctxNow) throw new Error('Audio playback is not available here.');
  appendBuffer(s, ctxNow, buffer);
}

/**
 * Queue one streamed PCM16 audio chunk of the active reply for gap-free playback
 * (phone-call style). The optional requestId ignores chunks from an older/cancelled request.
 */
export function playSpeakChunk(audioBase64: string, sampleRate = 24000, requestId?: string): void {
  const s = activeSpeech;
  if (!s || s.cancelled || s.failed || !audioBase64) return;
  if (requestId && !s.issued.includes(requestId)) return;
  try {
    const ctx = ensureSpeakCtx();
    if (!ctx) return;
    const bytes = base64ToBytes(audioBase64);
    const count = Math.floor(bytes.length / 2);
    if (count < 1) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const rate = Math.max(8000, Math.min(48000, Math.round(sampleRate || 24000)));
    const buffer = ctx.createBuffer(1, count, rate);
    const ch = buffer.getChannelData(0);
    for (let i = 0; i < count; i++) ch[i] = view.getInt16(i * 2, true) / 32768;
    appendBuffer(s, ctx, buffer);
    s.chunks++;
  } catch {
    /* playback is best effort */
  }
}

function failSession(s: SpeechState, error: string): void {
  s.failed = error;
  s.queue = [];
  s.requestId = '';
  stopSessionSources(s);
  notifySpeaking();
}

function pumpSession(s: SpeechState): void {
  if (s.pumping || s.cancelled || s.failed || !s.queue.length) return;
  s.pumping = true;
  s.pumpPromise = (async () => {
    try {
      while (!s.cancelled && !s.failed) {
        const text = s.queue.shift();
        if (!text) break;
        const reqId = `sp-${s.id}-${++s.requestSeq}`;
        s.requestId = reqId;
        s.issued.push(reqId);
        if (s.issued.length > 4) s.issued.shift();
        const beforeChunks = s.chunks;
        let res: { ok: boolean; audioBase64?: string; error?: string; cancelled?: boolean };
        try {
          res = await window.openSee.speakText(text, reqId);
        } catch (e) {
          res = { ok: false, error: (e as Error)?.message || 'Could not get a spoken reply.' };
        }
        if (s.cancelled) return;
        if (s.requestId === reqId) s.requestId = '';
        if (!res?.ok) {
          if (res?.cancelled) {
            // Another speech action cancelled synthesis in the main process.
            clearActiveSpeech(s, false);
            return;
          }
          failSession(s, res?.error || 'Could not get a spoken reply.');
          return;
        }
        if (res.audioBase64 && s.chunks === beforeChunks) {
          try {
            await scheduleClip(s, res.audioBase64);
          } catch (e) {
            if (s.cancelled) return;
            failSession(s, (e as Error)?.message || 'Could not play the spoken reply.');
            return;
          }
        }
      }
    } finally {
      s.pumping = false;
      s.pumpPromise = null;
    }
  })();
}

async function waitPlaybackEnd(s: SpeechState): Promise<void> {
  for (;;) {
    if (s.cancelled || s.failed) return;
    const ctx = speakCtx;
    if (!ctx) return;
    const remain = s.nextAt - ctx.currentTime;
    if (remain <= 0.02) return;
    const ms = Math.min(120, Math.max(15, Math.ceil(remain * 1000)));
    await new Promise((r) => setTimeout(r, ms));
  }
}

/** Start a fresh spoken-reply session, replacing any reply that is still speaking. */
export function createSpeechSession(): SpeechSession {
  if (activeSpeech) clearActiveSpeech(activeSpeech, true);
  const s: SpeechState = {
    id: ++speechIdSeq,
    queue: [],
    closed: false,
    cancelled: false,
    failed: '',
    pumping: false,
    pumpPromise: null,
    requestId: '',
    requestSeq: 0,
    issued: [],
    sources: [],
    nextAt: 0,
    chunks: 0,
    finishPromise: null,
  };
  activeSpeech = s;
  notifySpeaking();
  return {
    enqueue(text: string) {
      if (s.cancelled || s.failed || s.closed) return;
      const clean = String(text ?? '').trim();
      if (!clean) return;
      s.queue.push(clean);
      pumpSession(s);
    },
    finish() {
      if (s.finishPromise) return s.finishPromise;
      s.closed = true;
      s.finishPromise = (async (): Promise<SpeechOutcome> => {
        // Let queued sentences synthesize; then wait until their audio has actually played.
        if (s.pumpPromise) {
          try {
            await s.pumpPromise;
          } catch {
            /* pump errors are captured on the session */
          }
        }
        const early = outcomeNow(s);
        if (early) {
          if (activeSpeech === s) {
            activeSpeech = null;
            notifySpeaking();
          }
          return early;
        }
        await waitPlaybackEnd(s);
        const done = outcomeNow(s);
        if (activeSpeech === s) {
          activeSpeech = null;
          notifySpeaking();
        }
        return done ?? { ok: true };
      })();
      return s.finishPromise;
    },
    cancel() {
      clearActiveSpeech(s, true);
    },
    isActive() {
      return activeSpeech === s && !s.cancelled && !s.failed;
    },
  };
}

/** Stop any spoken reply right away (also aborts in-flight synthesis). */
export function stopSpeaking(): void {
  if (activeSpeech) clearActiveSpeech(activeSpeech, true);
}

/**
 * Speak one reply aloud through a fresh session. Kept for callers that only have one string;
 * streaming replies use createSpeechSession so sentences can be queued as they arrive.
 */
export async function speakText(text: string): Promise<SpeechOutcome> {
  const raw = String(text || '').trim();
  if (!raw) return { ok: true };
  const session = createSpeechSession();
  session.enqueue(raw);
  return session.finish();
}

/** Friendly message for a getUserMedia failure. */
export function micErrorMessage(err: unknown): string {
  const name = (err as { name?: string } | null)?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    return 'Microphone access is blocked. Allow the microphone in Windows Settings → Privacy & security → Microphone, then try again.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone found. Plug one in and try again.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Your microphone is busy in another app. Close it there and try again.';
  }
  if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
    return 'Your microphone could not be opened with the requested settings.';
  }
  return 'Could not start the microphone. Check that one is connected and try again.';
}
