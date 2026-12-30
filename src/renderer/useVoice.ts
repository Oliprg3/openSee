// Voice command hook: microphone capture → silence detection → 16 kHz WAV → transcription IPC.
// In live chat the same open mic also watches for your voice while the AI speaks (barge-in):
// when you start talking, the spoken reply stops and capture switches to listening without a gap.
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  bytesToBase64,
  concatChunks,
  downsample,
  encodeWavPcm16,
  micErrorMessage,
  rms,
  stopSpeaking,
  VOICE_SAMPLE_RATE,
} from './voice';

export type VoicePhase = 'idle' | 'listening' | 'transcribing' | 'monitoring';

interface RecSession {
  stream: MediaStream;
  ctx: AudioContext;
  source: MediaStreamAudioSourceNode;
  proc: ScriptProcessorNode;
  chunks: Float32Array[];
  /** Rolling ~0.8 s of recent audio kept while monitoring, so a barge-in keeps your first word. */
  rolling: Float32Array[];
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
  /** Open the mic in the background while the AI speaks, to catch a spoken interruption. */
  monitor(): void;
  /** Turn an idle monitor session into normal listening without reopening the mic. */
  monitorToListen(): void;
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
  const pendingListenRef = useRef(false);
  /** Idle timeout for a kept-open "warm" mic after transcription; reused by live monitoring. */
  const warmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cbs = useRef(opts);
  cbs.current = opts;

  const setPhaseSafe = useCallback((p: VoicePhase) => {
    phaseRef.current = p;
    setPhase(p);
  }, []);

  const clearWarm = useCallback(() => {
    if (warmTimerRef.current) {
      clearTimeout(warmTimerRef.current);
      warmTimerRef.current = null;
    }
  }, []);

  const teardown = useCallback(() => {
    clearWarm();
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
  }, [clearWarm]);

  /**
   * (Re)arm the open recording session for listening or background monitoring, discarding any
   * previous buffers. Used both for a kept-open warm mic and for monitoring -> listening.
   */
  const armSession = useCallback(
    (mode: 'listening' | 'monitoring'): boolean => {
      const session = sessionRef.current;
      const meter = meterRef.current;
      if (!session || !meter) return false;
      clearWarm();
      session.chunks = [];
      session.rolling = [];
      meter.calibrated = false;
      meter.calibSum = 0;
      meter.calibCount = 0;
      meter.noiseFloor = 0.01;
      meter.speechMs = 0;
      meter.lastVoiceAt = 0;
      meter.heardSpeech = false;
      meter.finishing = false;
      meter.startedAt = performance.now();
      startingRef.current = false;
      setLevel(0);
      setSeconds(0);
      setPhaseSafe(mode);
      return true;
    },
    [clearWarm, setPhaseSafe],
  );

  /** Switch an open monitor session to normal listening in place, without reopening the mic. */
  const promoteToListen = useCallback(() => {
    if (phaseRef.current !== 'monitoring') return;
    armSession('listening');
  }, [armSession]);

  const finish = useCallback(
    async (manual: boolean) => {
      const session = sessionRef.current;
      const meter = meterRef.current;
      if (!session || !meter || meter.finishing || phaseRef.current !== 'listening') return;
      meter.finishing = true;
      const heard = meter.heardSpeech;
      const chunks = session.chunks.slice();
      const rate = session.rate;

      if (!chunks.length || (!heard && !manual)) {
        teardown();
        setLevel(0);
        setSeconds(0);
        setPhaseSafe('idle');
        cbs.current.onError("I didn't hear anything. Tap the mic and try again.");
        return;
      }
      const samples = downsample(concatChunks(chunks), rate, VOICE_SAMPLE_RATE);
      if (samples.length < VOICE_SAMPLE_RATE * 0.2) {
        teardown();
        setLevel(0);
        setSeconds(0);
        setPhaseSafe('idle');
        cbs.current.onError('That was too short — hold the mic and speak your command.');
        return;
      }

      // Stop recording into the command buffer, but keep the open stream warm so live chat can
      // resume monitoring (or listening) right away instead of reopening the mic and missing the
      // first words of an interruption.
      session.chunks = [];
      session.rolling = [];
      setLevel(0);
      setSeconds(0);
      const job = ++jobSeq.current;
      setPhaseSafe('transcribing');
      try {
        const wav = encodeWavPcm16(samples, VOICE_SAMPLE_RATE);
        const res = await window.openSee.transcribeAudio(bytesToBase64(wav), 'audio/wav');
        if (job !== jobSeq.current || !aliveRef.current) return;
        const text = (res?.text || '').trim();
        if (res?.ok && text) {
          setPhaseSafe('idle');
          clearWarm();
          warmTimerRef.current = setTimeout(() => {
            warmTimerRef.current = null;
            if (phaseRef.current === 'idle') teardown();
          }, 3000);
          cbs.current.onTranscript(text);
        } else {
          teardown();
          setPhaseSafe('idle');
          cbs.current.onError(res?.error || 'Could not transcribe that. Try again.');
        }
      } catch (e) {
        if (job !== jobSeq.current || !aliveRef.current) return;
        teardown();
        setPhaseSafe('idle');
        cbs.current.onError((e as Error)?.message || 'Could not transcribe that. Try again.');
      }
    },
    [clearWarm, setPhaseSafe, teardown],
  );

