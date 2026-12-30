// Voice input and spoken replies. The active provider is tried first. OpenAI-compatible
// endpoints use /audio/transcriptions and /audio/speech (OpenAI, Groq, a local server, …).
// Gemini uses native inline-audio generateContent and Gemini TTS.
import type { SpeakResult, VoiceResult } from '../shared/api';
import type { ProviderKind } from '../shared/types';

export interface VoiceProvider {
  id: string;
  label: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  preset?: string;
  /** Currently selected chat model (used to pick a Gemini model when suitable). */
  model?: string;
  /** Models the provider listed, used to pick the best available voice models. */
  models?: string[];
}

const TRANSCRIBE_PROMPT =
  'Transcribe the speech in this audio clip into plain text. The speaker is giving a short command ' +
  'to a desktop assistant. Return only the transcribed words, with no quotes, labels or commentary. ' +
  'If there is no speech, return nothing.';

const GEMINI_UNSUITABLE =
  /(image|imagen|tts|audio|live|embed|robotics|computer-use|deep-research|native-audio|lyria|veo|nano-banana|aqa)/i;

/** Whether this provider is a Google Gemini endpoint (native API preferred for audio). */
export function isGeminiProvider(p: { baseUrl: string; preset?: string }): boolean {
  return p.preset === 'gemini' || /generativelanguage\.googleapis\.com/i.test(p.baseUrl || '');
}

/** Native Gemini v1beta root for a Gemini base URL (which usually ends in /openai). */
export function geminiApiBase(baseUrl: string): string {
  const cleaned = (baseUrl || '').trim().replace(/\/+$/, '');
  if (/generativelanguage\.googleapis\.com/i.test(cleaned)) {
    return 'https://generativelanguage.googleapis.com/v1beta';
  }
  const m = cleaned.match(/^(https?:\/\/[^/]+\/v1(?:beta)?)/i);
  if (m) return m[1];
  return cleaned.replace(/\/openai$/i, '');
}

/** Candidate Gemini models for transcription, best/most specific first. */
export function geminiModels(model?: string): string[] {
  const out: string[] = [];
  const m = (model || '').trim().replace(/^models\//, '');
  if (m && /gemini/i.test(m) && !GEMINI_UNSUITABLE.test(m)) out.push(m);
  for (const fb of ['gemini-2.5-flash', 'gemini-flash-latest']) {
    if (!out.includes(fb)) out.push(fb);
  }
  return out;
}

/** Whether this provider is the OpenAI API itself. */
export function isOpenAiProvider(p: { baseUrl: string; preset?: string }): boolean {
  return p.preset === 'openai' || /api\.openai\.com/i.test(p.baseUrl || '');
}

/** Transcription model names to try on an OpenAI-compatible endpoint, best first. */
export function transcriptionModelsFor(p: { baseUrl: string; preset?: string }): string[] {
  if (p.preset === 'groq' || /api\.groq\.com/i.test(p.baseUrl || '')) return ['whisper-large-v3-turbo'];
  if (isOpenAiProvider(p)) return ['gpt-4o-mini-transcribe', 'whisper-1'];
  return ['whisper-1'];
}

/** Text-to-speech models to try on an OpenAI-compatible endpoint, best first. */
export function speechModelsFor(p: { baseUrl: string; preset?: string }): Array<{ model: string; voice: string }> {
  if (isOpenAiProvider(p)) {
    return [
      { model: 'gpt-4o-mini-tts', voice: 'alloy' },
      { model: 'tts-1', voice: 'alloy' },
    ];
  }
  return [
    { model: 'tts-1', voice: 'alloy' },
    { model: 'gpt-4o-mini-tts', voice: 'alloy' },
  ];
}

/** Clean a raw transcript: strip wrapping quotes/whitespace, collapse newlines. */
export function cleanTranscript(raw: string): string {
  let t = (raw || '').replace(/\r/g, '').replace(/\s+/g, ' ').trim();
  t = t.replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '').trim();
  t = t.replace(/^(transcript(ion)?|text)\s*:\s*/i, '').trim();
  return t;
}

