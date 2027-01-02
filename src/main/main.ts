// openSee main process entry: wires store, helper, bridge, runner, windows, tray, hotkey and IPC.
import { app, globalShortcut, screen, session } from 'electron';
import path from 'node:path';
import type { AppState, RunStatus, Settings } from '../shared/types';
import { decideOverlay } from '../shared/overlay-policy';
import { Bridge } from './bridge';
import { HelperClient } from './helper';
import { InstanceGuard } from './instance';
import { applyIntegration, ensureEngineConfig, readIntegration } from './integration';
import { registerIpc } from './ipc';
import { buildSystemPrompt } from './prompt';
import { prewarmChat } from './providers';
import { OpencodeStatusService } from './opencode-status';
import {
  exePath,
  globalOpencodeConfigPath,
  helperExePath,
  mcpServerPath,
  userDataFile,
  workspaceDir,
} from './paths';
import { Runner, selfProcessName, type OpenCodeEnv } from './runner';
import { LiveService } from './live';
import { store } from './store';
import { OPENCODE_TOOL_PREFIX } from '../shared/tools';
import { voiceHotkeyAccelerator } from '../shared/hotkeys';
import { executeTool } from './tools';
import { parseScreenChange, ScreenPerception } from './perception';
import { TrayController } from './tray';
import { WindowManager } from './windows';

// Stable identity so %APPDATA%\openSee matches the MCP server's fallback bridge.json lookup.
// OPENSEE_USER_DATA allows isolated profiles (automated smoke tests / side-by-side dev builds).
app.setName('OpenSee');
try {
  app.setPath('userData', process.env.OPENSEE_USER_DATA?.trim() || path.join(app.getPath('appData'), 'openSee'));
} catch {
  /* ignore */
}

let windows: WindowManager | null = null;
let runner: Runner | null = null;
let live: LiveService | null = null;
let helper: HelperClient | null = null;
let bridge: Bridge | null = null;
let tray: TrayController | null = null;
let opencodeStatus: OpencodeStatusService | null = null;
let cleanedUp = false;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let trayTimer: ReturnType<typeof setTimeout> | null = null;
let prevRunId = '';
let prevRunStatus: RunStatus = 'idle';
let pendingShow = false;
let voiceHotkeyAccel = '';
// Background perception: the helper's thumbnail monitor runs only while a task is active.
const perception = new ScreenPerception();
let watchRequested = false;

/** Start/stop the helper's background screen-change monitor with the active run. */
function syncScreenWatch(active: boolean): void {
  if (!helper || active === watchRequested) return;
  watchRequested = active;
  const client = helper as HelperClient;
  try {
    if (active && typeof client.watchStart === 'function') {
      void client.watchStart().catch(() => {
        watchRequested = false;
      });
    } else if (!active && typeof client.watchStop === 'function') {
      void client.watchStop().catch(() => undefined);
    }
  } catch {
    /* monitor is best effort */
  }
}

function activeProviderReady(): boolean {
  const s = store.settings;
  if (s.engine === 'opencode') {
    return Boolean(opencodeStatus?.status.installed && s.opencodeModel.trim());
  }
  const p = store.providers.find((x) => x.id === s.providerId);
  if (!p || !p.baseUrl || !s.model.trim()) return false;
  const local = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(p.baseUrl);
  return local || store.hasApiKey(p.id);
}

function getState(): AppState {
  return {
    run: runner!.run,
    settings: store.settings,
    providers: store.publicProviders(),
    history: store.history,
    opencode: opencodeStatus!.status,
    integration: readIntegration(globalOpencodeConfigPath()),
    version: app.getVersion(),
    activeProviderReady: activeProviderReady(),
  };
}

function pushState(): void {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    try {
      windows?.broadcastState(getState());
    } catch {
      /* ignore */
    }
  }, 16);
}

function registerVoiceHotkey(): void {
  const want = voiceHotkeyAccelerator(store.settings.voiceHotkey);
  if (want === voiceHotkeyAccel) return;
  try {
    if (voiceHotkeyAccel) globalShortcut.unregister(voiceHotkeyAccel);
  } catch {
    /* ignore */
  }
  voiceHotkeyAccel = '';
  if (!want) return;
  const register = (accel: string): boolean => {
    try {
      const ok = globalShortcut.register(accel, () => windows?.triggerVoice());
      if (ok) voiceHotkeyAccel = accel;
      return ok;
    } catch {
      return false;
    }
  };
  if (register(want)) return;
  // If another app already owns the chosen shortcut, fall back to Ctrl+Alt+M so voice still works.
  const fallback = voiceHotkeyAccelerator('Ctrl+Alt+M');
  if (want !== fallback && register(fallback)) {
    console.warn(`[openSee] hotkey ${want} is taken; voice uses ${fallback} instead.`);
    return;
  }
  console.warn(`[openSee] hotkey ${want} is already taken by another app.`);
}