  /** Open the microphone. `monitoring` watches for speech during playback; `listening` records a command. */
  const open = useCallback(
    async (mode: 'listening' | 'monitoring') => {
      if (startingRef.current) return;
      if (phaseRef.current === 'monitoring') return;
      if (phaseRef.current !== 'idle') return;
      // A mic kept warm after transcription can simply be re-armed for the next turn.
      if (armSession(mode)) return;
      const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : null;
      if (!md || typeof md.getUserMedia !== 'function') {
        if (mode === 'listening') cbs.current.onError('Voice capture is not available here.');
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
        if (myStart === startSeq.current && aliveRef.current && mode === 'listening') cbs.current.onError(micErrorMessage(e));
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
        if (mode === 'listening') cbs.current.onError('Could not start audio capture on this device.');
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
        if (mode === 'listening') cbs.current.onError('Could not start audio capture on this device.');
        return;
      }

      const session: RecSession = { stream, ctx, source, proc, chunks: [], rolling: [], rate: ctx.sampleRate || 48000 };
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
        const phaseNow = phaseRef.current;
        const input = e.inputBuffer.getChannelData(0);
        if (meter.finishing || (phaseNow !== 'listening' && phaseNow !== 'monitoring')) return;
        if (!input || !input.length) return;
        const copy = new Float32Array(input.length);
        copy.set(input);
        const monitoring = phaseNow === 'monitoring';
        if (monitoring) {
          // Keep only a short recent tail; do not grow memory during long replies.
          session.rolling.push(copy);
          if (session.rolling.length > 10) session.rolling.shift();
        } else {
          session.chunks.push(copy);
        }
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
          // While the AI speaks, require a clearer voice so its own playback does not cut it off.
          const threshold = monitoring ? Math.max(0.028, meter.noiseFloor * 3.5) : Math.max(0.014, meter.noiseFloor * 2.6);
          const voice = r > threshold;
          if (voice) {
            meter.speechMs += blockMs;
            meter.lastVoiceAt = now;
            if (!monitoring && meter.speechMs >= 140) meter.heardSpeech = true;
          } else if (!meter.heardSpeech) {
            meter.noiseFloor = meter.noiseFloor * 0.92 + r * 0.08;
          }
          if (monitoring) {
            if (meter.speechMs >= 240) {
              // Barge-in: stop the spoken reply and keep recording your interruption without a gap.
              stopSpeaking();
              session.chunks = session.rolling.slice();
              session.rolling = [];
              meter.speechMs = 0;
              meter.lastVoiceAt = now;
              meter.heardSpeech = true;
              meter.startedAt = now;
              setSeconds(0);
              setPhaseSafe('listening');
              return;
            }
          } else {
            if (meter.heardSpeech && now - meter.lastVoiceAt >= 800) {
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
        }
        const target = Math.min(1, r * 16);
        setLevel((prev) => prev + (target - prev) * 0.45);
        const secs = Math.floor((now - meter.startedAt) / 1000);
        setSeconds((prev) => (prev === secs ? prev : secs));
      };

      setPhaseSafe(mode);
      try {
        source.connect(proc);
        proc.connect(ctx.destination);
      } catch {
        teardown();
        setPhaseSafe('idle');
        if (mode === 'listening') cbs.current.onError('Could not start audio capture on this device.');
        return;
      }
      // The reply finished while the monitor mic was still opening: listen right away.
      if (mode === 'monitoring' && pendingListenRef.current) {
        pendingListenRef.current = false;
        promoteToListen();
      }
    },
    [armSession, finish, promoteToListen, setPhaseSafe, teardown],
  );

  const start = useCallback(() => {
    if (phaseRef.current !== 'idle') return;
    pendingListenRef.current = false;
    if (startingRef.current) return;
    stopSpeaking();
    void open('listening');
  }, [open]);

  const monitor = useCallback(() => {
    if (startingRef.current || phaseRef.current !== 'idle') return;
    pendingListenRef.current = false;
    void open('monitoring');
  }, [open]);

  const monitorToListen = useCallback(() => {
    const cur = phaseRef.current;
    if (cur === 'monitoring') {
      promoteToListen();
      return;
    }
    if (cur !== 'idle') return;
    if (startingRef.current) {
      pendingListenRef.current = true;
      return;
    }
    stopSpeaking();
    void open('listening');
  }, [open, promoteToListen]);

  const stop = useCallback(() => {
    void finish(true);
  }, [finish]);

  const cancel = useCallback(() => {
    jobSeq.current++;
    startSeq.current++;
    startingRef.current = false;
    pendingListenRef.current = false;
    teardown();
    setLevel(0);
    setSeconds(0);
    setPhaseSafe('idle');
  }, [setPhaseSafe, teardown]);

  const toggle = useCallback(() => {
    if (phaseRef.current === 'listening') void finish(true);
    else if (phaseRef.current === 'idle') start();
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

  return { phase, level, seconds, toggle, start, stop, cancel, monitor, monitorToListen };
}