function statusError(label: string, status: number, body: string): string {
  let detail = '';
  try {
    const j = JSON.parse(body);
    const m = j?.error?.message ?? j?.message ?? j?.error;
    if (typeof m === 'string') detail = m.trim().slice(0, 240);
  } catch {
    /* not json */
  }
  if (status === 400 && /api[_ ]?key|invalid/i.test(detail)) {
    return `${label} rejected the API key. Check it in Settings → Models & Providers.`;
  }
  if (status === 401 || status === 403) {
    return `${label} rejected the API key. Check it in Settings → Models & Providers.`;
  }
  if (status === 404) {
    return `${label} doesn't support voice transcription here. Voice works with OpenAI, an OpenAI-compatible transcription endpoint, or Google Gemini.`;
  }
  if (status === 429) {
    return `${label} rate-limited the transcription. Wait a moment and try again.`;
  }
  if (status >= 500) {
    return `${label} is having trouble right now (HTTP ${status}). Try again in a moment.`;
  }
  const tail = detail ? `: ${detail}` : '';
  return `${label} couldn't transcribe that (HTTP ${status}${tail}).`;
}

function errorText(e: unknown): string {
  const err = e as { name?: string; message?: string };
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'timed out';
  return err?.message || String(e);
}

/**
 * Combine a per-request timeout with an external abort signal (user interruption). `done()` must
 * be called once the response has been fully read so the timer/listener do not linger.
 */
function linkedSignal(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; done: () => void } {
  if (!external) return { signal: AbortSignal.timeout(timeoutMs), done: () => undefined };
  const ctrl = new AbortController();
  const timer = setTimeout(() => {
    try {
      ctrl.abort();
    } catch {
      /* already aborted */
    }
  }, timeoutMs);
  const onAbort = () => {
    try {
      ctrl.abort();
    } catch {
      /* already aborted */
    }
  };
  if (external.aborted) onAbort();
  else external.addEventListener('abort', onAbort, { once: true });
  return {
    signal: ctrl.signal,
    done: () => {
      clearTimeout(timer);
      external.removeEventListener('abort', onAbort);
    },
  };
}

async function geminiTranscribe(p: VoiceProvider, audioBase64: string, mime: string): Promise<string> {
  const base = geminiApiBase(p.baseUrl);
  const models = geminiModels(p.model);
  let lastError: Error | null = null;
  for (const model of models) {
    const url = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(p.apiKey)}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                { inline_data: { mime_type: mime || 'audio/wav', data: audioBase64 } },
                { text: TRANSCRIBE_PROMPT },
              ],
            },
          ],
          generationConfig: { temperature: 0, maxOutputTokens: 512 },
        }),
        signal: AbortSignal.timeout(45000),
      });
    } catch (e) {
      throw new Error(`Could not reach ${p.label} to transcribe (${errorText(e)}). Check your connection.`);
    }
    if (!res.ok) {
      let body = '';
      try {
        body = await res.text();
      } catch {
        /* ignore */
      }
      const msg = statusError(p.label, res.status, body);
      if (res.status === 404 && model !== models[models.length - 1]) {
        lastError = new Error(msg);
        continue;
      }
      throw new Error(msg);
    }
    let j: any = null;
    try {
      j = await res.json();
    } catch {
      throw new Error(`${p.label} returned an unreadable transcription response.`);
    }
    const parts = j?.candidates?.[0]?.content?.parts;
    const text = Array.isArray(parts)
      ? parts.map((x: any) => (typeof x?.text === 'string' ? x.text : '')).join(' ')
      : '';
    return cleanTranscript(text);
  }
  throw lastError || new Error(`${p.label} could not transcribe audio.`);
}