function applySettingsSideEffects(s: Settings): void {
  registerVoiceHotkey();
  windows?.setTheme(s.theme);
  try {
    if (process.platform === 'win32' && app.isPackaged) {
      app.setLoginItemSettings({ openAtLogin: s.launchAtLogin, path: process.execPath });
    }
  } catch {
    /* ignore */
  }
}

async function restoreFocus(): Promise<void> {
  try {
    const info = await helper!.info();
    const fp = (info.foreground?.process || '').toLowerCase();
    if (fp && fp === selfProcessName()) await helper!.restore();
  } catch {
    /* ignore */
  }
}

function onRunnerChanged(): void {
  const r = runner!.run;
  live?.onRunnerChanged(r);
  syncScreenWatch(runner!.isActive());
  pushState();
  if (trayTimer) clearTimeout(trayTimer);
  trayTimer = setTimeout(() => {
    trayTimer = null;
    tray?.refresh();
  }, 180);
  const runId = r.id || '';
  const next = { runId, status: r.status, pauseReason: r.pauseReason, askKind: r.ask?.kind ?? null };
  const prev = { runId: prevRunId, status: prevRunStatus };
  prevRunId = runId;
  prevRunStatus = r.status;

  if (!runId) {
    windows?.hideCursor();
    return;
  }

  // Reset the per-run "user tucked it away" flag before asking the policy, so a new run starts clean.
  windows?.noteRun(runId);
  if (runner!.isActive()) windows?.prewarmCursor();
  else windows?.hideCursor();

  const action = decideOverlay(prev, next, {
    manualCollapsed: windows?.wasManuallyCollapsed() ?? false,
    autoCollapse: Boolean(store.settings.autoCollapse),
  });
  if (action.kind === 'collapse') {
    windows?.collapseOverlay(false);
  } else if (action.kind === 'expand') {
    windows?.expandOverlay(false, action.focus);
  } else if (action.kind === 'finish') {
    if (action.expand) windows?.expandOverlay(false, false);
    if (action.autoCollapse) windows?.scheduleAutoCollapse();
  }
}

