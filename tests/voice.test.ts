import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  cleanSpeechText,
  diffStreamText,
  speechNorm,
  splitSpeakable,
} from '../src/renderer/speechStream';
import { orderVoiceProviders, speakWithProviders, ttsModelsFor, type VoiceProvider } from '../src/main/voice';

describe('speechStream helpers', () => {
  it('cleans markdown, code blocks and links before speaking', () => {
    expect(cleanSpeechText('**Bold** and `code`')).toBe('Bold and code');
    expect(cleanSpeechText('See [OpenAI](https://openai.com) now')).toBe('See OpenAI now');
    expect(cleanSpeechText('Before ```const x = 1;``` after')).toBe('Before code block after');
    expect(cleanSpeechText('  # Heading\n- item  ')).toBe('Heading item');
  });

  it('normalizes speech for final-summary dedupe', () => {
    expect(speechNorm('Opened Calculator. What else?')).toBe('openedcalculatorwhatelse');
    expect(speechNorm('Opened Calculator!')).toBe('openedcalculator');
    expect(speechNorm('Café — déjà vu.')).toBe('cafédéjàvu');
  });

  it('diffs growing snapshots, rolling-tail caps and new turns', () => {
    expect(diffStreamText('', 'Hello')).toEqual({ delta: 'Hello', reset: false });
    expect(diffStreamText('Hello', 'Hello world')).toEqual({ delta: ' world', reset: false });
    expect(diffStreamText('Hello', 'Hello')).toEqual({ delta: '', reset: false });
    expect(diffStreamText('Hello', '')).toEqual({ delta: '', reset: false });
    expect(diffStreamText('Hello world', 'Goodbye')).toEqual({ delta: 'Goodbye', reset: true });

    // The runner keeps only the last 1400 characters: appends must recover exactly the delta.
    const chunks = ['A'.repeat(700), 'B'.repeat(400), 'C'.repeat(300), 'D'.repeat(200), 'E'.repeat(100)];
    let full = '';
    let shown = '';
    for (const part of chunks) {
      full += part;
      const next = full.length > 1400 ? full.slice(-1400) : full;
      const { delta, reset } = diffStreamText(shown, next);
      expect(reset).toBe(false);
      expect(delta).toBe(part);
      shown = next;
    }
  });

  it('splits streaming text into speakable sentences and keeps partial text buffered', () => {
    let pending = '';
    const spoken: string[] = [];
    const feed = (chunk: string) => {
      pending += chunk;
      const out = splitSpeakable(pending);
      spoken.push(...out.chunks);
      pending = out.rest;
    };
    feed('Hello wor');
    expect(spoken).toEqual([]);
    feed('ld. Next sentence');
    expect(spoken).toEqual(['Hello world.']);
    feed(' is here! And more');
    expect(spoken).toEqual(['Hello world.', 'Next sentence is here!']);
    expect(pending).toBe('And more');
  });

  it('does not split abbreviations, decimals, domains or markdown punctuation', () => {
    const out = splitSpeakable('Dr. Smith paid 3.14 dollars at example.com today. Then he left! ');
    expect(out.chunks).toEqual(['Dr. Smith paid 3.14 dollars at example.com today.', 'Then he left!']);
    expect(out.rest).toBe('');
    const md = splitSpeakable('**Done** now. `next` step.\nSecond line. ');
    expect(md.chunks.map(cleanSpeechText)).toEqual(['Done now.', 'next step.', 'Second line.']);
  });

  it('flushes long run-on text at a word boundary and handles newlines', () => {
    const long = `${'word '.repeat(70)}end`;
    const out = splitSpeakable(long, 80);
    expect(out.chunks.length).toBeGreaterThan(1);
    expect(out.chunks[0].length).toBeLessThanOrEqual(80);
    const rebuilt = out.rest ? `${out.chunks.join(' ')} ${out.rest}` : out.chunks.join(' ');
    expect(rebuilt).toBe(long.trim());
    const lines = splitSpeakable('Line one\nLine two\n\nLine three');
    expect(lines.chunks).toEqual(['Line one', 'Line two']);
    expect(lines.rest).toBe('Line three');
    const done = splitSpeakable('Line one\nLine two\n\nLine three\n');
    expect(done.chunks).toEqual(['Line one', 'Line two', 'Line three']);
    expect(done.rest).toBe('');
  });
});