async function openaiTranscribe(p: VoiceProvider, audioBase64: string, mime: string): Promise<string> {
  const base = (p.baseUrl || '').trim().replace(/\/+$/, '');
  const url = `${base}/audio/transcriptions`;
  const bytes = Buffer.from(audioBase64, 'base64');
  const models = transcriptionModelsFor(p);
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (p.apiKey) headers.Authorization = `Bearer ${p.apiKey}`;
  if (/openrouter\.ai/i.test(p.baseUrl)) {
    headers['HTTP-Referer'] = 'https://opensee.local';
    headers['X-Title'] = 'OpenSee';
  }
  let lastError: Error | null = null;
  for (const model of models) {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: mime || 'audio/wav' }), 'command.wav');
    form.append('model', model);
    form.append('response_format', 'json');
    let res: Response;
    try {
      res = await fetch(url, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(45000) });
    } catch (e) {
      throw new Error(`Could not reach ${p.label} to transcribe (${errorText(e)}). Check your connection.`);
    }
    if (!res.ok) {
      let body = '';
      try {
        body = await res.text();
      } catch {
        /* ignore */
      }
      const msg = statusError(p.label, res.status, body);
      if ((res.status === 400 || res.status === 404) && model !== models[models.length - 1]) {
        lastError = new Error(msg);
        continue;
      }
      throw new Error(msg);
    }
    const ctype = (res.headers.get('content-type') || '').toLowerCase();
    if (ctype.includes('application/json')) {
      let j: any = null;
      try {
        j = await res.json();
      } catch {
        throw new Error(`${p.label} returned an unreadable transcription response.`);
      }
      return cleanTranscript(typeof j?.text === 'string' ? j.text : '');
    }
    let text = '';
    try {
      text = await res.text();
    } catch {
      /* ignore */
    }
    return cleanTranscript(text);
  }
  throw lastError || new Error(`${p.label} could not transcribe that.`);
}

function isLocalUrl(baseUrl: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(baseUrl || '');
}

/** Chat-only providers whose API has no speech endpoint (Anthropic, DeepSeek). */
function isChatOnly(p: VoiceProvider): boolean {
  if (p.kind === 'anthropic') return true;
  return p.preset === 'deepseek' || /api\.deepseek\.com/i.test(p.baseUrl || '');
}

function canTranscribe(p: VoiceProvider): boolean {
  if (!p.baseUrl || isChatOnly(p)) return false;
  if (isGeminiProvider(p)) return Boolean(p.apiKey);
  return Boolean(p.apiKey) || isLocalUrl(p.baseUrl);
}

/** Clear message when no connected provider can handle speech. */
function noVoiceProviderError(providers: VoiceProvider[], job: string): string {
  const keyed = (providers || []).filter((p) => p.apiKey || isLocalUrl(p.baseUrl || ''));
  if (!keyed.length) {
    return 'Connect an API key first. Open Settings → Models & Providers to add a provider and key.';
  }
  const names = Array.from(new Set(keyed.map((p) => p.label))).join(', ');
  return `${names} cannot ${job}. Add a Google Gemini or OpenAI-compatible speech provider (OpenAI, Groq) in Settings → Models & Providers.`;
}

/**
 * Try each provider in order until one returns a transcript. Gemini providers use native
 * generateContent; all other OpenAI-compatible providers use /audio/transcriptions.
 */
export async function transcribeWithProviders(
  providers: VoiceProvider[],
  audioBase64: string,
  mime = 'audio/wav',
): Promise<VoiceResult> {
  if (!audioBase64) return { ok: false, error: 'No audio was captured. Try again.' };
  const usable = (providers || []).filter(canTranscribe);
  if (!usable.length) {
    return { ok: false, error: noVoiceProviderError(providers, 'transcribe audio for voice') };
  }
  let lastError = '';
  for (const p of usable) {
    try {
      const text = isGeminiProvider(p)
        ? await geminiTranscribe(p, audioBase64, mime)
        : await openaiTranscribe(p, audioBase64, mime);
      if (!text) {
        lastError = "I didn't catch any words. Try again a little closer to the mic.";
        continue;
      }
      return { ok: true, text, provider: p.label };
    } catch (e) {
      lastError = errorText(e);
      // A rejected key will fail on every model/provider the same way only for that provider;
      // keep trying other configured providers, but remember the clearest error.
    }
  }
  return { ok: false, error: lastError || 'Could not transcribe that. Try again.' };
}

// ---------------- spoken replies (Gemini TTS) ----------------

