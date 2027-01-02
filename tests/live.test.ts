import { describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { LiveEvent, LiveStartResult } from '../src/shared/api';
import {
  LiveService,
  buildGeminiSetup,
  buildOpenAiSessionUpdate,
  geminiLiveUrl,
  isNoiseTranscript,
  liveModelsFor,
  openAiRealtimeUrl,
  parseGeminiMessage,
  parseOpenAiMessage,
  pickLiveTargets,
} from '../src/main/live';
import type { VoiceProvider } from '../src/main/voice';
import { floatPcm16ToBase64, gateFrame, LIVE_GATE_HANGOVER_MS } from '../src/renderer/voice';

describe('live provider selection and URLs', () => {
  const base = {
    apiKey: 'k',
    label: 'x',
    kind: 'openai' as const,
    models: [] as string[],
  };

  it('picks realtime model candidates per protocol', () => {
    const gem = liveModelsFor({
      protocol: 'gemini',
      model: 'gemini-2.5-flash',
      models: ['gemini-2.5-flash-preview-tts', 'gemini-live-1', 'imagen-3'],
    });
    expect(gem[0]).toBe('gemini-live-1');
    expect(gem).toContain('gemini-4-live');
    expect(gem.some((m) => /tts|imagen/i.test(m))).toBe(false);
    expect(new Set(gem).size).toBe(gem.length);

    const preferred = liveModelsFor({
      protocol: 'gemini',
      model: 'models/gemini-4-live',
      models: ['gemini-live-1'],
    });
    expect(preferred[0]).toBe('gemini-4-live');
    expect(preferred[1]).toBe('gemini-live-1');

    const openai = liveModelsFor({
      protocol: 'openai',
      model: 'gpt-4o',
      models: ['gpt-4o-mini', 'gpt-realtime-mini'],
    });
    expect(openai[0]).toBe('gpt-realtime-mini');
    expect(openai).toContain('gpt-realtime-2.1');
    expect(openai.some((m) => m === 'gpt-4o')).toBe(false);
  });

  it('ranks live-capable providers and drops unsupported or keyless ones', () => {
    const providers: VoiceProvider[] = [
      { ...base, id: 'custom', baseUrl: 'https://example.com/v1', preset: 'custom' },
      { ...base, id: 'groq', baseUrl: 'https://api.groq.com/openai/v1', preset: 'groq' },
      { ...base, id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', preset: 'openai' },
      { ...base, id: 'gemini', label: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', preset: 'gemini' },
      { ...base, id: 'nokey', apiKey: '', baseUrl: 'https://api.openai.com/v1', preset: 'openai' },
    ];
    expect(pickLiveTargets(providers, 'openai').map((t) => t.id)).toEqual(['openai', 'gemini']);
    expect(pickLiveTargets(providers, 'openai', 'gemini').map((t) => t.id)).toEqual(['gemini', 'openai']);
    const targets = pickLiveTargets(providers, 'openai');
    expect(targets[0].protocol).toBe('openai');
    expect(targets[1].protocol).toBe('gemini');
    expect(targets[1].models.length).toBeGreaterThan(0);
  });

  it('builds Gemini Live and OpenAI Realtime WebSocket URLs', () => {
    expect(geminiLiveUrl('https://generativelanguage.googleapis.com/v1beta/openai')).toBe(
      'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
    );
    expect(geminiLiveUrl('http://localhost:8080/v1')).toBe(
      'ws://localhost:8080/ws/google.ai.generativelanguage.v1.GenerativeService.BidiGenerateContent',
    );
    expect(openAiRealtimeUrl('https://api.openai.com/v1/', 'gpt-realtime-2.1')).toBe(
      'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1',
    );
    expect(openAiRealtimeUrl('http://localhost:1234/v1', 'realtime-mini')).toBe(
      'ws://localhost:1234/v1/realtime?model=realtime-mini',
    );
  });

  it('builds realtime setup payloads with audio output, VAD and desktop tools', () => {
    const gem = buildGeminiSetup('models/gemini-4-live', 'be nice', [
      { name: 'run_task', description: 'run', parameters: { type: 'object' } },
    ]) as { setup: any };
    expect(gem.setup.model).toBe('models/gemini-4-live');
    expect(gem.setup.generationConfig.responseModalities).toEqual(['AUDIO']);
    expect(gem.setup.systemInstruction.parts[0].text).toBe('be nice');
    expect(gem.setup.tools[0].functionDeclarations[0].name).toBe('run_task');
    expect(gem.setup.inputAudioTranscription).toEqual({});
    expect(gem.setup.outputAudioTranscription).toEqual({});
    expect(gem.setup.realtimeInputConfig.activityHandling).toBe('START_OF_ACTIVITY_INTERRUPTS');
    expect(gem.setup.contextWindowCompression).toEqual({ slidingWindow: {} });
    expect(gem.setup.sessionResumption).toEqual({});
    const resumed = buildGeminiSetup('gemini-live-1', 'p', [], 'handle-1') as { setup: any };
    expect(resumed.setup.sessionResumption).toEqual({ handle: 'handle-1' });

    const oa = buildOpenAiSessionUpdate('be nice', [
      { name: 'run_task', description: 'run', parameters: { type: 'object' } },
    ]) as any;
    expect(oa.type).toBe('session.update');
    expect(oa.session.output_modalities).toEqual(['audio']);
    expect(oa.session.audio.input.format).toEqual({ type: 'audio/pcm', rate: 24000 });
    expect(oa.session.audio.input.turn_detection.type).toBe('server_vad');
    expect(oa.session.tools[0]).toMatchObject({ type: 'function', name: 'run_task' });
  });
});

describe('realtime event parsing', () => {
  it('parses Gemini Live setup, audio, transcripts, tools and interruptions', () => {
    expect(parseGeminiMessage({ setupComplete: {} })).toMatchObject({ setupComplete: true });
    expect(
      parseGeminiMessage({ sessionResumptionUpdate: { newHandle: 'h-2' } }),
    ).toMatchObject({ resumptionHandle: 'h-2' });

    const msg = parseGeminiMessage({
      serverContent: {
        inputTranscription: { text: 'open notepad' },
        modelTurn: {
          parts: [
            { thought: true, text: 'thinking' },
            { inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } },
            { text: 'On it.' },
          ],
        },
        outputTranscription: { text: ' On it.' },
        turnComplete: true,
        interactionStatus: 'IN_PROGRESS',
      },
    });
    expect(msg.inputText).toBe('open notepad');
    expect(msg.audio).toEqual({ data: 'AAAA', sampleRate: 24000 });
    expect(msg.outputText).toBe('On it. On it.');
    expect(msg.turnComplete).toBeUndefined();

    const done = parseGeminiMessage({
      serverContent: { turnComplete: true, interactionStatus: 'IDLE' },
    });
    expect(done.turnComplete).toBe(true);

    const cut = parseGeminiMessage({
      serverContent: {
        interrupted: true,
        modelTurn: { parts: [{ text: 'cut off' }] },
        outputTranscription: { text: 'cut off' },
      },
    });
    expect(cut.interrupted).toBe(true);
    expect(cut.outputText).toBeUndefined();

    const tool = parseGeminiMessage({
      toolCall: {
        functionCalls: [
          { id: 'c1', name: 'run_task', args: { task: 'open notepad' } },
          { id: 'c2', name: 'stop_task', args: '{}' },
          { id: 'c3', name: '' },
        ],
      },
    });
    expect(tool.toolCalls).toEqual([
      { id: 'c1', name: 'run_task', args: { task: 'open notepad' } },
      { id: 'c2', name: 'stop_task', args: {} },
    ]);
    expect(parseGeminiMessage({ error: { message: 'bad key' } }).error).toBe('bad key');
  });

  it('parses OpenAI Realtime audio, transcripts, tool calls and errors', () => {
    expect(
      parseOpenAiMessage({ type: 'response.output_audio.delta', delta: 'QUJD' }),
    ).toEqual({ audio: { data: 'QUJD', sampleRate: 24000 } });
    expect(
      parseOpenAiMessage({ type: 'response.output_audio_transcript.delta', delta: 'Hi' }),
    ).toEqual({ outputText: 'Hi' });
    expect(
      parseOpenAiMessage({ type: 'response.audio_transcript.delta', delta: ' there' }),
    ).toEqual({ outputText: ' there' });
    expect(
      parseOpenAiMessage({ type: 'conversation.item.input_audio_transcription.delta', delta: 'open' }),
    ).toEqual({ inputText: 'open' });
    expect(
      parseOpenAiMessage({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'open notepad',
      }),
    ).toEqual({ inputText: 'open notepad', inputTextFinal: true });
    expect(parseOpenAiMessage({ type: 'input_audio_buffer.speech_started' })).toEqual({
      interrupted: true,
    });
    expect(
      parseOpenAiMessage({
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          status: 'completed',
          call_id: 'call_1',
          name: 'run_task',
          arguments: '{"task":"open notepad"}',
        },
      }),
    ).toEqual({
      toolCalls: [{ id: 'call_1', name: 'run_task', args: { task: 'open notepad' } }],
    });
    expect(
      parseOpenAiMessage({
        type: 'response.output_item.done',
        item: { type: 'message', role: 'assistant' },
      }),
    ).toEqual({});
    expect(parseOpenAiMessage({ type: 'response.done', response: { status: 'cancelled' } })).toEqual({
      interrupted: true,
      turnComplete: true,
    });
    expect(parseOpenAiMessage({ type: 'response.done', response: { status: 'completed' } })).toEqual({
      turnComplete: true,
    });
    expect(parseOpenAiMessage({ type: 'error', error: { message: 'rate limited' } }).error).toBe(
      'rate limited',
    );
  });
});

describe('live tool bridge', () => {
  it('drives the desktop runner through realtime function calls', async () => {
    const calls: string[] = [];
    let active = false;
    const fakeRunner = {
      run: { id: '' },
      isActive: () => active,
      stop: () => {
        calls.push('stop');
        active = false;
      },
      start: (task: string, mode: string) => {
        calls.push(`start:${mode}:${task}`);
        active = true;
        fakeRunner.run = { id: 'run_1' };
      },
      answerAsk: (text: string) => {
        calls.push(`answer:${text}`);
        return true;
      },
      decideRisk: (d: string) => {
        calls.push(`risk:${d}`);
        return true;
      },
    };
    const fakeStore = {
      settings: { providerId: '', defaultMode: 'act' },
      providers: [],
      getApiKey: () => '',
      getModels: () => [],
    };
    const service = new LiveService({ store: fakeStore as any, runner: fakeRunner as any });
    const call = (name: string, args: Record<string, unknown>) =>
      (service as any).executeTool(name, args) as Promise<Record<string, unknown>>;

    expect(await call('run_task', {})).toMatchObject({ ok: false });
    expect(await call('run_task', { task: 'open notepad' })).toMatchObject({
      ok: true,
      status: 'started',
    });
    expect(calls).toEqual(['start:act:open notepad']);

    // A new request stops the running task first, then starts the new one.
    expect(await call('run_task', { task: 'open calc' })).toMatchObject({ ok: true });
    expect(calls).toEqual(['start:act:open notepad', 'stop', 'start:act:open calc']);

    expect(await call('stop_task', {})).toMatchObject({ ok: true, status: 'stopping' });
    expect(await call('answer_task', { answer: 'yes' })).toMatchObject({ ok: true });
    expect(await call('answer_task', { answer: '' })).toMatchObject({ ok: false });
    expect(await call('decide_risk', { decision: 'allow' })).toMatchObject({
      ok: true,
      decision: 'allow',
    });
    expect(await call('decide_risk', { decision: 'no' })).toMatchObject({
      ok: true,
      decision: 'deny',
    });
    expect(await call('unknown', {})).toMatchObject({ ok: false });
    expect(calls).toEqual([
      'start:act:open notepad',
      'stop',
      'start:act:open calc',
      'stop',
      'answer:yes',
      'risk:allow',
      'risk:deny',
    ]);
  });
});

describe('live microphone encoding', () => {
  it('encodes float samples as little-endian PCM16 base64', () => {
    const b64 = floatPcm16ToBase64(new Float32Array([0, 0.5, -0.5, 1, -1]));
    const raw = atob(b64);
    const bytes = Array.from(raw, (c) => c.charCodeAt(0));
    expect(bytes).toEqual([
      0x00, 0x00,
      0x00, 0x40,
      0x00, 0xc0,
      0xff, 0x7f,
      0x00, 0x80,
    ]);
  });
});

async function waitFor(check: () => boolean, ms = 1500): Promise<void> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 8));
  if (!check()) throw new Error('Timed out waiting for condition');
}

