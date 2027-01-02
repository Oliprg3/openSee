// Live voice: stream microphone PCM straight to the main-process realtime model
// and play its streamed audio back. No recording, WAV encoding or transcription step.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LiveVoiceStatus } from '../shared/api';
import type { Mode } from '../shared/types';
import { downsample, floatPcm16ToBase64, gateFrame, micErrorMessage, rms } from './voice';

interface LiveCapture {
  stream: MediaStream;
  ctx: AudioContext;
  source: MediaStreamAudioSourceNode;
  proc: ScriptProcessorNode;
}

export interface LiveVoiceControls {
  active: boolean;
  status: LiveVoiceStatus | 'idle';
  /** Smoothed 0..1 microphone level while live. */
  level: number;
  /** Streaming transcript of what the user said. */
  inputText: string;
  /** Streaming transcript of the model's spoken reply. */
  outputText: string;
  error: string;
  start(mode: Mode): Promise<void>;
  stop(): void;
}

function makeAudioContext(): AudioContext | null {
  try {
    const Ctor: typeof AudioContext =
      window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    return Ctor ? new Ctor() : null;
  } catch {
    return null;
  }
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function useLiveVoice(): LiveVoiceControls {
  const [active, setActive] = useState(false);
  const [status, setStatus] = useState<LiveVoiceStatus | 'idle'>('idle');
  const [level, setLevel] = useState(0);
  const [inputText, setInputText] = useState('');
  const [outputText, setOutputText] = useState('');
  const [error, setError] = useState('');

  const activeRef = useRef(false);
  const genRef = useRef(0);
  const captureRef = useRef<LiveCapture | null>(null);
  const inputRateRef = useRef(16000);
  const inputBufRef = useRef('');
  const outputBufRef = useRef('');
  const lastLevelAtRef = useRef(0);
  const lastVoiceAtRef = useRef(-Infinity);

  const outCtxRef = useRef<AudioContext | null>(null);
  const outSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const outNextAtRef = useRef(0);

  const clearPlayback = useCallback(() => {
    const list = outSourcesRef.current;
    outSourcesRef.current = [];
    for (const src of list) {
      try {
        src.stop();
      } catch {
        /* already stopped */
      }
    }
    outNextAtRef.current = 0;
  }, []);

  const closeOutput = useCallback(() => {
    clearPlayback();
    const ctx = outCtxRef.current;
    outCtxRef.current = null;
    if (ctx) {
      try {
        void ctx.close();
      } catch {
        /* ignore */
      }
    }
  }, [clearPlayback]);

  const ensureOutput = useCallback((): AudioContext | null => {
    if (!outCtxRef.current) {
      outCtxRef.current = makeAudioContext();
    }
    const ctx = outCtxRef.current;
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }
    return ctx;
  }, []);

  const playChunk = useCallback(
    (audioBase64: string, sampleRate: number) => {
      if (!audioBase64) return;
      try {
        const ctx = ensureOutput();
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
        const startAt = Math.max(ctx.currentTime + 0.02, outNextAtRef.current);
        src.start(startAt);
        outNextAtRef.current = startAt + buffer.duration;
        outSourcesRef.current.push(src);
        src.onended = () => {
          outSourcesRef.current = outSourcesRef.current.filter((x) => x !== src);
        };
      } catch {
        /* playback is best effort */
      }
    },
    [ensureOutput],
  );

  const cleanupCapture = useCallback(() => {
    const cap = captureRef.current;
    captureRef.current = null;
    if (!cap) return;
    try {
      cap.proc.onaudioprocess = null;
    } catch {
      /* ignore */
    }
    try {
      cap.source.disconnect();
    } catch {
      /* ignore */
    }
    try {
      cap.proc.disconnect();
    } catch {
      /* ignore */
    }
    try {
      cap.stream.getTracks().forEach((t) => t.stop());
    } catch {
      /* ignore */
    }
    try {
      void cap.ctx.close();
    } catch {
      /* ignore */
    }
  }, []);

  const cleanupLocal = useCallback(() => {
    cleanupCapture();
    closeOutput();
    setLevel(0);
  }, [cleanupCapture, closeOutput]);

  // Live events from the main-process realtime session.
  useEffect(() => {
    const off = window.openSee.onLiveEvent((ev) => {
      if (!ev) return;
      if (ev.kind === 'audio') {
        if (!activeRef.current) return;
        playChunk(ev.audioBase64, ev.sampleRate);
        setStatus('speaking');
      } else if (ev.kind === 'interrupted') {
        clearPlayback();
        if (activeRef.current) setStatus('listening');
      } else if (ev.kind === 'status') {
        if (activeRef.current) setStatus(ev.status);
      } else if (ev.kind === 'input-text') {
        if (!activeRef.current) return;
        if (ev.final) inputBufRef.current = ev.text;
        else inputBufRef.current = (inputBufRef.current + ev.text).slice(-500);
        setInputText(inputBufRef.current);
      } else if (ev.kind === 'output-text') {
        if (!activeRef.current) return;
        outputBufRef.current = (outputBufRef.current + ev.text).slice(-800);
        setOutputText(outputBufRef.current);
      } else if (ev.kind === 'error') {
        setError(ev.error || 'Live voice failed.');
      } else if (ev.kind === 'closed') {
        if (!activeRef.current) return;
        activeRef.current = false;
        genRef.current++;
        cleanupLocal();
        setActive(false);
        setStatus('idle');
      }
    });
    return () => {
      off();
    };
  }, [clearPlayback, cleanupLocal, playChunk]);

  const stop = useCallback(() => {
    genRef.current++;
    const wasActive = activeRef.current;
    activeRef.current = false;
    try {
      window.openSee.stopLive();
    } catch {
      /* bridge unavailable */
    }
    cleanupLocal();
    inputBufRef.current = '';
    outputBufRef.current = '';
    setInputText('');
    setOutputText('');
    setActive(false);
    setStatus('idle');
    if (wasActive) setError('');
  }, [cleanupLocal]);

  const start = useCallback(
    async (mode: Mode) => {
      if (activeRef.current) return;
      const gen = ++genRef.current;
      activeRef.current = true;
      setActive(true);
      setError('');
      setLevel(0);
      setInputText('');
      setOutputText('');
      inputBufRef.current = '';
      outputBufRef.current = '';
      setStatus('connecting');
      cleanupLocal();
      // Create/resume the playback context inside the user gesture so the first words play promptly.
      ensureOutput();

      let res;
      try {
        res = await window.openSee.startLive(mode);
      } catch (e) {
        res = { ok: false, error: (e as Error)?.message || 'Could not start live voice.' };
      }
      if (gen !== genRef.current || !activeRef.current) {
        if (res?.ok) {
          try {
            window.openSee.stopLive();
          } catch {
            /* ignore */
          }
        }
        return;
      }
      if (!res?.ok || !res.inputRate) {
        activeRef.current = false;
        cleanupLocal();
        setActive(false);
        setStatus('idle');
        setError(res?.error || 'Could not start live voice.');
        return;
      }
      inputRateRef.current = res.inputRate;

      const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : null;
      if (!md || typeof md.getUserMedia !== 'function') {
        activeRef.current = false;
        try {
          window.openSee.stopLive();
        } catch {
          /* ignore */
        }
        cleanupLocal();
        setActive(false);
        setStatus('idle');
        setError('Voice capture is not available here.');
        return;
      }
      let stream: MediaStream;
      try {
        stream = await md.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
      } catch (e) {
        if (gen !== genRef.current || !activeRef.current) return;
        activeRef.current = false;
        try {
          window.openSee.stopLive();
        } catch {
          /* ignore */
        }
        cleanupLocal();
        setActive(false);
        setStatus('idle');
        setError(micErrorMessage(e));
        return;
      }
      if (gen !== genRef.current || !activeRef.current) {
        try {
          stream.getTracks().forEach((t) => t.stop());
        } catch {
          /* ignore */
        }
        try {
          window.openSee.stopLive();
        } catch {
          /* ignore */
        }
        return;
      }

      const ctx = makeAudioContext();
      if (!ctx) {
        try {
          stream.getTracks().forEach((t) => t.stop());
        } catch {
          /* ignore */
        }
        activeRef.current = false;
        try {
          window.openSee.stopLive();
        } catch {
          /* ignore */
        }
        cleanupLocal();
        setActive(false);
        setStatus('idle');
        setError('Could not start audio capture on this device.');
        return;
      }
      if (ctx.state === 'suspended') {
        try {
          await ctx.resume();
        } catch {
          /* ignore */
        }
      }
      if (gen !== genRef.current || !activeRef.current) {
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
        return;
      }

      let source: MediaStreamAudioSourceNode;
      let proc: ScriptProcessorNode;
      try {
        source = ctx.createMediaStreamSource(stream);
        proc = ctx.createScriptProcessor(2048, 1, 1);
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
        activeRef.current = false;
        try {
          window.openSee.stopLive();
        } catch {
          /* ignore */
        }
        cleanupLocal();
        setActive(false);
        setStatus('idle');
        setError('Could not start audio capture on this device.');
        return;
      }

      const cap: LiveCapture = { stream, ctx, source, proc };
      captureRef.current = cap;
      proc.onaudioprocess = (e: AudioProcessingEvent) => {
        if (!activeRef.current || genRef.current !== gen) return;
        const input = e.inputBuffer.getChannelData(0);
        if (!input || !input.length) return;
        const rate = inputRateRef.current || 16000;
        const ds = downsample(input, ctx.sampleRate || 48000, rate);
        // Room noise is sent as silence, so the model hears no background sound to transcribe.
        const now = performance.now();
        const gate = gateFrame(input, lastVoiceAtRef.current, now);
        lastVoiceAtRef.current = gate.lastVoiceAt;
        if (ds.length) {
          try {
            window.openSee.sendLiveAudio(floatPcm16ToBase64(gate.open ? ds : new Float32Array(ds.length)));
          } catch {
            /* ignore */
          }
        }
        if (now - lastLevelAtRef.current >= 70) {
          lastLevelAtRef.current = now;
          const target = Math.min(1, rms(input) * 16);
          setLevel((prev) => prev + (target - prev) * 0.5);
        }
      };
      try {
        source.connect(proc);
        proc.connect(ctx.destination);
      } catch {
        activeRef.current = false;
        try {
          window.openSee.stopLive();
        } catch {
          /* ignore */
        }
        cleanupLocal();
        setActive(false);
        setStatus('idle');
        setError('Could not start audio capture on this device.');
        return;
      }
      setStatus('listening');
    },
    [cleanupLocal, ensureOutput],
  );

  useEffect(() => {
    return () => {
      activeRef.current = false;
      genRef.current++;
      try {
        window.openSee.stopLive();
      } catch {
        /* ignore */
      }
      cleanupLocal();
    };
  }, [cleanupLocal]);

  return useMemo(
    () => ({ active, status, level, inputText, outputText, error, start, stop }),
    [active, status, level, inputText, outputText, error, start, stop],
  );
}
