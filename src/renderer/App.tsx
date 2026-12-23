// The overlay UI: a compact command bar that expands into the openSee workspace.
// Visual geometry matches the hit rectangles in main/windows.ts (PILL_HIT / PANEL_HIT).
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import type { OverlayUiState } from '../shared/api';
import { voiceHotkeyTitle } from '../shared/hotkeys';
import type { AppState, Mode, RiskDecision, RunView, StepView, StepType, StepStatus } from '../shared/types';
import { Icon, Mascot, type IconName } from './icons';
import { useVoice } from './useVoice';
import { playSpeakChunk, speakText } from './voice';
import {
  ENGINE_LABELS,
  MODE_HINTS,
  MODE_LABELS,
  cls,
  formatDuration,
  isActiveStatus,
  runStatusText,
  stepTone,
  timeAgo,
  truncate,
  useNow,
  useTheme,
} from './util';

const SUGGESTIONS: Array<{ text: string; icon: IconName; hint: string }> = [
  { text: "What's on my screen?", icon: 'eye', hint: 'Look and explain' },
  { text: 'Open the Calculator', icon: 'window', hint: 'Launch an app' },
  { text: 'Go to github.com', icon: 'globe', hint: 'Use the browser' },
  { text: 'Summarize this window', icon: 'message', hint: 'Read the screen' },
];

// Reveals text one piece at a time, like a chat reply.
function useTypewriter(text: string): { shown: string; typing: boolean } {
  const [count, setCount] = useState(0);
  const baseRef = useRef('');
  useEffect(() => {
    if (!text) {
      baseRef.current = '';
      setCount(0);
      return;
    }
    if (!text.startsWith(baseRef.current)) setCount(0);
    baseRef.current = text;
  }, [text]);
  const total = text.length;
  const done = count >= total;
  useEffect(() => {
    if (done || total === 0) return;
    const step = Math.max(1, Math.ceil(total / 130));
    const id = window.setInterval(() => {
      setCount((c) => Math.min(total, c + step));
    }, 16);
    return () => window.clearInterval(id);
  }, [done, total]);
  return { shown: done ? text : text.slice(0, count), typing: !done && total > 0 };
}

function stepIcon(type: StepType, status?: StepStatus): IconName {
  switch (type) {
    case 'task':
      return 'sparkle';
    case 'tool':
      return 'mouseBody';
    case 'plan':
      return 'list';
    case 'guide':
      return 'eye';
    case 'message':
      return 'message';
    case 'result':
      return status === 'error' ? 'alert' : 'check';
    case 'error':
      return 'alert';
    case 'ask':
      return 'help';
    case 'risk':
      return 'shield';
    default:
      return 'info';
  }
}

type PlanState = 'done' | 'active' | 'error' | 'denied' | 'pending';

interface PlanItem {
  id: string;
  title: string;
  detail?: string;
  state: PlanState;
}

function buildPlan(run: RunView): PlanItem[] {
  const items: PlanItem[] = [];
  for (const s of run.steps) {
    if (s.type !== 'plan' && s.type !== 'tool' && s.type !== 'guide') continue;
    let state: PlanState = 'done';
    if (s.status === 'error') state = 'error';
    else if (s.status === 'denied') state = 'denied';
    else if (s.status === 'pending') state = 'active';
    else if (s.type === 'plan' && s.status === 'planned') state = run.status === 'running' ? 'pending' : 'done';
    items.push({ id: s.id, title: s.title, detail: s.detail, state });
  }
  if (run.status === 'running' && run.activity) {
    const last = items[items.length - 1];
    if (!last || last.state !== 'active') {
      items.push({ id: '__current', title: 'Understand the request', detail: run.activity, state: 'active' });
    }
  }
  return items;
}

function planIcon(state: PlanState): IconName {
  if (state === 'done') return 'check';
  if (state === 'error') return 'alert';
  if (state === 'denied') return 'x';
  return 'circle';
}

