// Preload: exposes a small typed API on window.openSee via contextBridge.
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { InkPayload } from '../shared/ink';
import type { OpenSeeApi } from '../shared/api';
import type {
  AppState,
  GuideShow,
  IntegrationStatus,
  Mode,
  OpencodeStatus,
  ProviderInput,
  PublicProvider,
  RingState,
  RiskDecision,
  Settings,
} from '../shared/types';
import type {
  CursorEvent,
  LiveEvent,
  LiveStartResult,
  OverlayUiState,
  ProviderResult,
  ProviderTestInput,
  SpeakChunk,
  SpeakResult,
  VoiceResult,
} from '../shared/api';

function subscribe<T>(channel: string, cb: (value: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, value: T) => {
    try {
      cb(value);
    } catch {
      /* renderer listener errors are not fatal */
    }
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

// Ink scenes can arrive right after did-finish-load, before React has subscribed; keep the latest
// payload and replay it to late subscribers. Shared per preload window (overlay/settings ignore it).
let lastInk: InkPayload | null = null;
const inkListeners = new Set<(payload: InkPayload) => void>();
ipcRenderer.on('ink:scene', (_event, value: InkPayload) => {
  lastInk = value;
  for (const cb of Array.from(inkListeners)) {
    try {
      cb(value);
    } catch {
      /* renderer listener errors are not fatal */
    }
  }
});

const api: OpenSeeApi = {
  getState: () => ipcRenderer.invoke('app:state') as Promise<AppState>,
  onState: (cb) => subscribe<AppState>('app:state', cb),

  onOverlay: (cb) => subscribe<OverlayUiState>('overlay:ui', cb),
  onRing: (cb) => subscribe<RingState>('ring:state', cb),
  onGuide: (cb) => {
    const onShow = (_event: IpcRendererEvent, value: GuideShow) => {
      try {
        cb(value);
      } catch {
        /* ignore */
      }
    };
    const onHide = () => {
      try {
        cb(null);
      } catch {
        /* ignore */
      }
    };
    ipcRenderer.on('guide:show', onShow);
    ipcRenderer.on('guide:hide', onHide);
    return () => {
      ipcRenderer.removeListener('guide:show', onShow);
      ipcRenderer.removeListener('guide:hide', onHide);
    };
  },
  runStart: (task: string, mode: Mode, opts?: { followUp?: boolean }) =>
    ipcRenderer.invoke('run:start', { task, mode, ...(opts?.followUp ? { followUp: true } : {}) }),
  runNew: () => ipcRenderer.invoke('run:new') as Promise<void>,
  onCursor: (cb) => subscribe<CursorEvent>('cursor:event', cb),
  onInk: (cb) => {
    inkListeners.add(cb);
    if (lastInk) {
      try {
        cb(lastInk);
      } catch {
        /* ignore */
      }
    }
    return () => {
      inkListeners.delete(cb);
    };
  },
  runPause: () => ipcRenderer.invoke('run:pause'),
  runResume: () => ipcRenderer.invoke('run:resume'),
  runStop: () => ipcRenderer.invoke('run:stop'),
  runAnswer: (text: string) => ipcRenderer.invoke('run:answer', text) as Promise<boolean>,
  runRisk: (decision: RiskDecision) => ipcRenderer.invoke('run:risk', decision) as Promise<boolean>,
  transcribeAudio: (audioBase64: string, mime?: string) =>
    ipcRenderer.invoke('voice:transcribe', { audioBase64, mime }) as Promise<VoiceResult>,
  speakText: (text: string, requestId?: string) =>
    ipcRenderer.invoke('voice:speak', text, requestId) as Promise<SpeakResult>,
  cancelSpeech: () => {
    ipcRenderer.send('voice:speak-cancel');
  },
  onSpeakChunk: (cb) => subscribe<SpeakChunk>('voice:speak-chunk', cb),
  startLive: (mode: Mode) =>
    ipcRenderer.invoke('live:start', mode) as Promise<LiveStartResult>,
  sendLiveAudio: (audioBase64: string) => {
    ipcRenderer.send('live:audio', audioBase64);
  },
  stopLive: () => {
    ipcRenderer.send('live:stop');
  },
  onLiveEvent: (cb) => subscribe<LiveEvent>('live:event', cb),
  quitApp: () => {
    ipcRenderer.send('app:quit');
  },
  onVoiceToggle: (cb) => subscribe<void>('voice:toggle', () => cb()),
  onVoiceCancel: (cb) => subscribe<void>('voice:cancel', () => cb()),
  overlayCollapse: () => {
    ipcRenderer.send('overlay:collapse');
  },
  overlayExpand: (focusInput?: boolean) => {
    ipcRenderer.send('overlay:expand', Boolean(focusInput));
  },
  overlayBar: () => {
    ipcRenderer.send('overlay:bar');
  },
  overlayHide: () => {
    ipcRenderer.send('overlay:hide');
  },
  overlayDragStart: () => {
    ipcRenderer.send('overlay:drag-start');
  },
  overlayDragEnd: () => {
    ipcRenderer.send('overlay:drag-end');
  },

  updateSettings: (patch: Partial<Settings>) => ipcRenderer.invoke('settings:update', patch) as Promise<Settings>,
  saveProvider: (input: ProviderInput) => ipcRenderer.invoke('providers:save', input) as Promise<ProviderResult>,
  testProvider: (input: ProviderTestInput) => ipcRenderer.invoke('providers:test', input) as Promise<ProviderResult>,
  removeProvider: (id: string) =>
    ipcRenderer.invoke('providers:remove', id) as Promise<{ ok: boolean; providers: PublicProvider[] }>,
  refreshModels: (id: string) =>
    ipcRenderer.invoke('providers:refresh', id) as Promise<{ ok: boolean; models: string[]; error?: string }>,
  refreshOpencode: () => ipcRenderer.invoke('opencode:refresh') as Promise<OpencodeStatus>,
  connectIntegration: () =>
    ipcRenderer.invoke('integration:connect') as Promise<{ ok: boolean; integration: IntegrationStatus }>,
  disconnectIntegration: () =>
    ipcRenderer.invoke('integration:disconnect') as Promise<{ ok: boolean; integration: IntegrationStatus }>,
  clearHistory: () => ipcRenderer.invoke('history:clear') as Promise<void>,
  openSettings: (section?: string) => {
    ipcRenderer.send('settings:open', section);
  },
  openExternal: (url: string) => {
    ipcRenderer.send('app:open-external', url);
  },
  hideSettings: () => {
    ipcRenderer.send('settings:hide');
  },
  onNavigate: (cb) => subscribe<string>('settings:navigate', cb),
  onFocusInput: (cb) => {
    const listener = () => {
      try {
        cb();
      } catch {
        /* ignore */
      }
    };
    ipcRenderer.on('overlay:focus-input', listener);
    return () => {
      ipcRenderer.removeListener('overlay:focus-input', listener);
    };
  },
};

contextBridge.exposeInMainWorld('openSee', api);
