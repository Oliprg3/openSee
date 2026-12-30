// IPC handlers for the renderer windows (overlay + settings) via window.openSee (preload).
import { app, ipcMain, shell } from 'electron';
import type { ProviderResult, ProviderTestInput, SpeakResult, VoiceResult } from '../shared/api';
import type {
  AppState,
  IntegrationStatus,
  Mode,
  OpencodeStatus,
  ProviderInput,
  RiskDecision,
  Settings,
} from '../shared/types';
import { listModels } from './providers';
import { pickPreferredModel } from '../shared/providers';
import type { Runner } from './runner';
import type { Store } from './store';
import type { LiveService } from './live';
import { errorMessage } from './tool-run';
import { orderVoiceProviders, speakWithProviders, transcribeWithProviders, type VoiceProvider } from './voice';
import type { WindowManager } from './windows';

export interface AppContext {
  store: Store;
  runner: Runner;
  live: LiveService;
  windows: WindowManager;
  getState(): AppState;
  pushState(): void;
  refreshOpencode(force?: boolean): Promise<OpencodeStatus>;
  applyIntegration(connect: boolean): Promise<IntegrationStatus>;
  applySettingsSideEffects(settings: Settings): void;
}

function trimUrl(u: unknown): string {
  return typeof u === 'string' ? u.trim().replace(/\/+$/, '') : '';
}

function providerKey(store: Store, input: { id?: string; apiKey?: string }): string {
  const typed = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  if (typed) return typed;
  return input.id ? store.getApiKey(input.id) : '';
}