export function App() {
  const [app, setApp] = useState<AppState | null>(null);
  // Assume visible at mount: the window itself is only shown when the main process wants it,
  // and an early overlay:ui event can race with React subscribing.
  const [ui, setUi] = useState<OverlayUiState>({ expanded: false, panel: false, hit: false, visible: true });
  const [task, setTask] = useState('');
  const [mode, setMode] = useState<Mode>('act');
  const [showComposer, setShowComposer] = useState(true);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const [answer, setAnswer] = useState('');
  const [busyAsk, setBusyAsk] = useState(false);
  const [wantFocus, setWantFocus] = useState(false);
  const [voiceError, setVoiceError] = useState('');
  // "What else?" follow-up box under a finished run.
  const [followText, setFollowText] = useState('');
  const [followBusy, setFollowBusy] = useState(false);

  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const barInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const startingRef = useRef(false);
  const lastSteps = useRef(0);
  const modeTouched = useRef(false);
  const activeRef = useRef(false);
  // Spoken replies: only for runs that the user started with their voice.
  const voiceSpeakRef = useRef(false);
  const spokenKeyRef = useRef('');
  // Hands-free conversation: tap the mic once, then it keeps listening after every reply.
  const handsFreeRef = useRef(false);
  const runRef = useRef<RunView | null>(null);
  const followBusyRef = useRef(false);

  useTheme(app?.settings.theme);

  // ---- app state subscription ----
  useEffect(() => {
    let alive = true;
    const offState = window.openSee.onState((s) => {
      if (alive) setApp(s);
    });
    const offUi = window.openSee.onOverlay((u) => {
      if (alive) setUi(u || { expanded: false, panel: false, hit: false, visible: false });
    });
    const offFocus = window.openSee.onFocusInput(() => {
      if (!activeRef.current) setShowComposer(true);
      setWantFocus(true);
    });
    const offChunk = window.openSee.onSpeakChunk((c) => {
      if (c && c.audioBase64) playSpeakChunk(c.audioBase64, c.sampleRate);
    });
    window.openSee
      .getState()
      .then((s) => {
        if (alive && s) setApp(s);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      offState();
      offUi();
      offFocus();
      offChunk();
    };
  }, []);

  const run: RunView | null = app?.run ?? null;
  const active = run ? isActiveStatus(run.status) : false;
  activeRef.current = active;
  runRef.current = run;
  const defMode = app?.settings.defaultMode;

  useEffect(() => {
    if (defMode && !modeTouched.current) setMode(defMode);
  }, [defMode]);

  const activeRunId = run?.id || '';
  useEffect(() => {
    if (active) {
      setShowComposer(false);
      setError('');
      setWantFocus(false);
    }
  }, [active, activeRunId]);

  const askId = run?.ask?.id || '';
  useEffect(() => {
    setAnswer('');
    setBusyAsk(false);
  }, [askId]);

  const composerVisible = showComposer || (!active && !run?.id);

  // Grow the textarea with content.
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(132, Math.max(24, el.scrollHeight))}px`;
  }, [task, composerVisible, ui.expanded]);

  // Focus the composer when the hotkey / expand requests it.
  useEffect(() => {
    if (wantFocus && ui.expanded && composerVisible && !active && taRef.current) {
      const el = taRef.current;
      el.focus();
      const len = el.value.length;
      try {
        el.setSelectionRange(len, len);
      } catch {
        /* ignore */
      }
      setWantFocus(false);
    }
  }, [wantFocus, ui.expanded, composerVisible, active]);

  // Keep the conversation pinned to the newest content unless the user scrolled up.
  const stepCount = run?.steps.length ?? 0;
  const stream = run?.stream || '';
  const activity = run?.activity || '';
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    if (stepCount !== lastSteps.current || nearBottom) {
      lastSteps.current = stepCount;
      el.scrollTop = el.scrollHeight;
    }
  }, [stepCount, stream, activity, ui.expanded, composerVisible]);

  /** Start a task from arbitrary text (composer, voice transcript or follow-up). Keeps the text if start fails. */
  const startTask = useCallback(
    async (raw: string, fromVoice = false, followUp = false): Promise<boolean> => {
      const text = raw.trim();
      if (!text || startingRef.current) return false;
      startingRef.current = true;
      setStarting(true);
      setError('');
      try {
        const res = await window.openSee.runStart(text, mode, followUp ? { followUp: true } : undefined);
        if (res.ok) {
          voiceSpeakRef.current = fromVoice;
          spokenKeyRef.current = '';
          setShowComposer(false);
          setWantFocus(false);
          setTask('');
          setFollowText('');
          setVoiceError('');
          return true;
        }
        setError(res.error || 'Could not start the task.');
        // A failed follow-up keeps the finished run view (with its follow-up box) instead of the composer.
        if (!followUp) setShowComposer(true);
        if (fromVoice) setTask(text);
        return false;
      } catch (e) {
        setError((e as Error)?.message || String(e));
        if (!followUp) setShowComposer(true);
        if (fromVoice) setTask(text);
        return false;
      } finally {
        startingRef.current = false;
        setStarting(false);
      }
    },
    [mode],
  );

  /** Continue the finished run with "what else?" — the engine keeps the earlier conversation. */
  const continueTask = useCallback(
    async (raw: string): Promise<boolean> => {
      const text = raw.trim();
      if (!text || followBusyRef.current || startingRef.current) return false;
      followBusyRef.current = true;
      setFollowBusy(true);
      try {
        return await startTask(text, false, true);
      } finally {
        followBusyRef.current = false;
        setFollowBusy(false);
      }
    },
    [startTask],
  );

  const submit = useCallback(() => {
    void startTask(task, false);
  }, [startTask, task]);

  const submitFromPill = useCallback(async () => {
    const ok = await startTask(task, false);
    // A failed start (for example missing setup) reports its error in the panel; show it.
    if (!ok) window.openSee.overlayExpand(false);
  }, [startTask, task]);

  // Latest voice controls, readable from callbacks/effects without re-subscribing.
  const voiceRef = useRef<{ phase: string; start: () => void; cancel: () => void }>({
    phase: 'idle',
    start: () => undefined,
    cancel: () => undefined,
  });

  // ---- voice replies: speak questions and the final result of a voice-started run ----
  useEffect(() => {
    if (!run || !run.id || !voiceSpeakRef.current) return;
    const speak = (t: string) => {
      void (async () => {
        const r = await speakText(t);
        if (!r.ok) {
          if (r.error) setVoiceError(r.error);
          return;
        }
        // Hands-free: when the reply has finished playing, listen for the next command.
        if (!handsFreeRef.current || voiceRef.current.phase !== 'idle') return;
        const cur = runRef.current;
        if (!cur || cur.id !== run.id) return;
        if (cur.status === 'paused' || cur.status === 'running') return;
        voiceRef.current.start();
      })();
    };
    if (run.status === 'awaiting' && run.ask?.question) {
      const key = `ask:${run.id}:${run.ask.id}`;
      if (spokenKeyRef.current === key) return;
      spokenKeyRef.current = key;
      speak(run.ask.kind === 'risk' ? `Approval needed. ${run.ask.question}` : run.ask.question);
      return;
    }
    if (run.status === 'done' || run.status === 'error' || run.status === 'stopped') {
      if (spokenKeyRef.current === run.id) return;
      spokenKeyRef.current = run.id;
      voiceSpeakRef.current = false;
      const text =
        run.status === 'stopped'
          ? 'Task stopped.'
          : run.status === 'error'
            ? run.error || 'The task failed.'
            : `${run.summary || 'Done.'}${run.outcome === 'done' ? ' What else?' : ''}`;
      speak(text);
    }
  }, [run]);

  // ---- voice commands: mic -> transcript -> auto-send (hands-free loop) ----
  const onVoiceTranscript = useCallback(
    async (text: string) => {
      setVoiceError('');
      const cur = runRef.current;
      // A finished run keeps its conversation, so a spoken request continues it like "what else?".
      const followUp = Boolean(cur && cur.id && !isActiveStatus(cur.status));
      // Speaking while a task is running interrupts it, then starts the new request.
      if (cur && (cur.status === 'running' || cur.status === 'paused')) {
        try {
          await window.openSee.runStop();
        } catch {
          /* ignore */
        }
        await new Promise<void>((resolve) => {
          const t = window.setInterval(() => {
            const r = runRef.current;
            if (!r || !isActiveStatus(r.status)) {
              window.clearInterval(t);
              resolve();
            }
          }, 50);
          window.setTimeout(() => {
            window.clearInterval(t);
            resolve();
          }, 3000);
        });
      }
      if (cur && cur.status === 'awaiting' && cur.ask) {
        if (cur.ask.kind === 'question') {
          // A spoken answer to the agent's question.
          void window.openSee.runAnswer(text);
          return;
        }
        if (cur.ask.kind === 'risk') {
          const t = text.toLowerCase().trim();
          if (/\b(allow|approve|yes|yeah|ok|okay|go ahead|do it|confirm|sure)\b/.test(t)) {
            void window.openSee.runRisk('allow');
            return;
          }
          if (/\b(deny|no|nope|don'?t|do not|cancel|stop|reject|block)\b/.test(t)) {
            void window.openSee.runRisk('deny');
            return;
          }
          void speakText('Say allow or deny.').then(() => {
            if (handsFreeRef.current && voiceRef.current.phase === 'idle') voiceRef.current.start();
          });
          return;
        }
      }
      void startTask(text, true, followUp);
    },
    [startTask],
  );
  const onVoiceError = useCallback((message: string) => {
    setVoiceError(message || 'Voice failed. Try again.');
  }, []);
  const voice = useVoice({ onTranscript: onVoiceTranscript, onError: onVoiceError });
  voiceRef.current = { phase: voice.phase, start: voice.start, cancel: voice.cancel };

  // Focus the top bar input whenever the bar opens.
  useEffect(() => {
    if (ui.expanded && !ui.panel && !active && voice.phase === 'idle') {
      const el = barInputRef.current;
      if (el) {
        try {
          el.focus();
        } catch {
          /* ignore */
        }
      }
    }
  }, [ui.expanded, ui.panel, active, voice.phase]);

  // One tap on the mic starts hands-free mode; tap again (or Esc) to stop it.
  const toggleVoice = useCallback(() => {
    setVoiceError('');
    if (voice.phase === 'idle') {
      handsFreeRef.current = true;
      voice.start();
    } else {
      handsFreeRef.current = false;
      voice.cancel();
    }
  }, [voice]);

  useEffect(() => {
    const offToggle = window.openSee.onVoiceToggle(() => {
      setVoiceError('');
      if (voiceRef.current.phase === 'idle') {
        handsFreeRef.current = true;
        voiceRef.current.start();
      } else {
        handsFreeRef.current = false;
        voiceRef.current.cancel();
      }
    });
    const offCancel = window.openSee.onVoiceCancel(() => {
      handsFreeRef.current = false;
      voiceRef.current.cancel();
    });
    return () => {
      offToggle();
      offCancel();
    };
  }, []);

  useEffect(() => {
    if (!voiceError) return;
    const t = setTimeout(() => setVoiceError(''), 9000);
    return () => clearTimeout(t);
  }, [voiceError]);

  const newTask = useCallback(() => {
    modeTouched.current = false;
    if (app?.settings.defaultMode) setMode(app.settings.defaultMode);
    setError('');
    setFollowText('');
    // Forget the earlier conversation so the next task starts fresh.
    try {
      void window.openSee.runNew().catch(() => undefined);
    } catch {
      /* ignore */
    }
    setShowComposer(true);
    setWantFocus(true);
  }, [app?.settings.defaultMode]);

  const sendAnswer = useCallback(
    async (text: string) => {
      const t = text.trim();
      if (!t || busyAsk) return;
      setBusyAsk(true);
      try {
        const ok = await window.openSee.runAnswer(t);
        if (ok) setAnswer('');
      } finally {
        setBusyAsk(false);
      }
    },
    [busyAsk],
  );

  const decideRisk = useCallback(
    async (d: RiskDecision) => {
      if (busyAsk) return;
      setBusyAsk(true);
      try {
        await window.openSee.runRisk(d);
      } finally {
        setBusyAsk(false);
      }
    },
    [busyAsk],
  );

  const toggleTheme = useCallback(() => {
    const next = app?.settings.theme === 'dark' ? 'light' : 'dark';
    void window.openSee.updateSettings({ theme: next });
  }, [app?.settings.theme]);

  const useDirect = useCallback(() => {
    void window.openSee.updateSettings({ engine: 'direct' });
    window.openSee.openSettings('models');
  }, []);

  // Window dragging uses the native drag region (-webkit-app-region in CSS), which moves the
  // window smoothly and never re-lays out the UI.
  const onShellClick = (e: ReactMouseEvent) => {
    if ((e.target as HTMLElement).closest('input, textarea, select, button, a, [data-no-expand]')) return;
    if (!ui.expanded) window.openSee.overlayExpand(true);
  };

  const onShellKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key !== 'Escape') return;
    if (voice.phase !== 'idle') {
      e.stopPropagation();
      handsFreeRef.current = false;
      voice.cancel();
      return;
    }
    if (!activeRef.current && ui.expanded) {
      e.stopPropagation();
      window.openSee.overlayCollapse();
    }
  };

  // ---- header text ----
  const status = run?.status ?? 'idle';
  const awaitingRisk = status === 'awaiting' && run?.ask?.kind === 'risk';
  const awaitingQuestion = status === 'awaiting' && run?.ask?.kind === 'question';
  const theme = app?.settings.theme ?? 'light';

  let pillTitle = 'Ask openSee to do anything';
  let pillSub = 'See it. Say it. Done.';
  if (run) {
    if (status === 'running') {
      pillTitle = run.activity || 'Working on it';
      pillSub = run.stream || truncate(run.task, 90);
    } else if (status === 'paused') {
      pillTitle = run.pauseReason === 'hands-off' ? 'Paused — you took over' : 'Paused';
      pillSub = 'Open openSee to resume or stop';
    } else if (status === 'awaiting') {
      pillTitle = awaitingRisk ? 'Needs your approval' : 'A question for you';
      pillSub = run.ask?.question || 'Open openSee to respond';
    } else if (run.id) {
      pillTitle = runStatusText(run);
      pillSub = run.summary || run.error || truncate(run.task, 90);
    }
  }
  if (voice.phase === 'listening') {
    pillTitle = 'Listening…';
    pillSub = voice.seconds >= 18 ? `Wrap up — ${Math.max(1, 30 - voice.seconds)}s left` : 'Speak your command — sends when you pause';
  } else if (voice.phase === 'transcribing') {
    pillTitle = 'Transcribing…';
    pillSub = 'Turning your voice into a command';
  } else if (voiceError) {
    pillTitle = 'Voice unavailable';
    pillSub = voiceError;
  }

  const mascotState = cls(
    status === 'running' && 'mascotBusy',
    (status === 'paused' || status === 'awaiting') && 'mascotAsk',
    status === 'error' && 'mascotBad',
    status === 'done' && run?.outcome === 'done' && 'mascotOk',
  );

  const headerMeta = run
    ? `${ENGINE_LABELS[run.engine]} · ${run.model || 'model'} · ${MODE_LABELS[run.mode]}`
    : '';
  const now = useNow(active);
  const elapsed = run && active ? Math.max(0, now - run.startedAt) : run?.durationMs ?? 0;

  // ---- setup callout ----
  let callout: ReactNode = null;
  if (app) {
    const s = app.settings;
    const oc = app.opencode;
    const isOc = s.engine === 'opencode';
    const checking = isOc && oc.checking;
    if (!app.activeProviderReady && !checking) {
      const target = isOc && !oc.installed ? 'opencode' : 'models';
      const title = isOc
        ? !oc.installed
          ? 'OpenCode is not connected yet'
          : 'Pick an OpenCode model'
        : app.providers.length === 0
          ? 'Add a model provider'
          : 'Finish your provider setup';
      const desc = isOc
        ? !oc.installed
          ? 'Install OpenCode (npm i -g opencode-ai) or switch to the Direct engine.'
          : 'Choose a model in Settings → OpenCode.'
        : app.providers.length === 0
          ? 'Connect OpenRouter, OpenAI, Anthropic, Gemini or a local model.'
          : 'Select a provider and model in Settings → Models & Providers.';
      callout = (
        <div className="callout">
          <span className="calloutIcon">
            <Icon name={isOc && !oc.installed ? 'info' : 'alert'} size={15} />
          </span>
          <div className="calloutText">
            <strong>{title}</strong>
            <span>{desc}</span>
          </div>
          <button
            type="button"
            className="btn btnAccent btnSm"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => window.openSee.openSettings(target)}
          >
            Open settings
          </button>
        </div>
      );
    }
  }

  // ---- composer ----
  const composer = (
    <div className="composer">
      {callout}
      <div className="composerBox">
        <textarea
          ref={taRef}
          className="taskInput"
          rows={1}
          placeholder={
            voice.phase === 'listening'
              ? 'Listening… speak your command'
              : voice.phase === 'transcribing'
                ? 'Transcribing…'
                : 'Ask openSee to do anything on your computer…'
          }
          value={task}
          spellCheck={false}
          autoComplete="off"
          disabled={starting || voice.phase !== 'idle'}
          onChange={(e) => {
            setTask(e.target.value);
            if (error) setError('');
            if (voiceError) setVoiceError('');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <div className="composerBottom">
          <div className="modeChips" role="tablist" aria-label="Mode">
            {(['act', 'dry', 'guide'] as Mode[]).map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={mode === m}
                className={cls('modeChip', mode === m && 'on')}
                title={MODE_HINTS[m]}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  modeTouched.current = true;
                  setMode(m);
                }}
              >
                <Icon name={m === 'act' ? 'mouse' : m === 'dry' ? 'eye' : 'scan'} size={13} />
                <span>{MODE_LABELS[m]}</span>
              </button>
            ))}
          </div>
          <div className="composerRight">
            <button
              type="button"
              className={cls('iconBtn composerMic', voice.phase === 'listening' && 'isOn')}
              title={
                voice.phase === 'listening'
                  ? 'Finish and send'
                  : voice.phase === 'transcribing'
                    ? 'Transcribing…'
                    : voiceHotkeyTitle(app?.settings.voiceHotkey)
              }
              aria-label="Voice command"
              disabled={starting || voice.phase === 'transcribing'}
              onMouseDown={(e) => e.preventDefault()}
              onClick={toggleVoice}
            >
              {voice.phase === 'transcribing' ? (
                <Icon name="loader" size={15} className="spin" />
              ) : (
                <Icon name="mic" size={16} />
              )}
            </button>
            <span className="composerKbd">
              <span className="kbd">↵</span>
            </span>
            <button
              type="button"
              className="composerSend"
              title="Start task (Enter)"
              disabled={!task.trim() || starting || voice.phase !== 'idle'}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void submit()}
            >
              {starting ? <Icon name="loader" size={17} className="spin" /> : <Icon name="arrowUp" size={17} />}
            </button>
          </div>
        </div>
      </div>
      <div className="composerHint">{MODE_HINTS[mode]}</div>
      {error || voiceError ? (
        <div className="formError">
          <Icon name="alert" size={14} />
          <span>{error || voiceError}</span>
        </div>
      ) : null}
    </div>
  );

  // ---- voice status bar (shown while listening / transcribing) ----
  const voiceMeterBars = [0.55, 0.85, 1, 0.72, 0.95, 0.62, 0.8];
  const voiceBar =
    voice.phase !== 'idle' ? (
      <div
        className={cls('voiceBar', voice.phase === 'transcribing' && 'isBusy')}
        role="status"
        aria-live="polite"
      >
        <span className="voiceGlyph">
          {voice.phase === 'transcribing' ? (
            <Icon name="loader" size={15} className="spin" />
          ) : (
            <Icon name="mic" size={16} />
          )}
        </span>
        <div className="voiceInfo">
          <strong>{voice.phase === 'listening' ? 'Listening…' : 'Transcribing…'}</strong>
          <span>
            {voice.phase === 'listening'
              ? voice.seconds >= 18
                ? `Wrap up — ${Math.max(1, 30 - voice.seconds)}s left`
                : 'Speak your command. Pause when done — it sends itself.'
              : 'Turning your voice into a command…'}
          </span>
        </div>
        {voice.phase === 'listening' ? (
          <div className="voiceMeter" aria-hidden="true">
            {voiceMeterBars.map((f, i) => (
              <i
                key={i}
                style={{ transform: `scaleY(${Math.max(0.16, Math.min(1, 0.14 + voice.level * 1.9 * f))})` }}
              />
            ))}
          </div>
        ) : null}
        <div className="voiceActions">
          {voice.phase === 'listening' ? (
            <button type="button" className="btn btnAccent btnSm" title="Finish and send" onClick={() => voice.stop()}>
              <Icon name="check" size={13} /> Done
            </button>
          ) : null}
          <button
            type="button"
            className="iconBtn"
            title="Cancel voice (Esc)"
            aria-label="Cancel voice"
            onClick={() => {
              handsFreeRef.current = false;
              voice.cancel();
            }}
          >
            <Icon name="x" size={14} />
          </button>
        </div>
      </div>
    ) : null;

  // ---- greeting ----
  const hero = (
    <div className="hero">
      <div className="heroMascot">
        <Mascot size={54} />
      </div>
      <div className="heroOverline">Desktop agent</div>
      <h1>What should I do?</h1>
      <p>I can open apps, click, type, browse, and finish things on your computer. Just ask.</p>
      <div className="heroGrid">
        {SUGGESTIONS.map((s) => (
          <button
            key={s.text}
            type="button"
            className="suggestCard"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setTask(s.text);
              setError('');
              setWantFocus(true);
            }}
          >
            <span className="suggestIcon">
              <Icon name={s.icon} size={16} />
            </span>
            <span className="suggestText">
              <strong>{s.text}</strong>
              <span>{s.hint}</span>
            </span>
            <Icon name="arrowRight" size={14} className="suggestArrow" />
          </button>
        ))}
      </div>
    </div>
  );

  // ---- run view ----
  let runView: ReactNode = null;
  if (run) {
    const plan = buildPlan(run);
    const doneCount = plan.filter((p) => p.state === 'done').length;
    const pct = plan.length ? Math.round((doneCount / plan.length) * 100) : 0;
    const activitySteps = run.steps.filter(
      (s) => s.type === 'message' || s.type === 'info' || s.type === 'error' || s.type === 'ask' || s.type === 'risk',
    );
    const outcome = run.outcome;
    const showResult = !active && Boolean(run.id);
    const resultTone: 'ok' | 'warn' | 'bad' | 'muted' =
      run.status === 'stopped'
        ? 'muted'
        : run.status === 'error' || outcome === 'failed'
          ? 'bad'
          : outcome === 'blocked'
            ? 'warn'
            : 'ok';
    const resultTitle =
      run.status === 'stopped'
        ? 'Stopped'
        : run.status === 'error'
          ? 'Run failed'
          : outcome === 'blocked'
            ? 'Needs your input'
            : outcome === 'failed'
              ? 'Could not finish'
              : 'Done';
    const resultIcon: IconName =
      resultTone === 'ok' ? 'check' : resultTone === 'bad' ? 'alert' : resultTone === 'warn' ? 'alert' : 'stopCircle';
    const resultText =
      run.status === 'stopped'
        ? 'Stopped by you. Nothing else will run.'
        : run.status === 'error'
          ? run.error || 'The engine stopped unexpectedly.'
          : run.summary || 'Finished.';
    const openCodeProblem =
      run.status === 'error' && /opencode|free model limit|free usage limit/i.test(run.error || '');

    runView = (
      <div className="thread">
        <div className="msgUser">
          <div className="bubbleUser">{run.task}</div>
          <div className="msgMeta">
            You · {run.startedAt ? timeAgo(run.startedAt, now) : 'now'} · {MODE_LABELS[run.mode]}
          </div>
        </div>

        <div className="msgAgent">
          <div className="agentAvatar">
            <Mascot size={26} />
          </div>
          <div className="agentBody">
            <div className="agentName">
              openSee
              <span className="agentMeta">
                {ENGINE_LABELS[run.engine]} · {run.model || 'model'}
              </span>
            </div>

            {plan.length ? (
              <div className="planCard">
                <div className="planHead">
                  <span className="planIcon">
                    <Icon name="list" size={16} />
                  </span>
                  <div className="planHeadText">
                    <strong>Plan</strong>
                    <span>
                      {doneCount} of {plan.length} steps
                    </span>
                  </div>
                  <span
                    className={cls(
                      'planState',
                      run.status === 'running' && 'isLive',
                      run.status === 'error' && 'isBad',
                    )}
                  >
                    {run.status === 'running'
                      ? 'Working'
                      : run.status === 'error'
                        ? 'Interrupted'
                        : 'Complete'}
                  </span>
                </div>
                <div className="planTrack">
                  <span className="planFill" style={{ width: `${pct}%` }} />
                </div>
                <ul className="planList">
                  {plan.map((p) => (
                    <li key={p.id} className={cls('planItem', `is-${p.state}`)}>
                      <span className="planCheck">
                        {p.state === 'active' ? (
                          <Icon name="loader" size={12} className="spin" />
                        ) : (
                          <Icon name={planIcon(p.state)} size={12} />
                        )}
                      </span>
                      <div className="planItemText">
                        <span className="planTitle">{p.title}</span>
                        {p.detail && (p.state === 'active' || p.state === 'error' || p.state === 'denied') ? (
                          <span className="planDetail">{truncate(p.detail, 150)}</span>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {activitySteps.map((s: StepView) => {
              const tone = stepTone(s);
              return (
                <div key={s.id} className={cls('threadRow', `thread-${tone}`, s.type === 'message' && 'threadMessage')}>
                  <span className={cls('threadIcon', `tone-${tone}`)}>
                    <Icon name={stepIcon(s.type, s.status)} size={13} />
                  </span>
                  <div className="threadText">
                    <div className="threadTitle">{s.title}</div>
                    {s.detail ? <div className="threadDetail">{s.detail}</div> : null}
                  </div>
                </div>
              );
            })}

            {status === 'running' ? (
              <div className="thinking">
                <span className="thinkingDots">
                  <i />
                  <i />
                  <i />
                </span>
                <span className="thinkingText">
                  {run.stream ? truncate(run.stream.slice(-300), 300) : run.activity || 'Working…'}
                </span>
                <span className="thinkingTime">{formatDuration(elapsed)}</span>
              </div>
            ) : null}

            {status === 'paused' ? (
              <div className="pausedCard">
                <span className="pausedIcon">
                  <Icon name="pause" size={14} />
                </span>
                <div className="pausedText">
                  <strong>{run.pauseReason === 'hands-off' ? 'Paused — you took over' : 'Paused'}</strong>
                  <span>
                    {run.pauseReason === 'hands-off'
                      ? "You used the mouse or keyboard, so openSee stepped back. Resume when you're ready."
                      : 'openSee is waiting. Resume to continue or stop the task.'}
                  </span>
                </div>
                <button type="button" className="btn btnAccent btnSm" onClick={() => void window.openSee.runResume()}>
                  <Icon name="play" size={12} /> Resume
                </button>
              </div>
            ) : null}

            {awaitingQuestion && run.ask ? (
              <div className="askCard" key={run.ask.id}>
                <div className="askHead">
                  <span className="askIcon">
                    <Icon name="help" size={16} />
                  </span>
                  <div className="askText">
                    <div className="askQ">{run.ask.question}</div>
                    {run.ask.detail ? <div className="askD">{run.ask.detail}</div> : null}
                  </div>
                </div>
                {run.ask.options && run.ask.options.length ? (
                  <div className="askOpts">
                    {run.ask.options.map((o) => (
                      <button
                        key={o}
                        type="button"
                        className="chip chipLight"
                        disabled={busyAsk}
                        onClick={() => void sendAnswer(o)}
                      >
                        {o}
                      </button>
                    ))}
                  </div>
                ) : null}
                <div className="askRow">
                  <input
                    className="askInput"
                    placeholder="Type your answer…"
                    value={answer}
                    spellCheck={false}
                    autoComplete="off"
                    autoFocus
                    onChange={(e) => setAnswer(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        e.stopPropagation();
                        void sendAnswer(answer);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn btnAccent btnSm"
                    disabled={!answer.trim() || busyAsk}
                    onClick={() => void sendAnswer(answer)}
                  >
                    <Icon name="send" size={13} /> Send
                  </button>
                </div>
              </div>
            ) : null}

            {awaitingRisk && run.ask ? (
              <div className="riskCard" key={run.ask.id}>
                <div className="riskHead">
                  <span className="riskIcon">
                    <Icon name="shield" size={18} />
                  </span>
                  <div className="askText">
                    <div className="askQ">{run.ask.question}</div>
                    {run.ask.detail ? <div className="askD">{run.ask.detail}</div> : null}
                  </div>
                </div>
                <div className="riskBtns">
                  <button
                    type="button"
                    className="btn btnAccent"
                    disabled={busyAsk}
                    onClick={() => void decideRisk('allow')}
                  >
                    <Icon name="check" size={14} /> Allow once
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={busyAsk}
                    onClick={() => void decideRisk('allow_run')}
                  >
                    <Icon name="shieldCheck" size={14} /> Allow for this run
                  </button>
                  <button
                    type="button"
                    className="btn btnDanger"
                    disabled={busyAsk}
                    onClick={() => void decideRisk('deny')}
                  >
                    <Icon name="x" size={14} /> Deny
                  </button>
                </div>
                <div className="riskNote">Denied actions are skipped — openSee adapts or asks something else.</div>
              </div>
            ) : null}

            {showResult ? (
              <div className={cls('resultCard', `result-${resultTone}`)}>
                <span className="resultIcon">
                  <Icon name={resultIcon} size={16} />
                </span>
                <div className="resultBody">
                  <div className="resultHead">
                    <span className="resultTitle">{resultTitle}</span>
                    <span className="resultMeta">
                      {formatDuration(elapsed)}
                      {run.mode !== 'act' ? ` · ${MODE_LABELS[run.mode]}` : ''}
                    </span>
                  </div>
                  <div className="resultText">{resultText}</div>
                  {run.mode === 'dry' && resultTone === 'ok' ? (
                    <div className="resultNote">Dry run — nothing on your computer was clicked or typed.</div>
                  ) : null}
                  {run.mode === 'guide' && resultTone === 'ok' ? (
                    <div className="resultNote">Guide mode — you stayed in control the whole time.</div>
                  ) : null}
                  <div className="resultActions">
                    {openCodeProblem ? (
                      <>
                        <button type="button" className="btn btnAccent btnSm" onClick={useDirect}>
                          <Icon name="globe" size={13} /> Use Direct API
                        </button>
                        <button
                          type="button"
                          className="btn btnSm"
                          onClick={() => window.openSee.openSettings('opencode')}
                        >
                          OpenCode settings
                        </button>
                      </>
                    ) : null}
                    <button type="button" className="btn btnSm" onClick={newTask}>
                      <Icon name="plus" size={13} /> New task
                    </button>
                  </div>
                  <form
                    className="followUp"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void continueTask(followText);
                    }}
                  >
                    <input
                      className="followUpInput"
                      type="text"
                      placeholder={run.outcome === 'done' ? 'What else? Ask for a follow-up…' : 'Ask for a follow-up…'}
                      value={followText}
                      spellCheck={false}
                      autoComplete="off"
                      aria-label="Follow-up request"
                      disabled={followBusy}
                      onChange={(e) => {
                        setFollowText(e.target.value);
                        if (error) setError('');
                      }}
                    />
                    <button
                      type="submit"
                      className="followUpSend"
                      title="Send follow-up (Enter)"
                      aria-label="Send follow-up"
                      disabled={!followText.trim() || followBusy}
                    >
                      {followBusy ? (
                        <Icon name="loader" size={14} className="spin" />
                      ) : (
                        <Icon name="arrowUp" size={15} />
                      )}
                    </button>
                  </form>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  // ---- live work bar ----
  const workBar = active ? (
    <div className="workBar">
      <Mascot size={28} className={cls('workMascot', mascotState)} />
      <div className="workInfo">
        <strong>
          {status === 'paused'
            ? 'Paused'
            : awaitingRisk
              ? 'Waiting for your approval'
              : awaitingQuestion
                ? 'Waiting for your answer'
                : activity || 'Working on it'}
        </strong>
        <span>
          {status === 'paused'
            ? run?.pauseReason === 'hands-off'
              ? 'You took over — resume when ready.'
              : 'Resume to continue or stop the task.'
            : run?.ask?.question || stream || truncate(run?.task || '', 100)}
        </span>
      </div>
      <span className="workTime">{formatDuration(elapsed)}</span>
      <div className="workBtns">
        {status === 'running' ? (
          <button
            type="button"
            className="iconBtn"
            title="Pause"
            onClick={() => void window.openSee.runPause()}
          >
            <Icon name="pause" size={14} />
          </button>
        ) : null}
        {status === 'paused' ? (
          <button
            type="button"
            className="iconBtn"
            title="Resume"
            onClick={() => void window.openSee.runResume()}
          >
            <Icon name="play" size={13} />
          </button>
        ) : null}
        <button
          type="button"
          className="iconBtn iconBtnDanger"
          title="Stop task (Esc Esc)"
          onClick={() => void window.openSee.runStop()}
        >
          <Icon name="stop" size={13} />
        </button>
      </div>
    </div>
  ) : null;

  // ---- header ----
  // Collapsed top bar: typed command when idle, live status while busy, result message when finished.
  const pillFinished = !active && voice.phase === 'idle' && Boolean(run?.id);
  const pillTyping = !active && voice.phase === 'idle' && !run?.id;
  const expandedTitle = 'openSee';
  const expandedSub = composerVisible
    ? 'Desktop agent · ready when you are'
    : run
      ? `${runStatusText(run)}${headerMeta ? ` · ${headerMeta}` : ''}`
      : 'Desktop agent';

  // Collapsed: only the mascot orb. Expanded: the whole top bar and panel.
  const orbNeedsYou = awaitingRisk || awaitingQuestion;
  // Floating text over the screen while the overlay is minimized to the icon.
  const hoverText = ui.expanded
    ? ''
    : voice.phase === 'listening'
      ? 'Listening…'
      : voice.phase === 'transcribing'
        ? 'Transcribing…'
        : voiceError
          ? voiceError
          : !run
            ? ''
            : status === 'running'
              ? run.activity || 'Working on it'
              : status === 'paused'
                ? 'Paused'
                : status === 'awaiting'
                  ? run.ask?.question || 'Waiting for you'
                  : run.summary || run.error || runStatusText(run);
  const typedHover = useTypewriter(hoverText);
  const orbLabel = voice.phase === 'listening'
    ? 'Listening'
    : voice.phase === 'transcribing'
      ? 'Transcribing'
      : awaitingRisk
        ? 'Needs your approval'
        : awaitingQuestion
          ? 'A question for you'
          : run
            ? runStatusText(run)
            : 'Open openSee';

  const header = ui.expanded ? (
    <div className="hdr">
      <div className="hdrMain">
        <Mascot size={32} className={mascotState} />
        {!ui.panel && !active && voice.phase === 'idle' ? (
          <input
            ref={barInputRef}
            className="pillInput"
            type="text"
            placeholder="Ask openSee to do anything on your computer…"
            value={task}
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            aria-label="Type a command"
            autoFocus
            data-no-expand
            data-no-drag
            onChange={(e) => {
              setTask(e.target.value);
              if (error) setError('');
              if (voiceError) setVoiceError('');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.stopPropagation();
                void submitFromPill();
              }
            }}
          />
        ) : (
          <div className="hdrText">
            <div className="hdrTitle">{expandedTitle}</div>
            <div className="hdrSub">{expandedSub}</div>
          </div>
        )}
      </div>

      <div className="hdrRight" data-no-drag>
        <button
          type="button"
          className={cls('iconBtn', voice.phase === 'listening' && 'isOn')}
          title={
            voice.phase === 'listening'
              ? 'Finish and send voice command'
              : voice.phase === 'transcribing'
                ? 'Transcribing…'
                : voiceHotkeyTitle(app?.settings.voiceHotkey)
          }
          aria-label="Voice command"
          disabled={voice.phase === 'transcribing'}
          onMouseDown={(e) => e.preventDefault()}
          onClick={toggleVoice}
        >
          {voice.phase === 'transcribing' ? (
            <Icon name="loader" size={15} className="spin" />
          ) : (
            <Icon name="mic" size={15} />
          )}
        </button>
        <button
          type="button"
          className="themeToggle"
          title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          onClick={toggleTheme}
          aria-label="Toggle light and dark theme"
        >
          <span className={cls('themeSide', theme === 'light' && 'on')}>
            <Icon name="sun" size={13} />
          </span>
          <span className={cls('themeSide', theme === 'dark' && 'on')}>
            <Icon name="moon" size={12} />
          </span>
        </button>
        <button type="button" className="iconBtn" title="Settings" onClick={() => window.openSee.openSettings()}>
          <Icon name="gear" size={15} />
        </button>
        <button
          type="button"
          className="iconBtn pillQuit"
          title="Close openSee completely (Ctrl+Shift+Q)"
          aria-label="Close openSee"
          onClick={() => window.openSee.quitApp()}
        >
          <Icon name="power" size={15} />
        </button>
        <button
          type="button"
          className="iconBtn"
          title="Minimize to icon (Esc)"
          aria-label="Minimize to icon"
          onClick={() => window.openSee.overlayCollapse()}
        >
          <Icon name="chevronUp" size={16} />
        </button>
        {!ui.panel ? (
          <button
            type="button"
            className="iconBtn"
            title="Open panel"
            aria-label="Open panel"
            onClick={() => window.openSee.overlayExpand(true)}
          >
            <Icon name="chevronDown" size={16} />
          </button>
        ) : null}
      </div>
    </div>
  ) : (
    <>
      <div className="hdr hdrOrb">
        <button
          type="button"
          className={cls('orbBtn', voice.phase !== 'idle' && 'isLive')}
          title={orbLabel}
          aria-label={orbLabel}
          onClick={() => window.openSee.overlayBar()}
        >
          <Mascot size={36} className={mascotState} />
          {orbNeedsYou ? <span className="orbDot" aria-hidden="true" /> : null}
        </button>
      </div>
      {hoverText ? (
        <div
          className={cls('orbHover', voice.phase === 'listening' && 'isLive', typedHover.typing && 'isTyping')}
          role="status"
          aria-live={typedHover.typing ? 'off' : 'polite'}
        >
          <span className="orbHoverText">{typedHover.shown}</span>
        </div>
      ) : null}
    </>
  );

  // ---- sidebar ----
  const history = app?.history?.slice(0, 7) ?? [];
  const s = app?.settings;
  const engineLabel = s?.engine === 'direct' ? 'Direct API' : 'OpenCode';
  const modelLabel = s?.engine === 'direct' ? s?.model : s?.opencodeModel;
  const rail = (
    <aside className="rail">
      <button type="button" className="newTaskBtn" onClick={newTask}>
        <Icon name="plus" size={15} />
        <span>New task</span>
      </button>
      <div className="railLabel">Recent</div>
      <div className="railList">
        {history.length === 0 ? (
          <div className="railEmpty">
            Your finished tasks will show up here.
          </div>
        ) : (
          history.map((h) => (
            <button
              key={h.id}
              type="button"
              className={cls('railItem', run?.id === h.id && 'on')}
              title={h.task}
              onClick={() => {
                setTask(h.task);
                setError('');
                setShowComposer(true);
                setWantFocus(true);
              }}
            >
              <span className="railItemText">
                <span className="railTask">{h.task}</span>
                <span className="railMeta">
                  {timeAgo(h.endedAt, now)} · {h.steps} step{h.steps === 1 ? '' : 's'}
                </span>
              </span>
            </button>
          ))
        )}
      </div>
      <div className="railFoot">
        <div className="railEngine">
          <strong>{engineLabel}</strong>
          <span>{app?.activeProviderReady ? modelLabel || 'no model selected' : 'Setup needed'}</span>
        </div>
        <button
          type="button"
          className="iconBtn railGear"
          title="Settings"
          onClick={() => window.openSee.openSettings()}
        >
          <Icon name="gear" size={14} />
        </button>
      </div>
    </aside>
  );

  return (
    <div
      className={cls('shell', ui.expanded ? (ui.panel ? 'expanded' : 'barOpen') : 'collapsed', ui.visible && 'vis', ui.hit && 'hit')}
      onClick={onShellClick}
      onKeyDown={onShellKeyDown}
    >
      <div className="pillSkin" aria-hidden="true" />
      <div className="barSkin" aria-hidden="true" />
      <div className="panelSkin" aria-hidden="true" />

      {header}

      <div className="bodyGrid" inert={!ui.panel}>
        <div className="bodyInner">
          {rail}
          <section className="mainPane">
            <div className="threadScroll" ref={listRef}>
              {composerVisible ? hero : runView}
            </div>
            {voiceBar}
            {composerVisible ? (
              composer
            ) : (
              <>
                {error || voiceError ? (
                  <div className="formError paneError">
                    <Icon name="alert" size={14} />
                    <span>{error || voiceError}</span>
                  </div>
                ) : null}
                {workBar}
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
