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
let speakCtx: AudioContext | null = null;
let speakSources: AudioBufferSourceNode[] = [];
let speakSeq = 0;
let speakActive = false;
let speakNextAt = 0;
let speakChunks = 0;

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

/** Stop any spoken reply right away. */
export function stopSpeaking(): void {
  speakSeq++;
  speakActive = false;
  speakNextAt = 0;
  speakChunks = 0;
  const list = speakSources;
  speakSources = [];
  for (const src of list) {
    try {
      src.stop();
    } catch {
      /* already stopped */
    }
  }
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Queue one streamed PCM16 audio chunk for gap-free playback (phone-call style). */
export function playSpeakChunk(audioBase64: string, sampleRate = 24000): void {
  if (!speakActive || !audioBase64) return;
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
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    const now = ctx.currentTime;
    if (speakNextAt < now + 0.03) speakNextAt = now + 0.03;
    src.start(speakNextAt);
    speakNextAt += buffer.duration;
    speakChunks++;
    speakSources.push(src);
    src.onended = () => {
      speakSources = speakSources.filter((s) => s !== src);
    };
  } catch {
    /* playback is best effort */
  }
}

/**
 * Speak a reply aloud: ask the active provider for the audio. Chunks stream in through
 * playSpeakChunk while this promise is pending; otherwise the returned audio clip is played here.
 */
export async function speakText(text: string): Promise<{ ok: boolean; error?: string }> {
  const raw = String(text || '').trim();
  if (!raw) return { ok: true };
  stopSpeaking();
  const seq = speakSeq;
  speakActive = true;
  try {
    const res = await window.openSee.speakText(raw);
    if (seq !== speakSeq) return { ok: true };
    if (!res?.ok) {
      speakActive = false;
      return { ok: false, error: res?.error || 'Could not get a spoken reply.' };
    }
    if (res.audioBase64 && speakChunks === 0) {
      const ctx = ensureSpeakCtx();
      if (!ctx) return { ok: false, error: 'Audio playback is not available here.' };
      const bytes = base64ToBytes(res.audioBase64);
      const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      const buffer = await ctx.decodeAudioData(copy);
      if (seq !== speakSeq) return { ok: true };
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(ctx.destination);
      src.start();
      speakSources.push(src);
      src.onended = () => {
        speakSources = speakSources.filter((s) => s !== src);
      };
      // Wait until this clip has finished playing (unless stopped earlier).
      await waitSpeechEnd(seq, buffer.duration * 1000 + 120);
      return { ok: true };
    }
    // Streamed audio: wait until the queued chunks finish playing.
    if (speakCtx && speakChunks > 0) {
      const remainMs = Math.max(0, speakNextAt - speakCtx.currentTime) * 1000 + 120;
      await waitSpeechEnd(seq, remainMs);
    }
    return { ok: true };
  } catch (e) {
    if (seq === speakSeq) speakActive = false;
    return { ok: false, error: (e as Error)?.message || 'Could not play the spoken reply.' };
  }
}

/** Resolve when the current spoken reply has finished, or early when it is stopped/replaced. */
async function waitSpeechEnd(seq: number, ms: number): Promise<void> {
  const end = performance.now() + Math.max(0, ms);
  while (performance.now() < end && seq === speakSeq) {
    await new Promise((r) => setTimeout(r, 70));
  }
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