function liveServiceWith(baseUrl: string, preset: string, runner: any) {
  const store = {
    settings: { providerId: 'p', defaultMode: 'act', model: '' },
    providers: [{ id: 'p', label: 'Local', kind: 'openai', baseUrl, preset }],
    getApiKey: () => 'test-key',
    getModels: () => [],
  };
  const service = new LiveService({ store: store as any, runner });
  const events: LiveEvent[] = [];
  const sender = {
    isDestroyed: () => false,
    send: (channel: string, ev: LiveEvent) => {
      if (channel === 'live:event') events.push(ev);
    },
  };
  return { service, events, sender };
}

function fakeRunner() {
  const calls: string[] = [];
  const runner = {
    run: { id: '' },
    isActive: () => false,
    stop: () => calls.push('stop'),
    start: (task: string, mode: string) => {
      calls.push(`start:${mode}:${task}`);
      runner.run = { id: 'run_live' };
    },
    answerAsk: () => true,
    decideRisk: () => true,
  };
  return { runner, calls };
}

async function withServer(
  accept: (socket: WebSocket, reqUrl: string, headers: Record<string, unknown>) => void,
  run: (base: string) => Promise<void>,
): Promise<void> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const addr = wss.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const urls: string[] = [];
  const auths: string[] = [];
  wss.on('connection', (socket, req) => {
    urls.push(req.url || '');
    auths.push(String(req.headers['x-goog-api-key'] || req.headers.authorization || ''));
    accept(socket, req.url || '', req.headers as Record<string, unknown>);
  });
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
  liveTestMeta.urls = urls;
  liveTestMeta.auths = auths;
}
const liveTestMeta = { urls: [] as string[], auths: [] as string[] };