const TTS_MODELS = ['gemini-3.1-flash-tts-preview', 'gemini-2.5-flash-preview-tts', 'gemini-2.5-pro-preview-tts'];
// Warm, natural conversational voice from Gemini's prebuilt voice set.
const TTS_VOICE = 'Kore';

/**
 * Gemini TTS models to try, newest and fastest first. Models the provider listed are preferred,
 * so newer TTS models (which stream faster) are used before older preview ones.
 */
export function ttsModelsFor(p: { models?: string[]; model?: string }): string[] {
  const score = (m: string): number => {
    if (/3\.[0-9].*tts/i.test(m) || /tts.*3\.[0-9]/i.test(m)) return 0;
    if (/2\.5-flash.*tts/i.test(m)) return 1;
    if (/2\.5-pro.*tts/i.test(m)) return 2;
    return 3;
  };
  const listed = (p.models || []).filter((m) => /tts/i.test(m) && /gemini/i.test(m));
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (m: string) => {
    const id = m.trim().replace(/^models\//, '');
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  };
  if (p.model && /tts/i.test(p.model)) push(p.model);
  [...listed].sort((a, b) => score(a) - score(b)).forEach(push);
  TTS_MODELS.forEach(push);
  return out.sort((a, b) => score(a) - score(b));
}

function pcmToWav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function ttsError(label: string, status: number, body: string): string {
  let detail = '';
  try {
    const j = JSON.parse(body);
    const m = j?.error?.message ?? j?.message ?? j?.error;
    if (typeof m === 'string') detail = m.trim().slice(0, 200);
  } catch {
    /* not json */
  }
  if (status === 400 || status === 401 || status === 403) {
    return `${label} could not make a spoken reply: check the API key in Settings → Models & Providers.`;
  }
  if (status === 429) return `${label} rate-limited the voice reply. Wait a moment and try again.`;
  if (status >= 500) return `${label} is having trouble right now (HTTP ${status}).`;
  return `${label} could not make a spoken reply (HTTP ${status}${detail ? `: ${detail}` : ''}).`;
}

async function geminiSpeak(p: VoiceProvider, text: string, signal?: AbortSignal): Promise<string> {
  const base = geminiApiBase(p.baseUrl);
  const models = ttsModelsFor(p);
  let lastError: Error | null = null;
  for (const model of models) {
    if (signal?.aborted) throw new Error('Speech cancelled.');
    const url = `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(p.apiKey)}`;
    const bound = linkedSignal(20000, signal);
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: TTS_VOICE } } },
          },
        }),
        signal: bound.signal,
      });
    } catch (e) {
      bound.done();
      if (signal?.aborted) throw new Error('Speech cancelled.');
      throw new Error(`Could not reach ${p.label} to speak the reply (${errorText(e)}). Check your connection.`);
    }
    try {
      if (!res.ok) {
        let body = '';
        try {
          body = await res.text();
        } catch {
          /* ignore */
        }
        if (signal?.aborted) throw new Error('Speech cancelled.');
        const msg = ttsError(p.label, res.status, body);
        if (model !== models[models.length - 1]) {
          lastError = new Error(msg);
          continue;
        }
        throw new Error(msg);
      }
      let j: any = null;
      try {
        j = await res.json();
      } catch {
        if (signal?.aborted) throw new Error('Speech cancelled.');
        throw new Error(`${p.label} returned an unreadable voice response.`);
      }
      const audio = extractInlineAudio(j);
      if (!audio) {
        const block = j?.promptFeedback?.blockReason;
        throw new Error(block ? `${p.label} declined to speak that reply (${block}).` : `${p.label} returned no audio.`);
      }
      return pcmToWav(Buffer.from(audio.data, 'base64'), audio.sampleRate).toString('base64');
    } finally {
      bound.done();
    }
  }
  throw lastError || new Error(`${p.label} could not speak the reply.`);
}

