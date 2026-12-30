// Settings window shell: sidebar navigation, welcome/onboarding, general preferences.
// Other sections live in ModelsSection.tsx and MoreSections.tsx.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppState, Mode, Settings } from '../shared/types';
import { PROVIDER_PRESETS } from '../shared/providers';
import { VOICE_HOTKEY_OPTIONS } from '../shared/hotkeys';
import { Icon, Mascot, type IconName } from './icons';
import { AboutSection, HistorySection, OpenCodeSection, SafetySection } from './MoreSections';
import { ModelsSection } from './ModelsSection';
import { Badge, Card, Kbd, Row, SectionHead, Segmented, Spinner, Toggle, type SectionId, type SectionProps } from './ui';
import { MODE_HINTS, MODE_LABELS, cls, truncate, useTheme } from './util';

const NAV: Array<{ id: SectionId; label: string; icon: IconName }> = [
  { id: 'welcome', label: 'Welcome', icon: 'sparkle' },
  { id: 'general', label: 'General', icon: 'settings2' },
  { id: 'models', label: 'Models & Providers', icon: 'globe' },
  { id: 'opencode', label: 'OpenCode', icon: 'window' },
  { id: 'safety', label: 'Safety', icon: 'shield' },
  { id: 'history', label: 'History', icon: 'clock' },
  { id: 'about', label: 'About', icon: 'info' },
];

const SECTION_IDS = new Set<string>(NAV.map((n) => n.id));