describe('live service over a local WebSocket', () => {
  it('runs a Gemini Live session: setup, audio in, audio out, tools and close', async () => {
    let setupMsg: any = null;
    let audioInMsg: any = null;
    let toolResponseMsg: any = null;
    await withServer(
      (socket) => {
        socket.on('message', (raw) => {
          const msg = JSON.parse(String(raw));
          if (msg.setup) {
            setupMsg = msg;
            socket.send(JSON.stringify({ setupComplete: {} }));
          } else if (msg.realtimeInput?.audio) {
            audioInMsg = msg;
            socket.send(
              JSON.stringify({
                serverContent: {
                  inputTranscription: { text: 'open notepad' },
                  modelTurn: {
                    parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'QUJD' } }],
                  },
                  outputTranscription: { text: 'Opening it.' },
                },
              }),
            );
            socket.send(
              JSON.stringify({
                toolCall: { functionCalls: [{ id: 'c1', name: 'run_task', args: { task: 'open notepad' } }] },
              }),
            );
            socket.send(JSON.stringify({ serverContent: { turnComplete: true, interactionStatus: 'IDLE' } }));
          } else if (msg.toolResponse) {
            toolResponseMsg = msg;
          }
        });
      },
      async (base) => {
        const { runner, calls } = fakeRunner();
        const { service, events, sender } = liveServiceWith(`${base}/v1beta/openai`, 'gemini', runner);
        const start: LiveStartResult = await service.start(sender, 'act');
        expect(start).toMatchObject({ ok: true, inputRate: 16000 });
        service.audio('AAAA');
        await waitFor(() => Boolean(toolResponseMsg));
        expect(setupMsg.setup).toMatchObject({
          model: expect.stringMatching(/^models\//),
          generationConfig: { responseModalities: ['AUDIO'] },
        });
        expect(audioInMsg.realtimeInput.audio).toEqual({
          mimeType: 'audio/pcm;rate=16000',
          data: 'AAAA',
        });
        expect(calls).toEqual(['start:act:open notepad']);
        expect(toolResponseMsg.toolResponse.functionResponses[0]).toMatchObject({
          id: 'c1',
          name: 'run_task',
          response: { ok: true, status: 'started' },
        });
        expect(events.some((e) => e.kind === 'status' && e.status === 'speaking')).toBe(true);
        expect(events).toContainEqual({ kind: 'audio', audioBase64: 'QUJD', sampleRate: 24000 });
        expect(events).toContainEqual({ kind: 'input-text', text: 'open notepad' });
        expect(events).toContainEqual({ kind: 'output-text', text: 'Opening it.' });
        service.stop();
      },
    );
    expect(liveTestMeta.urls[0]).toContain(
      '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
    );
    expect(liveTestMeta.auths[0]).toBe('test-key');
  });

  it('runs an OpenAI Realtime session: session update, audio in, audio out and tool output', async () => {
    let sessionUpdate: any = null;
    let audioIn: any = null;
    let toolOut: any[] = [];
    await withServer(
      (socket) => {
        socket.on('message', (raw) => {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'session.update') {
            sessionUpdate = msg;
            socket.send(JSON.stringify({ type: 'session.updated' }));
          } else if (msg.type === 'input_audio_buffer.append') {
            audioIn = msg;
            socket.send(
              JSON.stringify({ type: 'response.output_audio.delta', delta: 'QUJD' }),
            );
            socket.send(
              JSON.stringify({
                type: 'response.output_item.done',
                item: {
                  type: 'function_call',
                  status: 'completed',
                  call_id: 'call_1',
                  name: 'answer_task',
                  arguments: '{"answer":"yes"}',
                },
              }),
            );
          } else if (msg.type === 'conversation.item.create' || msg.type === 'response.create') {
            toolOut.push(msg);
          }
        });
      },
      async (base) => {
        const { runner } = fakeRunner();
        const { service, events, sender } = liveServiceWith(`${base}/v1`, 'openai', runner);
        const start = await service.start(sender, 'act');
        expect(start).toMatchObject({ ok: true, inputRate: 24000 });
        service.audio('AAAA');
        await waitFor(() => toolOut.some((m) => m.type === 'response.create'));
        expect(sessionUpdate.type).toBe('session.update');
        expect(sessionUpdate.session.output_modalities).toEqual(['audio']);
        expect(audioIn).toEqual({ type: 'input_audio_buffer.append', audio: 'AAAA' });
        expect(toolOut[0]).toMatchObject({
          type: 'conversation.item.create',
          item: { type: 'function_call_output', call_id: 'call_1' },
        });
        expect(JSON.parse(toolOut[0].item.output)).toEqual({ ok: true });
        expect(events).toContainEqual({ kind: 'audio', audioBase64: 'QUJD', sampleRate: 24000 });
        service.stop();
      },
    );
    expect(liveTestMeta.urls[0]).toContain('/v1/realtime?model=');
    expect(liveTestMeta.auths[0]).toBe('Bearer test-key');
  });
});