// Instance guard record lives next to bridge.json. Before asking for the single-instance
// lock, kill an old owner that is stuck, so a new click opens the app instead of quitting.
const instanceGuard = new InstanceGuard(path.join(app.getPath('userData'), 'instance.json'), process.execPath);
try {
  instanceGuard.clearStuckOwner();
} catch {
  /* ignore */
}
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  instanceGuard.start();
  app.on('second-instance', () => {
    if (windows) windows.expandOverlay(true);
    else pendingShow = true;
  });

  void app.whenReady().then(async () => {
    try {
      app.setAppUserModelId('dev.opensee.app');
    } catch {
      /* ignore */
    }
    store.init(app.getPath('userData'));

    // Microphone capture for voice commands happens in the overlay renderer (Web Audio).
    try {
      const ses = session.defaultSession;
      const allow = (permission: string): boolean =>
        permission === 'media' || permission === 'microphone' || permission === 'audioCapture';
      ses.setPermissionRequestHandler((_wc, permission, callback) => callback(allow(permission)));
      ses.setPermissionCheckHandler((_wc, permission) => allow(permission));
    } catch {
      /* ignore */
    }

    helper = new HelperClient(helperExePath());
    // Spawn the native helper while the app is idle so the first task does not pay .NET cold start.
    void helper.info().catch(() => undefined);
    bridge = new Bridge(userDataFile('bridge.json'), async (name, args) => {
      if (!runner || !runner.isActive()) {
        return {
          text: 'OpenSee is not running a task right now (it may have finished or been stopped). Stop calling tools.',
          isError: true,
        };
      }
      try {
        return await executeTool(runner, name, args);
      } catch (e) {
        return { text: `Error: ${(e as Error)?.message || String(e)}`, isError: true };
      }
    });
    try {
      await bridge.start();
    } catch (e) {
      console.error('[openSee] bridge failed to start:', (e as Error)?.message || e);
    }

    windows = new WindowManager();
    windows.setPointerHook((on) => {
      const call = on ? helper?.cursorHide?.() : helper?.cursorShow?.();
      void Promise.resolve(call).catch(() => undefined);
    });
    windows.setTheme(store.settings.theme);
    windows.onRestoreFocus = () => {
      void restoreFocus();
    };

    runner = new Runner({
      store,
      helper,
      toDip: (x, y) => {
        try {
          const p = screen.screenToDipPoint({ x: Math.round(x), y: Math.round(y) });
          return { x: Math.round(p.x), y: Math.round(p.y) };
        } catch {
          return { x: Math.round(x), y: Math.round(y) };
        }
      },
      showGuide: (g) => windows?.showGuide(g),
      hideGuide: () => windows?.hideGuide(),
      showInk: (scene) => windows?.setInk(scene),
      changed: () => onRunnerChanged(),
      hideForCapture: () => windows?.hideForCapture(),
      showAfterCapture: () => windows?.showAfterCapture(),
      prewarmChat: (p) => prewarmChat(p),
      ring: (s) => windows?.setRing(s),
      opencodeEnv: (): OpenCodeEnv => ({
        workspaceDir: workspaceDir(),
        mcpServerPath: mcpServerPath(),
        electronExe: exePath(),
        bridgeUrl: bridge?.url || '',
        bridgeToken: bridge?.token || '',
      }),
    });

    live = new LiveService({ store, runner });
    opencodeStatus = new OpencodeStatusService(
      () => {
        pushState();
        tray?.refresh();
      },
      () => store.settings.opencodePath,
    );

    helper.onEvent = (ev) => {
      if (ev.event === 'doubleEscape') {
        if (runner?.isActive()) runner.stop();
        else {
          windows?.cancelVoice();
          windows?.collapseOverlay();
        }
      } else if (ev.event === 'cursor') {
        windows?.handleCursorEvent(ev as unknown as Record<string, unknown>);
      } else if (ev.event === 'screenChange') {
        const change = parseScreenChange(ev);
        if (change) perception.noteChange(change);
      }
    };

    windows.createOverlay();
    windows.createRings();
    if (pendingShow) {
      pendingShow = false;
      windows.expandOverlay(true);
    } else {
      // On open, show the orb first, then animate only the top bar open.
      const ov = windows.overlay;
      if (ov && !ov.isDestroyed()) {
        ov.once('ready-to-show', () => {
          setTimeout(() => windows?.showBar(false), 160);
        });
      }
    }
    screen.on('display-added', () => windows?.repositionOverlay());
    screen.on('display-removed', () => windows?.repositionOverlay());
    screen.on('display-metrics-changed', () => windows?.repositionOverlay());

    tray = new TrayController(runner, {
      toggleOverlay: () => windows?.toggleOverlay(),
      openSettings: () => windows?.openSettings(),
      voice: () => windows?.triggerVoice(),
      voiceLabel: () => store.settings.voiceHotkey,
    });
    tray.create();

    try {
      const ok = globalShortcut.register('CommandOrControl+Shift+Space', () => windows?.toggleOverlay());
      if (!ok) console.warn('[openSee] hotkey Ctrl+Shift+Space is already taken by another app.');
    } catch {
      /* ignore */
    }
    registerVoiceHotkey();
    try {
      const okQuit = globalShortcut.register('CommandOrControl+Shift+Q', () => app.quit());
      if (!okQuit) console.warn('[openSee] hotkey Ctrl+Shift+Q is already taken by another app.');
    } catch {
      /* ignore */
    }

    registerIpc({
      store,
      runner,
      live,
      windows,
      getState,
      pushState,
      refreshOpencode: (force) => opencodeStatus!.refresh(force),
      applyIntegration: async (connect) => {
        const status = applyIntegration(globalOpencodeConfigPath(), exePath(), mcpServerPath(), connect);
        pushState();
        return status;
      },
      applySettingsSideEffects,
    });

    // Keep the global OpenCode config ready before the shared service starts, so `opensee` is found.
    try {
      ensureEngineConfig(
        globalOpencodeConfigPath(),
        exePath(),
        mcpServerPath(),
        buildSystemPrompt(OPENCODE_TOOL_PREFIX),
      );
    } catch {
      /* ignore */
    }

    // Initial state + OpenCode detection (async; updates state when done).
    pushState();
    setTimeout(() => pushState(), 600);
    void opencodeStatus.refresh(true);

    // First launch: open the welcome / onboarding screen in Settings.
    if (!store.settings.onboarded) {
      setTimeout(() => {
        try {
          if (!store.settings.onboarded) windows?.openSettings('welcome');
        } catch {
          /* ignore */
        }
      }, 800);
    }
    instanceGuard.markReady();
    }).catch((e) => {
      console.error('[openSee] startup failed:', (e as Error)?.message || e);
      app.quit();
    });

  // Tray app: closing windows must not quit openSee.
  app.on('window-all-closed', () => {
    /* keep running */
  });

  app.on('will-quit', (e) => {
    if (cleanedUp) return;
    e.preventDefault();
    cleanedUp = true;
    void (async () => {
      if (pushTimer) clearTimeout(pushTimer);
      if (trayTimer) clearTimeout(trayTimer);
      try {
        globalShortcut.unregisterAll();
      } catch {
        /* ignore */
      }
      try {
        tray?.destroy();
      } catch {
        /* ignore */
      }
      try {
        live?.stop();
      } catch {
        /* ignore */
      }
      try {
        runner?.destroy();
      } catch {
        /* ignore */
      }
      try {
        // Give the user's real pointer back before the helper goes away.
        await helper?.cursorShow?.().catch(() => undefined);
      } catch {
        /* ignore */
      }
      try {
        helper?.dispose();
      } catch {
        /* ignore */
      }
      try {
        windows?.dispose();
      } catch {
        /* ignore */
      }
      try {
        await bridge?.stop();
      } catch {
        /* ignore */
      }
      try {
        instanceGuard.stop();
      } catch {
        /* ignore */
      }
      app.quit();
    })();
  });
}