export function registerIpc(ctx: AppContext): void {
  const { store, runner, live, windows } = ctx;
  // Remember which provider last worked for voice so each turn skips dead endpoints.
  let voicePreferredId = '';

  // ---------------- app state ----------------
  ipcMain.handle('app:state', () => ctx.getState());

  // ---------------- overlay / run controls ----------------
  ipcMain.handle('run:start', (_e, payload: { task?: string; mode?: Mode; followUp?: boolean }) => {
    try {
      runner.start(String(payload?.task ?? ''), payload?.mode, { followUp: payload?.followUp === true });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
  });
  ipcMain.handle('run:new', () => {
    runner.resetSession();
  });
  ipcMain.handle('run:pause', () => {
    runner.pause('user');
  });
  ipcMain.handle('run:resume', () => {
    runner.resume();
  });
  ipcMain.handle('run:stop', () => {
    runner.stop();
  });
  ipcMain.handle('run:answer', (_e, text: string) => runner.answerAsk(String(text ?? '')));
  ipcMain.handle('run:risk', (_e, decision: RiskDecision) => runner.decideRisk(decision));

  // ---------------- voice ----------------
  ipcMain.handle(
    'voice:transcribe',
    async (_e, payload: { audioBase64?: string; mime?: string }): Promise<VoiceResult> => {
      try {
        const audioBase64 = typeof payload?.audioBase64 === 'string' ? payload.audioBase64 : '';
        if (!audioBase64) return { ok: false, error: 'No audio was captured. Try again.' };
        if (audioBase64.length > 24_000_000) {
          return { ok: false, error: 'That recording is too long. Keep voice commands under 30 seconds.' };
        }
        const s = store.settings;
        const providers = store.providers.map((p) => ({
          id: p.id,
          label: p.label,
          kind: p.kind,
          baseUrl: p.baseUrl,
          preset: p.preset,
          apiKey: store.getApiKey(p.id),
          model:
            p.id === s.providerId
              ? s.model
              : store
                  .getModels(p.id)
                  .find((m) => /gemini/i.test(m) && !/image|tts|audio|live|embed|robotics|computer-use/i.test(m)) || '',
          models: store.getModels(p.id),
        }));
        const ordered = orderVoiceProviders(s.providerId, providers, voicePreferredId || undefined);
        const mime = typeof payload?.mime === 'string' && payload.mime ? payload.mime : 'audio/wav';
        const result = await transcribeWithProviders(ordered, audioBase64, mime);
        if (result.ok && result.provider) {
          const hit = ordered.find((p) => p.label === result.provider);
          if (hit) voicePreferredId = hit.id;
        }
        return result;
      } catch (e) {
        return { ok: false, error: errorMessage(e) };
      }
    },
  );

  // ---------------- live voice (realtime speech-to-speech) ----------------
  ipcMain.handle('live:start', async (e, mode: unknown) => {
    try {
      const m = mode === 'act' || mode === 'dry' || mode === 'guide' ? mode : store.settings.defaultMode;
      return await live.start(e.sender, m);
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });
  ipcMain.on('live:audio', (_e, audioBase64: unknown) => {
    if (typeof audioBase64 === 'string' && audioBase64) live.audio(audioBase64);
  });
  ipcMain.on('live:stop', () => {
    live.stop();
  });

  // Spoken replies are serialized: one synthesis at a time, and cancelling aborts the active
  // request so queued/streamed chunks from an interrupted reply never reach the renderer.
  let speechGen = 0;
  let speechAbort: AbortController | null = null;
  let speechChain: Promise<void> = Promise.resolve();
  ipcMain.on('voice:speak-cancel', () => {
    speechGen++;
    const ctrl = speechAbort;
    speechAbort = null;
    try {
      ctrl?.abort();
    } catch {
      /* already aborted */
    }
  });

  ipcMain.handle('voice:speak', (_e, text: unknown, requestId?: unknown): Promise<SpeakResult> => {
    const sender = _e.sender;
    const reqId = typeof requestId === 'string' && requestId ? requestId : undefined;
    const myGen = speechGen;
    const cancelled = (): SpeakResult => ({ ok: false, error: 'Speech cancelled.', cancelled: true });
    const run = async (): Promise<SpeakResult> => {
      if (myGen !== speechGen) return cancelled();
      const controller = new AbortController();
      speechAbort = controller;
      try {
        const s = store.settings;
        const providers: VoiceProvider[] = store.providers.map((p) => ({
          id: p.id,
          label: p.label,
          kind: p.kind,
          baseUrl: p.baseUrl,
          preset: p.preset,
          apiKey: store.getApiKey(p.id),
          model:
            p.id === s.providerId
              ? s.model
              : store.getModels(p.id).find((m) => /gemini/i.test(m) && !/image|tts|audio|live|embed|robotics|computer-use/i.test(m)) || '',
          models: store.getModels(p.id),
        }));
        const ordered = orderVoiceProviders(s.providerId, providers, voicePreferredId || undefined);
        const onChunk = (audioBase64: string, sampleRate: number) => {
          if (myGen !== speechGen || controller.signal.aborted) return;
          try {
            if (!sender.isDestroyed()) {
              sender.send('voice:speak-chunk', {
                audioBase64,
                sampleRate,
                ...(reqId ? { requestId: reqId } : {}),
              });
            }
          } catch {
            /* window closed mid-reply */
          }
        };
        const result = await speakWithProviders(ordered, typeof text === 'string' ? text : '', onChunk, controller.signal);
        if (myGen !== speechGen || controller.signal.aborted) return cancelled();
        if (result.ok && result.provider) {
          const hit = ordered.find((p) => p.label === result.provider);
          if (hit) voicePreferredId = hit.id;
        }
        return result;
      } catch (e) {
        if (myGen !== speechGen || controller.signal.aborted) return cancelled();
        return { ok: false, error: errorMessage(e) };
      } finally {
        if (speechAbort === controller) speechAbort = null;
      }
    };
    const p = speechChain.then(run, run);
    speechChain = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  });

  // Close openSee completely (header power button, tray quit, Ctrl+Shift+Q).
  ipcMain.on('app:quit', () => {
    app.quit();
  });

  ipcMain.on('overlay:collapse', () => windows.collapseOverlay());
  ipcMain.on('overlay:expand', (_e, focusInput?: boolean) => windows.expandOverlay(Boolean(focusInput)));
  ipcMain.on('overlay:bar', () => windows.showBar());
  ipcMain.on('overlay:hide', () => windows.collapseOverlay());
  ipcMain.on('overlay:drag-start', () => windows.beginDrag());
  ipcMain.on('overlay:drag-end', () => windows.endDrag());

  // ---------------- settings ----------------
  ipcMain.handle('settings:update', (_e, patch: Partial<Settings>) => {
    const s = store.updateSettings(patch ?? {});
    if (
      patch &&
      patch.engine === 'direct' &&
      (!s.providerId || !store.providers.some((p) => p.id === s.providerId))
    ) {
      const first = store.providers[0];
      if (first) {
        store.updateSettings({
          providerId: first.id,
          model: store.settings.model || store.getModels(first.id)[0] || '',
        });
      }
    }
    ctx.applySettingsSideEffects(store.settings);
    ctx.pushState();
    return store.settings;
  });

  // ---------------- providers ----------------
  ipcMain.handle('providers:test', async (_e, input: ProviderTestInput): Promise<ProviderResult> => {
    const baseUrl = trimUrl(input?.baseUrl);
    if (!baseUrl) return { ok: false, error: 'Enter a base URL first.' };
    try {
      const models = await listModels({
        kind: input.kind === 'anthropic' ? 'anthropic' : 'openai',
        label: (input.label || 'Provider').trim() || 'Provider',
        baseUrl,
        apiKey: providerKey(store, input),
      });
      return { ok: true, models };
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
  });

  ipcMain.handle('providers:save', async (_e, input: ProviderInput): Promise<ProviderResult> => {
    try {
      if (!input || typeof input !== 'object') return { ok: false, error: 'Invalid provider data.' };
      if (!trimUrl(input.baseUrl)) return { ok: false, error: 'Enter a base URL.' };
      const saved = store.saveProvider(input);
      let models: string[] = [];
      let warning: string | undefined;
      try {
        models = await listModels({
          kind: saved.kind,
          label: saved.label,
          baseUrl: saved.baseUrl,
          apiKey: store.getApiKey(saved.id),
        });
        if (models.length) store.setModels(saved.id, models);
        else warning = 'Saved, but the endpoint returned no models. Type a model name manually.';
      } catch (e) {
        warning = `Saved, but listing models failed: ${errorMessage(e)}`;
      }
      const s = store.settings;
      if (!s.providerId || !store.providers.some((p) => p.id === s.providerId)) {
        store.updateSettings({
          providerId: saved.id,
          model: pickPreferredModel(saved.preset, models) || s.model || '',
        });
      }
      ctx.pushState();
      return { ok: true, providerId: saved.id, models, ...(warning ? { warning } : {}) };
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
  });

  ipcMain.handle('providers:refresh', async (_e, id: string) => {
    const p = store.providers.find((x) => x.id === id);
    if (!p) return { ok: false, models: [], error: 'Provider not found.' };
    try {
      const models = await listModels({
        kind: p.kind,
        label: p.label,
        baseUrl: p.baseUrl,
        apiKey: store.getApiKey(p.id),
      });
      store.setModels(p.id, models);
      ctx.pushState();
      return { ok: true, models };
    } catch (e) {
      return { ok: false, models: [], error: errorMessage(e) };
    }
  });

  ipcMain.handle('providers:remove', (_e, id: string) => {
    store.removeProvider(String(id || ''));
    const s = store.settings;
    if (s.providerId === id) {
      const next = store.providers[0];
      store.updateSettings({
        providerId: next?.id || '',
        model: next ? pickPreferredModel(next.preset, store.getModels(next.id)) : '',
      });
    }
    ctx.pushState();
    return { ok: true, providers: store.publicProviders() };
  });

  // ---------------- opencode / integration ----------------
  ipcMain.handle('opencode:refresh', async () => {
    const status = await ctx.refreshOpencode(true);
    ctx.pushState();
    return status;
  });

  ipcMain.handle('integration:connect', async () => {
    const integration = await ctx.applyIntegration(true);
    ctx.pushState();
    return { ok: !integration.error && integration.connected, integration };
  });
  ipcMain.handle('integration:disconnect', async () => {
    const integration = await ctx.applyIntegration(false);
    ctx.pushState();
    return { ok: !integration.error && !integration.connected, integration };
  });

  // ---------------- misc ----------------
  ipcMain.handle('history:clear', () => {
    store.clearHistory();
    ctx.pushState();
  });
  ipcMain.on('app:open-external', (_e, url: unknown) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      void shell.openExternal(url).catch(() => undefined);
    }
  });
  ipcMain.on('settings:hide', () => windows.hideSettings());
  ipcMain.on('settings:open', (_e, section?: unknown) => {
    windows.openSettings(typeof section === 'string' && section ? section : undefined);
  });
}