export function SettingsApp() {
  const [app, setApp] = useState<AppState | null>(null);
  const [section, setSection] = useState<SectionId>('general');
  const [toast, setToast] = useState<{ text: string; tone: 'ok' | 'warn' | 'bad' } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const navIntended = useRef(false);
  const mainRef = useRef<HTMLElement | null>(null);

  useTheme(app?.settings.theme);

  const notify = useCallback((text: string, tone: 'ok' | 'warn' | 'bad' = 'ok') => {
    setToast({ text, tone });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => {
      toastTimer.current = null;
      setToast(null);
    }, 3600);
  }, []);

  useEffect(() => {
    let alive = true;
    const offState = window.openSee.onState((s) => {
      if (alive) setApp(s);
    });
    const offNav = window.openSee.onNavigate((s) => {
      if (!alive || !SECTION_IDS.has(s)) return;
      navIntended.current = true;
      setSection(s as SectionId);
    });
    window.openSee
      .getState()
      .then((s) => {
        if (!alive || !s) return;
        setApp(s);
        if (!navIntended.current && !s.settings.onboarded) setSection('welcome');
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      offState();
      offNav();
    };
  }, []);

  useEffect(
    () => () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
    },
    [],
  );

  // Once onboarding completes, the welcome page disappears from the nav.
  useEffect(() => {
    if (app?.settings.onboarded && section === 'welcome') setSection('general');
  }, [app?.settings.onboarded, section]);

  useEffect(() => {
    if (mainRef.current) mainRef.current.scrollTop = 0;
  }, [section]);

  const patch = useCallback(
    async (p: Partial<Settings>) => {
      try {
        const next = await window.openSee.updateSettings(p);
        setApp((prev) => (prev ? { ...prev, settings: next } : prev));
      } catch (e) {
        notify((e as Error)?.message || 'Could not save settings.', 'bad');
      }
    },
    [notify],
  );

  const go = useCallback((s: SectionId) => {
    navIntended.current = true;
    setSection(s);
  }, []);

  if (!app) {
    return (
      <div className="settingsRoot">
        <div className="dragBar">
          <span className="dragBrand">
            <Mascot size={16} /> OpenSee
          </span>
        </div>
        <div className="loadingScreen">
          <Spinner size={24} />
          <span>Loading OpenSee…</span>
        </div>
      </div>
    );
  }

  const s = app.settings;
  const nav = NAV.filter((n) => n.id !== 'welcome' || !s.onboarded);
  const activeEngineLabel = s.engine === 'opencode' ? 'OpenCode' : 'Direct API';
  const activeModel = s.engine === 'opencode' ? s.opencodeModel : s.model;
  const props: SectionProps = { app, patch, notify, go };

  return (
    <div className="settingsRoot">
      <div className="dragBar">
        <span className="dragBrand">
          <Mascot size={16} /> OpenSee
        </span>
        <span className="dragSpacer" />
        <button
          type="button"
          className="themeToggle"
          title={s.theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          aria-label="Toggle light and dark theme"
          onClick={() => void patch({ theme: s.theme === 'dark' ? 'light' : 'dark' })}
        >
          <span className={cls('themeSide', s.theme === 'light' && 'on')}>
            <Icon name="sun" size={13} />
          </span>
          <span className={cls('themeSide', s.theme === 'dark' && 'on')}>
            <Icon name="moon" size={12} />
          </span>
        </button>
      </div>
      <div className="settingsBody">
        <aside className="side">
          <div className="sideBrand">
            <span className="brandTile">
              <Mascot size={26} />
            </span>
            <div>
              <div className="sideName">OpenSee</div>
              <div className="sideTag">See it. Say it. Done.</div>
            </div>
          </div>
          <nav className="sideNav">
            {nav.map((n) => (
              <button
                key={n.id}
                type="button"
                className={cls('navItem', section === n.id && 'on')}
                onClick={() => go(n.id)}
              >
                <Icon name={n.icon} size={16} />
                <span className="navLabel">{n.label}</span>
                {n.id === 'history' && app.history.length ? (
                  <span className="navCount">{app.history.length}</span>
                ) : null}
                {n.id === 'welcome' ? <span className="navNew">New</span> : null}
              </button>
            ))}
          </nav>
          <div className="sideFoot">
            <div className="sideStatus">
              <div className="sideStatusText">
                <strong>{app.activeProviderReady ? 'Ready to go' : 'Setup needed'}</strong>
                <span title={activeModel}>
                  {activeEngineLabel}
                  {activeModel ? ` · ${truncate(activeModel, 24)}` : ''}
                </span>
              </div>
            </div>
            <div className="sideVer">OpenSee v{app.version}</div>
          </div>
        </aside>
        <main className="main" ref={mainRef}>
          <div className="mainInner" key={section}>
            {section === 'welcome' ? <WelcomeSection {...props} /> : null}
            {section === 'general' ? <GeneralSection {...props} /> : null}
            {section === 'models' ? <ModelsSection {...props} /> : null}
            {section === 'opencode' ? <OpenCodeSection {...props} /> : null}
            {section === 'safety' ? <SafetySection {...props} /> : null}
            {section === 'history' ? <HistorySection {...props} /> : null}
            {section === 'about' ? <AboutSection {...props} /> : null}
          </div>
        </main>
      </div>
      {toast ? (
        <div className={cls('toast', `toast-${toast.tone}`)} role="status">
          <Icon name={toast.tone === 'ok' ? 'check' : 'alert'} size={15} />
          <span>{toast.text}</span>
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- Welcome

function WelcomeSection({ app, patch, notify, go }: SectionProps) {
  const s = app.settings;
  const oc = app.opencode;
  const engine = s.engine;
  const [busy, setBusy] = useState(false);

  const start = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await patch({ onboarded: true });
      notify("You're all set. Press Ctrl+Shift+Space to open OpenSee anywhere.");
      if (s.engine === 'direct' && !app.activeProviderReady) go('models');
      else go('general');
    } finally {
      setBusy(false);
    }
  };

  const ocModels = Array.from(new Set([s.opencodeModel, ...oc.models].filter(Boolean)));

  return (
    <div className="welcome">
      <div className="welcomeHero">
        <div className="heroMascot">
          <Mascot size={44} />
        </div>
        <h1>
          See it. Say it. <span className="gradText">Done.</span>
        </h1>
        <p>
          OpenSee is a tiny, fast desktop agent that lives at the top of your screen. Ask it to do something on your
          computer — it looks at the screen and handles the clicks and typing, with you in control.
        </p>
      </div>

      <div className="engineCards">
        <button
          type="button"
          className={cls('engineCard', engine === 'opencode' && 'on')}
          onClick={() => void patch({ engine: 'opencode' })}
        >
          <div className="engineCardTop">
            <span className="engineIcon">
              <Icon name="window" size={20} />
            </span>
            <div className="engineNameWrap">
              <div className="engineName">
                OpenCode <Badge tone="accent">Recommended</Badge>
              </div>
              <div className="engineSub">Uses your local OpenCode · free models</div>
            </div>
            <span className="radioDot" />
          </div>
          <p>
            Runs tasks through the OpenCode install on this PC. Free vision models work out of the box — no API key
            needed.
          </p>
          <div className={cls('engineState', oc.installed && !oc.checking && 'ok')}>
            {oc.checking ? (
              <>
                <Spinner size={13} /> Checking OpenCode…
              </>
            ) : oc.installed ? (
              <>
                <Icon name="check" size={13} /> OpenCode {oc.version || ''} detected
              </>
            ) : (
              <>
                <Icon name="alert" size={13} /> OpenCode not found yet
              </>
            )}
          </div>
        </button>

        <button
          type="button"
          className={cls('engineCard', engine === 'direct' && 'on')}
          onClick={() => void patch({ engine: 'direct' })}
        >
          <div className="engineCardTop">
            <span className="engineIcon">
              <Icon name="globe" size={20} />
            </span>
            <div className="engineNameWrap">
              <div className="engineName">Direct API</div>
              <div className="engineSub">OpenRouter, OpenAI, Anthropic, Gemini, local…</div>
            </div>
            <span className="radioDot" />
          </div>
          <p>
            Connect your own provider. API keys are encrypted on this PC and only ever sent to the provider you
            choose.
          </p>
          <div className={cls('engineState', engine === 'direct' && app.activeProviderReady && 'ok')}>
            {engine === 'direct' && app.activeProviderReady ? (
              <>
                <Icon name="check" size={13} /> Connected and ready
              </>
            ) : app.providers.length ? (
              <>
                <Icon name="circleDot" size={13} /> {app.providers.length} provider
                {app.providers.length > 1 ? 's' : ''} saved
              </>
            ) : (
              <>
                <Icon name="info" size={13} /> Add a provider to continue
              </>
            )}
          </div>
        </button>
      </div>

      {engine === 'opencode' ? (
        <Card className="welcomeConfig">
          <div className="cfgHead">
            <span className="cfgIcon">
              <Icon name="sparkle" size={16} />
            </span>
            <div>
              <strong>Choose a free OpenCode model</strong>
              <span>You can change it any time in Settings → OpenCode.</span>
            </div>
          </div>
          <select
            className="select"
            value={s.opencodeModel}
            disabled={oc.checking}
            onChange={(e) => void patch({ opencodeModel: e.target.value })}
          >
            {ocModels.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
          <div className="cfgNote">
            {oc.checking ? (
              'Checking your OpenCode install…'
            ) : oc.installed ? (
              <>
                OpenCode {oc.version} is ready{oc.path ? (
                  <>
                    {' '}
                    at <code>{oc.path}</code>
                  </>
                ) : null}
                .
              </>
            ) : (
              <>
                OpenCode wasn't found. Install it with <code>npm i -g opencode-ai</code>, then{' '}
                <button type="button" className="linkBtn" onClick={() => go('opencode')}>
                  open OpenCode settings
                </button>
                .
              </>
            )}
          </div>
        </Card>
      ) : (
        <QuickConnect app={app} notify={notify} go={go} />
      )}

      <div className="welcomeFoot">
        <button type="button" className="btn btnAccent btnLg" disabled={busy} onClick={() => void start()}>
          Get started <Icon name="arrowRight" size={16} />
        </button>
        <span className="welcomeFootHint">
          {engine === 'opencode'
            ? oc.installed
              ? 'Ready to go — OpenSee will use OpenCode.'
              : 'You can finish OpenCode setup later in Settings → OpenCode.'
            : app.activeProviderReady
              ? 'Ready to go — OpenSee will use your provider.'
              : 'You can finish provider setup later in Settings → Models & Providers.'}
        </span>
      </div>
    </div>
  );
}

function QuickConnect({
  app,
  notify,
  go,
}: {
  app: AppState;
  notify: SectionProps['notify'];
  go: SectionProps['go'];
}) {
  const presets = PROVIDER_PRESETS.filter((p) => p.id !== 'custom');
  const initial = app.providers.find((p) => p.id === app.settings.providerId);
  const [presetId, setPresetId] = useState(initial?.preset || presets[0].id);
  const preset = presets.find((p) => p.id === presetId) || presets[0];
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState(preset.baseUrl);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    const p = presets.find((x) => x.id === presetId) || presets[0];
    setBaseUrl(p.baseUrl);
    setResult(null);
  }, [presetId]);

  const existing = app.providers.find((p) => p.preset === preset.id);
  const activeProvider = app.providers.find((p) => p.id === app.settings.providerId);
  const isReady = app.activeProviderReady;

  const connect = async () => {
    if (busy) return;
    if (!baseUrl.trim()) {
      setResult({ ok: false, text: 'Enter the provider base URL.' });
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      const res = await window.openSee.saveProvider({
        ...(existing ? { id: existing.id } : {}),
        label: preset.label,
        kind: preset.kind,
        baseUrl: baseUrl.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        preset: preset.id,
      });
      if (!res.ok) {
        setResult({ ok: false, text: res.error || 'Could not save the provider.' });
        return;
      }
      const models = res.models || [];
      const model = models[0] || (existing ? app.settings.model : '') || preset.sampleModels[0] || '';
      await window.openSee.updateSettings({
        engine: 'direct',
        providerId: res.providerId || existing?.id || '',
        ...(model ? { model } : {}),
      });
      setApiKey('');
      setResult({
        ok: true,
        text:
          res.warning ||
          `Connected — ${models.length ? `${models.length} models found` : 'saved'}.${model ? ` Using ${model}.` : ''}`,
      });
      notify(`${preset.label} saved.`);
    } catch (e) {
      setResult({ ok: false, text: (e as Error)?.message || String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="welcomeConfig">
      <div className="cfgHead">
        <span className="cfgIcon">
          <Icon name="power" size={16} />
        </span>
        <div>
          <strong>Connect a provider</strong>
          <span>
            {isReady && activeProvider
              ? `Active: ${activeProvider.label}${app.settings.model ? ` · ${app.settings.model}` : ''}`
              : 'Keys are encrypted with Windows DPAPI and stored only on this PC.'}
          </span>
        </div>
      </div>

      {app.providers.length ? (
        <div className="quickSaved">
          <span className="quickSavedLabel">Saved</span>
          {app.providers.map((p) => (
            <button
              key={p.id}
              type="button"
              className={cls('chip', p.id === app.settings.providerId && 'chipOn')}
              onClick={() =>
                void window.openSee.updateSettings({
                  providerId: p.id,
                  model: p.id === app.settings.providerId ? app.settings.model : p.models[0] || '',
                })
              }
            >
              {p.id === app.settings.providerId ? <Icon name="check" size={12} /> : null}
              {p.label}
            </button>
          ))}
        </div>
      ) : null}

      <div className="quickGrid">
        <label className="field">
          <span>Provider</span>
          <select className="select" value={presetId} onChange={(e) => setPresetId(e.target.value)}>
            {presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label} — {p.hint}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>API key {preset.needsKey ? '' : '(optional)'}</span>
          <input
            className="input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={
              existing?.hasKey
                ? `Saved ${existing.keyHint || '••••'} — leave empty to keep`
                : preset.needsKey
                  ? 'Paste your API key'
                  : 'Not needed for local models'
            }
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
          />
        </label>
      </div>
      <div className="quickRow">
        <button type="button" className="btn btnAccent" disabled={busy} onClick={() => void connect()}>
          {busy ? <Spinner size={14} /> : <Icon name="power" size={14} />}
          {existing ? 'Update connection' : 'Connect'}
        </button>
        <button type="button" className="linkBtn" onClick={() => go('models')}>
          More providers & advanced options →
        </button>
      </div>
      {result ? (
        <div className={cls('inlineResult', result.ok ? 'ok' : 'bad')}>
          <Icon name={result.ok ? 'check' : 'alert'} size={14} />
          <span>{result.text}</span>
        </div>
      ) : null}
    </Card>
  );
}

// ---------------------------------------------------------------- General

function GeneralSection({ app, patch }: SectionProps) {
  const s = app.settings;
  return (
    <div className="sec">
      <SectionHead icon="settings2" title="General" sub="How OpenSee behaves day to day." />

      <Card>
        <Row
          icon={s.theme === 'dark' ? 'moon' : 'sun'}
          title="Appearance"
          hint="Switch between the light and dark look. The overlay changes instantly."
        >
          <Segmented
            value={s.theme}
            options={[
              { value: 'light', label: 'Light', icon: 'sun' },
              { value: 'dark', label: 'Dark', icon: 'moon' },
            ]}
            onChange={(v) => void patch({ theme: v as Settings['theme'] })}
          />
        </Row>
        <div className="divider" />
        <Row icon="mouse" title="Default mode" hint={MODE_HINTS[s.defaultMode]} align="start">
          <Segmented
            value={s.defaultMode}
            options={[
              { value: 'act', label: 'Act', icon: 'mouse' },
              { value: 'dry', label: 'Dry run', icon: 'eye' },
              { value: 'guide', label: 'Guide', icon: 'scan' },
            ]}
            onChange={(v) => void patch({ defaultMode: v as Mode })}
          />
        </Row>
        <div className="divider" />
        <Row
          icon="chevronUp"
          title="Auto-collapse when finished"
          hint="Fold the panel back into the pill 15 seconds after a task ends. Active runs always stay open."
        >
          <Toggle
            checked={s.autoCollapse}
            onChange={(v) => void patch({ autoCollapse: v })}
            ariaLabel="Auto-collapse when finished"
          />
        </Row>
        <div className="divider" />
        <Row
          icon="power"
          title="Fast path for simple tasks"
          hint="Open an app, type text or press keys locally without an AI call. Multi-step tasks still use the AI."
        >
          <Toggle
            checked={s.fastPath}
            onChange={(v) => void patch({ fastPath: v })}
            ariaLabel="Fast path for simple tasks"
          />
        </Row>
        <div className="divider" />
        <Row
          icon="userCheck"
          title="Hands-off protection"
          hint="Automatically pause if you move the mouse or type while OpenSee is working. Resume whenever you like."
        >
          <Toggle
            checked={s.handsOff}
            onChange={(v) => void patch({ handsOff: v })}
            ariaLabel="Hands-off protection"
          />
        </Row>
        <div className="divider" />
        <Row icon="power" title="Launch at sign-in" hint="Start OpenSee quietly in the tray when you sign in to Windows.">
          <Toggle
            checked={s.launchAtLogin}
            onChange={(v) => void patch({ launchAtLogin: v })}
            ariaLabel="Launch at sign-in"
          />
        </Row>
      </Card>

      <h2 className="subHead">Modes</h2>
      <div className="modeCards">
        {(['act', 'dry', 'guide'] as Mode[]).map((m) => (
          <button
            key={m}
            type="button"
            className={cls('modeCard', s.defaultMode === m && 'on')}
            onClick={() => void patch({ defaultMode: m })}
          >
            <span className="modeCardTop">
              <span className="modeCardIcon">
                <Icon name={m === 'act' ? 'mouse' : m === 'dry' ? 'eye' : 'scan'} size={16} />
              </span>
              <strong>{MODE_LABELS[m]}</strong>
            </span>
            <span className="modeCardText">{MODE_HINTS[m]}</span>
          </button>
        ))}
      </div>

      <h2 className="subHead">Shortcuts & tray</h2>
      <Card>
        <Row
          icon="keyboardRect"
          title={
            <span className="keyCombo">
              <Kbd>Ctrl</Kbd>
              <span>+</span>
              <Kbd>Shift</Kbd>
              <span>+</span>
              <Kbd>Space</Kbd>
            </span>
          }
          hint="Show or hide OpenSee from anywhere — even while another app is focused."
        />
        <div className="divider" />
        <Row
          icon="mic"
          title="Voice command shortcut"
          hint="Press this shortcut in any app to start or stop voice listening. Ctrl+Alt+V is the default."
        >
          <select
            className="select"
            value={s.voiceHotkey}
            onChange={(e) => void patch({ voiceHotkey: e.target.value })}
            aria-label="Voice command shortcut"
          >
            {VOICE_HOTKEY_OPTIONS.map((o) => (
              <option key={o} value={o}>
                {o === 'Off' ? 'Off' : o}
              </option>
            ))}
          </select>
        </Row>
        <div className="divider" />
        <Row
          icon="stopCircle"
          title={
            <span className="keyCombo">
              <Kbd>Esc</Kbd>
              <Kbd>Esc</Kbd>
            </span>
          }
          hint="Stop an active task instantly, or collapse the panel when OpenSee is idle."
        />
        <div className="divider" />
        <Row icon="circleDot" title="Tray icon" hint="Click the tray icon to toggle OpenSee. Right-click for pause, resume, stop and settings." />
        <div className="divider" />
        <Row icon="window" title="Settings window" hint="Double-click the tray icon to jump straight here. Closing this window leaves OpenSee running in the background." />
      </Card>
    </div>
  );
}