/** Pull the first inline audio bytes (base64 PCM) and its sample rate out of a Gemini reply. */
function extractInlineAudio(j: any): { data: string; sampleRate: number } | null {
  const parts = j?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return null;
  for (const part of parts) {
    const inline = part?.inlineData || part?.inline_data;
    if (inline && typeof inline.data === 'string' && inline.data) {
      const mime = String(inline.mimeType || inline.mime_type || '');
      const m = mime.match(/rate=(\d+)/i);
      const sampleRate = m ? Math.max(8000, Math.min(48000, Number(m[1]))) : 24000;
      return { data: inline.data, sampleRate };
    }
  }
  return null;
}

/**
 * Stream a Gemini TTS reply: audio chunks are handed to onChunk as they arrive, so playback can
 * start before the whole answer is generated (much faster, phone-call feel).
 * Returns true when at least one audio chunk was delivered.
 */
async function geminiSpeakStream(
  p: VoiceProvider,
  text: string,
  onChunk: (audioBase64: string, sampleRate: number) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  const base = geminiApiBase(p.baseUrl);
  const models = ttsModelsFor(p);
  for (const model of models) {
    if (signal?.aborted) return false;
    const url = `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(p.apiKey)}`;
    const bound = linkedSignal(12000, signal);
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: TTS_VOICE } } },
          },
        }),
        signal: bound.signal,
      });
    } catch {
      bound.done();
      if (signal?.aborted) return false;
      continue;
    }
    if (!res.ok || !res.body) {
      // Model missing, rate-limited or stream unsupported: try the next TTS model right away.
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      bound.done();
      if (signal?.aborted) return false;
      continue;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let sent = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let j: any = null;
          try {
            j = JSON.parse(payload);
          } catch {
            continue;
          }
          const audio = extractInlineAudio(j);
          if (audio) {
            sent++;
            try {
              onChunk(audio.data, audio.sampleRate);
            } catch {
              /* receiver closed */
            }
          }
        }
      }
    } catch {
      /* mid-stream failure/abort: keep what was already spoken; caller may fall back if nothing played */
    } finally {
      bound.done();
      try {
        reader.releaseLock();
      } catch {
        /* ignore */
      }
    }
    if (signal?.aborted) return sent > 0;
    if (sent > 0) return true;
  }
  return false;
}

function canSpeak(p: VoiceProvider): boolean {
  return canTranscribe(p);
}

/** Speak a reply with an OpenAI-compatible /audio/speech endpoint (OpenAI TTS or similar). */
async function openaiSpeak(
  p: VoiceProvider,
  text: string,
  signal?: AbortSignal,
): Promise<{ audioBase64: string; mime: string }> {
  const base = (p.baseUrl || '').trim().replace(/\/+$/, '');
  const url = `${base}/audio/speech`;
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'audio/*, application/json' };
  if (p.apiKey) headers.Authorization = `Bearer ${p.apiKey}`;
  if (/openrouter\.ai/i.test(p.baseUrl)) {
    headers['HTTP-Referer'] = 'https://opensee.local';
    headers['X-Title'] = 'OpenSee';
  }
  const models = speechModelsFor(p);
  let lastError: Error | null = null;
  for (const { model, voice } of models) {
    if (signal?.aborted) throw new Error('Speech cancelled.');
    const bound = linkedSignal(25000, signal);
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, input: text, voice, response_format: 'wav' }),
        signal: bound.signal,
      });
    } catch (e) {
      bound.done();
      if (signal?.aborted) throw new Error('Speech cancelled.');
      throw new Error(`Could not reach ${p.label} to speak the reply (${errorText(e)}). Check your connection.`);
    }
    try {
      if (!res.ok) {
        let body = '';
        try {
          body = await res.text();
        } catch {
          /* ignore */
        }
        if (signal?.aborted) throw new Error('Speech cancelled.');
        const msg = ttsError(p.label, res.status, body);
        if ((res.status === 400 || res.status === 404) && model !== models[models.length - 1].model) {
          lastError = new Error(msg);
          continue;
        }
        throw new Error(msg);
      }
      const ctype = (res.headers.get('content-type') || '').toLowerCase();
      const buf = Buffer.from(await res.arrayBuffer());
      if (signal?.aborted) throw new Error('Speech cancelled.');
      if (ctype.includes('application/json')) {
        let detail = '';
        try {
          const j = JSON.parse(buf.toString('utf8'));
          const m = j?.error?.message ?? j?.message ?? j?.error;
          if (typeof m === 'string') detail = m.trim().slice(0, 200);
        } catch {
          /* ignore */
        }
        throw new Error(`${p.label} could not make a spoken reply${detail ? `: ${detail}` : '.'}`);
      }
      if (!buf.length) {
        lastError = new Error(`${p.label} returned no audio.`);
        continue;
      }
      const mime = ctype.startsWith('audio/') ? ctype.split(';')[0].trim() : 'audio/wav';
      return { audioBase64: buf.toString('base64'), mime };
    } finally {
      bound.done();
    }
  }
  throw lastError || new Error(`${p.label} could not speak the reply.`);
}