describe('spoken reply streaming/cancel in main', () => {
  const fetchMock = vi.fn();
  const origFetch = globalThis.fetch;

  beforeAll(() => {
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    fetchMock.mockReset();
  });
  afterAll(() => {
    globalThis.fetch = origFetch;
  });

  const gemini: VoiceProvider = {
    id: 'g',
    label: 'Gemini',
    kind: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKey: 'k',
    preset: 'gemini',
    models: ['gemini-2.5-flash-preview-tts', 'gemini-3.1-flash-tts-preview'],
  };

  it('sorts TTS models newest/fastest first', () => {
    expect(ttsModelsFor(gemini).slice(0, 3)).toEqual([
      'gemini-3.1-flash-tts-preview',
      'gemini-2.5-flash-preview-tts',
      'gemini-2.5-pro-preview-tts',
    ]);
  });

  it('orders the preferred provider first, then Gemini and OpenAI', () => {
    const base = { apiKey: 'k', label: 'x', kind: 'openai' as const, models: [] };
    const list = [
      { ...base, id: 'custom', label: 'Custom', baseUrl: 'https://example.com/v1', preset: 'custom' },
      { ...base, id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', preset: 'openai' },
      { ...base, id: 'gemini', label: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', preset: 'gemini' },
    ];
    expect(orderVoiceProviders('custom', list).map((p) => p.id)).toEqual(['gemini', 'openai', 'custom']);
    expect(orderVoiceProviders('custom', list, 'custom').map((p) => p.id)[0]).toBe('custom');
  });

  it('aborts in-flight TTS promptly and stops trying more models/providers', async () => {
    let calls = 0;
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      calls++;
      return new Promise((_resolve, reject) => {
        const signal = init.signal as AbortSignal;
        const fail = () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        if (signal.aborted) fail();
        else signal.addEventListener('abort', fail, { once: true });
      });
    });
    const ctrl = new AbortController();
    const pending = speakWithProviders([gemini], 'Hello there.', () => undefined, ctrl.signal);
    await Promise.resolve();
    expect(calls).toBe(1);
    ctrl.abort();
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.cancelled).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(1);
  });

  it('returns cancelled immediately when already aborted', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const result = await speakWithProviders([gemini], 'Hello there.', () => undefined, ctrl.signal);
    expect(result.cancelled).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('streams Gemini PCM chunks to onChunk before resolving', async () => {
    const pcm = Buffer.alloc(16, 1).toString('base64');
    const sse =
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;rate=24000', data: pcm } }] } }] })}\n\n` +
      'data: [DONE]\n\n';
    fetchMock.mockImplementation(async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const chunks: Array<{ data: string; rate: number }> = [];
    const result = await speakWithProviders([gemini], 'Streamed reply.', (data, rate) => chunks.push({ data, rate }));
    expect(result.ok).toBe(true);
    expect(result.streamed).toBe(true);
    expect(chunks).toEqual([{ data: pcm, rate: 24000 }]);
  });
});

describe('renderer speech session queue', () => {
  type Pending = { text: string; requestId: string; resolve: (v: any) => void };
  const calls: Pending[] = [];
  const cancelSpeech = vi.fn(() => {
    // Mimic main: abort the active request so finish() can settle.
    const active = calls.find((c) => !(c as any).settled);
    if (active) {
      (active as any).settled = true;
      active.resolve({ ok: false, error: 'Speech cancelled.', cancelled: true });
    }
  });
  const sources: FakeSource[] = [];

  class FakeSource {
    buffer: any;
    startedAt = -1;
    stopped = false;
    onended: (() => void) | null = null;
    connect() {
      /* no-op */
    }
    start(t: number) {
      this.startedAt = t;
    }
    stop() {
      this.stopped = true;
    }
  }
  let fakeNow = 0;
  class FakeAudioContext {
    state = 'running';
    destination = {};
    get currentTime() {
      // Fast clock: 1 audio second = 10 ms real time so playback-drain waits stay short.
      return fakeNow++;
    }
    resume() {
      return Promise.resolve();
    }
    createBuffer(_ch: number, length: number, rate: number) {
      return { duration: length / Math.max(1, rate), getChannelData: () => new Float32Array(length) };
    }
    createBufferSource() {
      const src = new FakeSource();
      sources.push(src);
      return src;
    }
    async decodeAudioData() {
      return { duration: 0.001, getChannelData: () => new Float32Array(1) };
    }
  }

  const fakeWindow = {
    AudioContext: FakeAudioContext,
    openSee: {
      speakText: vi.fn((text: string, requestId: string) => {
        return new Promise((resolve) => {
          calls.push({ text, requestId, resolve });
        });
      }),
      cancelSpeech,
    },
  };

  beforeAll(() => {
    (globalThis as any).window = fakeWindow;
  });
  afterAll(() => {
    delete (globalThis as any).window;
  });
  afterEach(() => {
    calls.length = 0;
    sources.length = 0;
    cancelSpeech.mockClear();
    fakeWindow.openSee.speakText.mockClear();
  });

  it('synthesizes queued sentences one at a time in order and waits for finish', async () => {
    const { createSpeechSession, stopSpeaking } = await import('../src/renderer/voice');
    stopSpeaking();
    calls.length = 0;
    const session = createSpeechSession();
    session.enqueue('One.');
    session.enqueue('Two.');
    // Second sentence must wait until the first request resolves (serial, not parallel).
    expect(calls.map((c) => c.text)).toEqual(['One.']);
    const done = session.finish();
    const first = calls[0];
    first.resolve({ ok: true, audioBase64: Buffer.alloc(8).toString('base64'), mime: 'audio/wav' });
    await new Promise((r) => setTimeout(r, 5));
    expect(calls.map((c) => c.text)).toEqual(['One.', 'Two.']);
    // Queue another sentence after finish() was called is ignored (text is closed).
    session.enqueue('Late.');
    calls[1].resolve({ ok: true, audioBase64: Buffer.alloc(8).toString('base64'), mime: 'audio/wav' });
    const out = await done;
    expect(out).toEqual({ ok: true });
    expect(calls.map((c) => c.text)).toEqual(['One.', 'Two.']);
    expect(calls[0].requestId).toMatch(/^sp-\d+-\d+$/);
    expect(calls[0].requestId).not.toBe(calls[1].requestId);
  });

  it('cancels the active request and drops queued sentences', async () => {
    const { createSpeechSession, onSpeakingChange } = await import('../src/renderer/voice');
    const speaking: boolean[] = [];
    const off = onSpeakingChange((on) => speaking.push(on));
    const session = createSpeechSession();
    session.enqueue('First.');
    session.enqueue('Second.');
    const done = session.finish();
    expect(speaking[speaking.length - 1]).toBe(true);
    session.cancel();
    expect(cancelSpeech).toHaveBeenCalled();
    const out = await done;
    expect(out.cancelled).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.map((c) => c.text)).toEqual(['First.']);
    expect(speaking[speaking.length - 1]).toBe(false);
    off();
  });

  it('routes streamed chunks only for issued request ids', async () => {
    const { createSpeechSession, playSpeakChunk, stopSpeaking } = await import('../src/renderer/voice');
    stopSpeaking();
    sources.length = 0;
    const session = createSpeechSession();
    session.enqueue('Streamed.');
    expect(calls.length).toBe(1);
    const goodId = calls[0].requestId;
    const pcm = Buffer.alloc(64, 3).toString('base64');
    const before = sources.length;
    playSpeakChunk(pcm, 24000, 'sp-other-1');
    expect(sources.length).toBe(before);
    playSpeakChunk(pcm, 24000, goodId);
    expect(sources.length).toBe(before + 1);
    calls[0].resolve({ ok: true, streamed: true });
    const out = await session.finish();
    expect(out.ok).toBe(true);
  });
});