describe('live noise rejection', () => {
  it('drops sound tags, punctuation and filler instead of words', () => {
    for (const noise of ['[music]', '(keyboard clicking)', '*cough*', '...', '', '  ', 'uh', 'Hmm.', 'Thank you.']) {
      expect(isNoiseTranscript(noise)).toBe(true);
    }
  });

  it('keeps real words, including short commands', () => {
    for (const speech of ['open calculator', 'yes', 'no', 'stop', 'Send it to Sara', 'what time is it?']) {
      expect(isNoiseTranscript(speech)).toBe(false);
    }
  });

  it('asks for quiet voice detection from both providers', () => {
    const gem = buildGeminiSetup('gemini-live-1', 'p', []) as { setup: any };
    const aad = gem.setup.realtimeInputConfig.automaticActivityDetection;
    expect(aad.startOfSpeechSensitivity).toBe('START_SENSITIVITY_LOW');
    expect(aad.endOfSpeechSensitivity).toBe('END_SENSITIVITY_LOW');
    const oa = buildOpenAiSessionUpdate() as any;
    expect(oa.session.audio.input.turn_detection.threshold).toBeGreaterThanOrEqual(0.7);
    expect(oa.session.audio.input.turn_detection.silence_duration_ms).toBeGreaterThanOrEqual(500);
  });
});

describe('live input gate', () => {
  const loud = new Float32Array(2048).fill(0.2);
  const quiet = new Float32Array(2048).fill(0.002);

  it('opens on speech and holds open through the hangover', () => {
    const a = gateFrame(loud, -Infinity, 1000);
    expect(a.open).toBe(true);
    const b = gateFrame(quiet, a.lastVoiceAt, 1000 + LIVE_GATE_HANGOVER_MS - 1);
    expect(b.open).toBe(true);
    const c = gateFrame(quiet, b.lastVoiceAt, 1000 + LIVE_GATE_HANGOVER_MS + 1);
    expect(c.open).toBe(false);
  });

  it('keeps room noise closed when no speech was heard', () => {
    expect(gateFrame(quiet, -Infinity, 5000).open).toBe(false);
  });
});