/**
 * Speak a reply aloud with a Gemini TTS model. Streams audio chunks to onChunk when possible
 * (low latency), and falls back to one full WAV clip in the result.
 */
export async function speakWithProviders(
  providers: VoiceProvider[],
  text: string,
  onChunk?: (audioBase64: string, sampleRate: number) => void,
  signal?: AbortSignal,
): Promise<SpeakResult> {
  const cancelled = (): SpeakResult => ({ ok: false, error: 'Speech cancelled.', cancelled: true });
  if (signal?.aborted) return cancelled();
  const clean = String(text || '')
    .replace(/```[\s\S]*?```/g, ' code block ')
    .replace(/[`*_#>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return { ok: false, error: 'Nothing to speak.' };
  const short = clean.length > 700 ? clean.slice(0, 697) + '…' : clean;
  const usable = (providers || []).filter(canSpeak);
  if (!usable.length) {
    return { ok: false, error: noVoiceProviderError(providers, 'make spoken replies') };
  }
  let lastError = '';
  for (const p of usable) {
    if (signal?.aborted) return cancelled();
    try {
      if (!isGeminiProvider(p)) {
        const spoken = await openaiSpeak(p, short, signal);
        if (signal?.aborted) return cancelled();
        if (spoken.audioBase64) {
          return { ok: true, audioBase64: spoken.audioBase64, mime: spoken.mime, provider: p.label };
        }
        lastError = 'The voice reply was empty.';
        continue;
      }
      if (onChunk) {
        try {
          const streamed = await geminiSpeakStream(p, short, onChunk, signal);
          if (signal?.aborted) return cancelled();
          if (streamed) return { ok: true, streamed: true, provider: p.label };
        } catch {
          if (signal?.aborted) return cancelled();
          /* fall back to the full clip below */
        }
      }
      if (signal?.aborted) return cancelled();
      const audioBase64 = await geminiSpeak(p, short, signal);
      if (signal?.aborted) return cancelled();
      if (audioBase64) return { ok: true, audioBase64, mime: 'audio/wav', provider: p.label };
      lastError = 'The voice reply was empty.';
    } catch (e) {
      if (signal?.aborted) return cancelled();
      lastError = errorText(e);
    }
  }
  if (signal?.aborted) return cancelled();
  return { ok: false, error: lastError || 'Could not speak the reply.' };
}

/**
 * Order providers for voice: last working provider first, then Gemini (streaming TTS and fast
 * native audio), then OpenAI, then the active provider, then other compatible ones. Chat
 * providers that do not carry voice endpoints therefore never add latency ahead of a working
 * voice provider.
 */
export function orderVoiceProviders(
  activeId: string,
  providers: Array<Omit<VoiceProvider, 'apiKey' | 'model'> & { apiKey?: string; model?: string }>,
  preferredId?: string,
): VoiceProvider[] {
  const list = providers.map((p) => ({ ...p, apiKey: p.apiKey || '', model: p.model || '' }));
  const rank = (p: VoiceProvider): number => {
    if (preferredId && p.id === preferredId) return 0;
    if (isGeminiProvider(p)) return 1;
    if (isOpenAiProvider(p)) return 2;
    if (p.id === activeId) return 3;
    return 4;
  };
  return list
    .map((p, i) => ({ p, i }))
    .sort((a, b) => rank(a.p) - rank(b.p) || a.i - b.i)
    .map((x) => x.p);
}
