// Voice command hook: microphone capture → silence detection → 16 kHz WAV → transcription IPC.
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  bytesToBase64,
  concatChunks,
  downsample,
  encodeWavPcm16,
  micErrorMessage,
  rms,
  speakText,
  stopSpeaking,
  VOICE_SAMPLE_RATE,
} from './voice';

export type VoicePhase = 'idle' | 'listening' | 'transcribing';

interface RecSession {
  stream: MediaStream;
  ctx: AudioContext;
  source: MediaStreamAudioSourceNode;
  proc: ScriptProcessorNode;
  chunks: Float32Array[];
  rate: number;
}

interface RecMeter {
  startedAt: number;
  calibrated: boolean;
  calibSum: number;
  calibCount: number;
  noiseFloor: number;
  speechMs: number;
  lastVoiceAt: number;
  heardSpeech: boolean;
  finishing: boolean;
}

export interface VoiceControls {
  phase: VoicePhase;
  /** Smoothed 0..1 input level for the live meter. */
  level: number;
  /** Whole seconds spent listening. */
  seconds: number;
  toggle(): void;
  start(): void;
  stop(): void;
  cancel(): void;
}

export function useVoice(opts: {
  onTranscript: (text: string) => void;
  onError: (message: string) => void;
}): VoiceControls {
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [level, setLevel] = useState(0);
  const [seconds, setSeconds] = useState(0);

  const phaseRef = useRef<VoicePhase>('idle');
  const sessionRef = useRef<RecSession | null>(null);
  const meterRef = useRef<RecMeter | null>(null);
  const startingRef = useRef(false);
  const aliveRef = useRef(true);
  const jobSeq = useRef(0);
  const startSeq = useRef(0);
  const cbs = useRef(opts);
  cbs.current = opts;

  const setPhaseSafe = useCallback((p: VoicePhase) => {
    phaseRef.current = p;
    setPhase(p);
  }, []);

  const teardown = useCallback(() => {
    const s = sessionRef.current;
    sessionRef.current = null;
    meterRef.current = null;
    if (!s) return;
    try {
      s.proc.onaudioprocess = null;
    } catch {
      /* ignore */
    }
    try {
      s.source.disconnect();
    } catch {
      /* ignore */
    }
    try {
      s.proc.disconnect();
    } catch {
      /* ignore */
    }
    try {
      s.stream.getTracks().forEach((t) => t.stop());
    } catch {
      /* ignore */
    }
    try {
      void s.ctx.close();
    } catch {
      /* ignore */
    }
  }, []);

  const finish = useCallback(
    async (manual: boolean) => {
      const session = sessionRef.current;
      const meter = meterRef.current;
      if (!session || !meter || meter.finishing || phaseRef.current !== 'listening') return;
      meter.finishing = true;
      const heard = meter.heardSpeech;
      const chunks = session.chunks.slice();
      const rate = session.rate;
      teardown();
      setLevel(0);
      setSeconds(0);

      if (!chunks.length || (!heard && !manual)) {
        setPhaseSafe('idle');
        cbs.current.onError("I didn't hear anything. Tap the mic and try again.");
        return;
      }
      const samples = downsample(concatChunks(chunks), rate, VOICE_SAMPLE_RATE);
      if (samples.length < VOICE_SAMPLE_RATE * 0.2) {
        setPhaseSafe('idle');
        cbs.current.onError('That was too short — hold the mic and speak your command.');
        return;
      }

      const job = ++jobSeq.current;
      setPhaseSafe('transcribing');
      try {
        const wav = encodeWavPcm16(samples, VOICE_SAMPLE_RATE);
        const res = await window.openSee.transcribeAudio(bytesToBase64(wav), 'audio/wav');
        if (job !== jobSeq.current || !aliveRef.current) return;
        const text = (res?.text || '').trim();
        if (res?.ok && text) {
          setPhaseSafe('idle');
          cbs.current.onTranscript(text);
        } else {
          setPhaseSafe('idle');
          cbs.current.onError(res?.error || 'Could not transcribe that. Try again.');
        }
      } catch (e) {
        if (job !== jobSeq.current || !aliveRef.current) return;
        setPhaseSafe('idle');
        cbs.current.onError((e as Error)?.message || 'Could not transcribe that. Try again.');
      }
    },
    [setPhaseSafe, teardown],
  );

  const start = useCallback(async () => {
    if (startingRef.current || phaseRef.current !== 'idle') return;
    stopSpeaking();
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : null;
    if (!md || typeof md.getUserMedia !== 'function') {
      cbs.current.onError('Voice capture is not available here.');
      return;
    }
    startingRef.current = true;
    const myStart = ++startSeq.current;
    let stream: MediaStream;
    try {
      stream = await md.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (e) {
      if (myStart === startSeq.current) startingRef.current = false;
      if (myStart === startSeq.current && aliveRef.current) cbs.current.onError(micErrorMessage(e));
      return;
    }
    if (myStart !== startSeq.current || !aliveRef.current || phaseRef.current !== 'idle') {
      try {
        stream.getTracks().forEach((t) => t.stop());
      } catch {
        /* ignore */
      }
      if (myStart === startSeq.current) startingRef.current = false;
      return;
    }

    let ctx: AudioContext;
    try {
      const Ctor: typeof AudioContext =
        window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      ctx = new Ctor();
      if (ctx.state === 'suspended') {
        try {
          await ctx.resume();
        } catch {
          /* ignore */
        }
      }
    } catch {
      try {
        stream.getTracks().forEach((t) => t.stop());
      } catch {
        /* ignore */
      }
      startingRef.current = false;
      cbs.current.onError('Could not start audio capture on this device.');
      return;
    }

    let source: MediaStreamAudioSourceNode;
    let proc: ScriptProcessorNode;
    try {
      source = ctx.createMediaStreamSource(stream);
      proc = ctx.createScriptProcessor(4096, 1, 1);
    } catch {
      try {
        stream.getTracks().forEach((t) => t.stop());
      } catch {
        /* ignore */
      }
      try {
        void ctx.close();
      } catch {
        /* ignore */
      }
      startingRef.current = false;
      cbs.current.onError('Could not start audio capture on this device.');
      return;
    }

    const session: RecSession = { stream, ctx, source, proc, chunks: [], rate: ctx.sampleRate || 48000 };
    const meter: RecMeter = {
      startedAt: performance.now(),
      calibrated: false,
      calibSum: 0,
      calibCount: 0,
      noiseFloor: 0.01,
      speechMs: 0,
      lastVoiceAt: 0,
      heardSpeech: false,
      finishing: false,
    };
    sessionRef.current = session;
    meterRef.current = meter;
    startingRef.current = false;
    setLevel(0);
    setSeconds(0);

    proc.onaudioprocess = (e: AudioProcessingEvent) => {
      if (meter.finishing || phaseRef.current !== 'listening') return;
      const input = e.inputBuffer.getChannelData(0);
      if (!input || !input.length) return;
      const copy = new Float32Array(input.length);
      copy.set(input);
      session.chunks.push(copy);
      const r = rms(copy);
      const now = performance.now();
      const blockMs = (copy.length / session.rate) * 1000;
      if (!meter.calibrated) {
        meter.calibSum += r;
        meter.calibCount++;
        if (now - meter.startedAt >= 220) {
          meter.calibrated = true;
          meter.noiseFloor = Math.max(0.0005, Math.min(0.03, meter.calibSum / Math.max(1, meter.calibCount)));
        }
      } else {
        const threshold = Math.max(0.014, meter.noiseFloor * 2.6);
        const voice = r > threshold;
        if (voice) {
          meter.speechMs += blockMs;
          meter.lastVoiceAt = now;
          if (meter.speechMs >= 140) meter.heardSpeech = true;
        } else if (!meter.heardSpeech) {
          meter.noiseFloor = meter.noiseFloor * 0.92 + r * 0.08;
        }
        if (meter.heardSpeech && now - meter.lastVoiceAt >= 650) {
          void finish(false);
          return;
        }
        if (!meter.heardSpeech && now - meter.startedAt >= 9000) {
          teardown();
          setLevel(0);
          setSeconds(0);
          setPhaseSafe('idle');
          cbs.current.onError("I didn't hear anything. Tap the mic and try again.");
          return;
        }
        if (now - meter.startedAt >= 30000) {
          void finish(false);
          return;
        }
      }
      const target = Math.min(1, r * 16);
      setLevel((prev) => prev + (target - prev) * 0.45);
      const secs = Math.floor((now - meter.startedAt) / 1000);
      setSeconds((prev) => (prev === secs ? prev : secs));
    };

    setPhaseSafe('listening');
    try {
      source.connect(proc);
      proc.connect(ctx.destination);
    } catch {
      teardown();
      setPhaseSafe('idle');
      cbs.current.onError('Could not start audio capture on this device.');
    }
  }, [finish, setPhaseSafe, teardown]);

  const stop = useCallback(() => {
    void finish(true);
  }, [finish]);

  const cancel = useCallback(() => {
    jobSeq.current++;
    startSeq.current++;
    startingRef.current = false;
    teardown();
    setLevel(0);
    setSeconds(0);
    setPhaseSafe('idle');
  }, [setPhaseSafe, teardown]);

  const toggle = useCallback(() => {
    if (phaseRef.current === 'listening') void finish(true);
    else if (phaseRef.current === 'idle') void start();
  }, [finish, start]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      jobSeq.current++;
      startSeq.current++;
      teardown();
    };
  }, [teardown]);

  return { phase, level, seconds, toggle, start, stop, cancel };
}
