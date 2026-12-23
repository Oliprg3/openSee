// Settings sections: OpenCode engine, Safety, History and About.
import { useEffect, useState } from 'react';
import type { HistoryRecord } from '../shared/types';
import { Icon, Mascot, type IconName } from './icons';
import { Badge, Card, EmptyState, Kbd, Row, SectionHead, Spinner, Toggle, type SectionProps, type Tone } from './ui';
import { ENGINE_LABELS, MODE_LABELS, cls, formatDuration, formatTime, timeAgo } from './util';

// ---------------------------------------------------------------- OpenCode

export function OpenCodeSection({ app, patch, notify, go }: SectionProps) {
  const s = app.settings;
  const oc = app.opencode;
  const integ = app.integration;
  const [refreshing, setRefreshing] = useState(false);
  const [pathDraft, setPathDraft] = useState(s.opencodePath);
  const [savingPath, setSavingPath] = useState(false);
  const [integBusy, setIntegBusy] = useState(false);
  const [showModels, setShowModels] = useState(false);

  useEffect(() => {
    setPathDraft(s.opencodePath);
  }, [s.opencodePath]);

  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const st = await window.openSee.refreshOpencode();
      if (st.installed) notify(`OpenCode ${st.version} detected at ${st.path || 'opencode'}.`);
      else notify('OpenCode was not found. Check the path or install it with npm i -g opencode-ai.', 'warn');
    } catch (e) {
      notify((e as Error)?.message || 'Could not check OpenCode.', 'bad');
    } finally {
      setRefreshing(false);
    }
  };

  const savePath = async (value: string) => {
    if (savingPath) return;
    const next = value.trim();
    if (next === s.opencodePath) return;
    setSavingPath(true);
    try {
      await patch({ opencodePath: next });
      await window.openSee.refreshOpencode();
      notify(next ? 'Saved OpenCode path and re-checked.' : 'Cleared the path override — auto-detecting OpenCode.');
    } catch (e) {
      notify((e as Error)?.message || 'Could not save the path.', 'bad');
    } finally {
      setSavingPath(false);
    }
  };

  const toggleIntegration = async (connect: boolean) => {
    if (integBusy) return;
    setIntegBusy(true);
    try {
      const res = connect ? await window.openSee.connectIntegration() : await window.openSee.disconnectIntegration();
      if (res.ok) {
        notify(
          connect
            ? "Connected — your OpenCode sessions can now use openSee's desktop tools."
            : 'Disconnected the openSee entry from your OpenCode config.',
        );
      } else {
        notify(res.integration.error || 'Could not update the OpenCode config.', 'bad');
      }
    } catch (e) {
      notify((e as Error)?.message || String(e), 'bad');
    } finally {
      setIntegBusy(false);
    }
  };

  const ocModels = Array.from(new Set([s.opencodeModel, ...oc.models].filter(Boolean)));

  return (
    <div className="sec">
      <SectionHead
        icon="window"
        title="OpenCode"
        sub="openSee can hand tasks to the OpenCode CLI installed on this PC — including its free vision models."
      />

      <Card className={cls('ocStatusCard', oc.installed && 'ok')}>
        <div className="ocStatusTop">
          <span className={cls('ocStatusDot', oc.installed ? 'ok' : oc.checking ? 'checking' : 'bad')}>
            {oc.checking ? <Spinner size={16} /> : <Icon name={oc.installed ? 'check' : 'alert'} size={16} />}
          </span>
          <div className="ocStatusText">
            <strong>
              {oc.checking
                ? 'Checking OpenCode…'
                : oc.installed
                  ? `OpenCode ${oc.version || ''} is installed`
                  : 'OpenCode was not found'}
            </strong>
            <span>
              {oc.checking
                ? 'Looking for opencode on your PATH and asking it for its version and models.'
                : oc.installed
                  ? 'openSee runs each task in its own private workspace with an isolated agent config.'
                  : 'Install it below, or set a custom path if it lives somewhere unusual.'}
            </span>
          </div>
          <button type="button" className="btn btnSm" disabled={refreshing} onClick={() => void refresh()}>
            {refreshing ? <Spinner size={13} /> : <Icon name="refresh" size={13} />} Refresh
          </button>
        </div>
        {oc.installed ? (
          <div className="ocGrid">
            <div className="ocFact">
              <span>Version</span>
              <code>{oc.version || 'unknown'}</code>
            </div>
            <div className="ocFact">
              <span>Executable</span>
              <code title={oc.path}>{oc.path || 'opencode'}</code>
            </div>
            <div className="ocFact">
              <span>Models discovered</span>
              <code>{oc.models.length}</code>
            </div>
          </div>
        ) : null}
        {oc.error && !oc.checking ? (
          <div className="inlineResult bad">
            <Icon name="alert" size={14} />
            <span>{oc.error}</span>
          </div>
        ) : null}
      </Card>

      {!oc.installed && !oc.checking ? (
        <Card className="installCard">
          <div className="installHead">
            <span className="cfgIcon">
              <Icon name="arrowDown" size={16} />
            </span>
            <div>
              <strong>Install OpenCode</strong>
              <span>OpenCode is a free CLI. It ships native Windows binaries.</span>
            </div>
          </div>
          <ol className="installSteps">
            <li>
              <span className="stepNum">1</span>
              <div>
                Install <strong>Node.js</strong> (LTS) if you don't have it yet.
              </div>
            </li>
            <li>
              <span className="stepNum">2</span>
              <div>
                Run this in PowerShell or a terminal:
                <code className="codeBlock">npm i -g opencode-ai</code>
              </div>
            </li>
            <li>
              <span className="stepNum">3</span>
              <div>
                Make sure the npm global folder is on your PATH (for example <code>%APPDATA%\npm</code>), then press{' '}
                <strong>Refresh</strong>.
              </div>
            </li>
          </ol>
          <div className="formActions">
            <button type="button" className="btn btnAccent" disabled={refreshing} onClick={() => void refresh()}>
              {refreshing ? <Spinner size={14} /> : <Icon name="refresh" size={14} />} I installed it — refresh
            </button>
            <button
              type="button"
              className="btn btnGhost"
              onClick={() => window.openSee.openExternal('https://opencode.ai/docs/')}
            >
              OpenCode docs <Icon name="external" size={13} />
            </button>
          </div>
        </Card>
      ) : null}

      <h2 className="subHead">Model</h2>
      <Card className="padCard">
        <label className="field">
          <span>Default OpenCode model</span>
          <select
            className="select"
            value={s.opencodeModel}
            onChange={(e) => {
              void patch({ opencodeModel: e.target.value });
              notify('OpenCode model updated.');
            }}
          >
            {ocModels.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
        <div className="hintLine">
          <Icon name="info" size={13} />
          <span>
            Pick a model with vision so openSee can see your screen. Models ending in <code>-free</code> work without
            any API key or sign-in. The list is filled from <code>opencode models</code> plus known free vision
            models.
          </span>
        </div>
        {oc.models.length ? (
          <>
            <button type="button" className="linkBtn" onClick={() => setShowModels((v) => !v)}>
              {showModels ? 'Hide' : 'Show'} all {oc.models.length} available models
            </button>
            {showModels ? (
              <div className="ocModelList">
                {oc.models.map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={cls('chip', m === s.opencodeModel && 'chipOn')}
                    onClick={() => void patch({ opencodeModel: m })}
                  >
                    {m === s.opencodeModel ? <Icon name="check" size={12} /> : null}
                    {m}
                  </button>
                ))}
              </div>
            ) : null}
          </>
        ) : null}
      </Card>

      <h2 className="subHead">Location</h2>
      <Card className="padCard">
        <label className="field">
          <span>Custom OpenCode path (optional)</span>
          <div className="inputRow">
            <input
              className="input mono fieldGrow"
              value={pathDraft}
              spellCheck={false}
              autoComplete="off"
              placeholder={oc.path || 'Auto-detect from PATH (leave empty)'}
              onChange={(e) => setPathDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void savePath(pathDraft);
                }
              }}
            />
            <button
              type="button"
              className="btn btnAccent"
              disabled={savingPath || pathDraft.trim() === s.opencodePath}
              onClick={() => void savePath(pathDraft)}
            >
              {savingPath ? <Spinner size={14} /> : <Icon name="check" size={14} />} Save
            </button>
            {s.opencodePath ? (
              <button type="button" className="btn btnGhost" disabled={savingPath} onClick={() => void savePath('')}>
                Clear
              </button>
            ) : null}
          </div>
        </label>
        <div className="hintLine">
          <Icon name="info" size={13} />
          <span>
            Point this at <code>opencode.exe</code>, <code>opencode.cmd</code> or <code>opencode.ps1</code>. When left
            empty, openSee looks for <code>opencode</code> on your PATH and prefers the native executable.
          </span>
        </div>
      </Card>

      <h2 className="subHead">OpenCode integration</h2>
      <Card className={cls('integCard', integ.connected && 'ok')}>
        <div className="integTop">
          <span className="provGlyph">
            <Icon name={integ.connected ? 'shieldCheck' : 'globe'} size={18} />
          </span>
          <div className="provInfo">
            <div className="provName">
              Use openSee tools from your own OpenCode sessions{' '}
              {integ.connected ? <Badge tone="ok">Connected</Badge> : <Badge tone="muted">Not connected</Badge>}
            </div>
            <div className="provUrl">
              Adds an <code>opensee</code> MCP server to your global OpenCode config. openSee must be running when you
              use it.
            </div>
            <div className="provKey">
              <Icon name="window" size={12} /> {integ.configPath || '~/.config/opencode/opencode.json'}
            </div>
          </div>
          <div className="provActions">
            {integ.connected ? (
              <button type="button" className="btn btnSm" disabled={integBusy} onClick={() => void toggleIntegration(false)}>
                {integBusy ? <Spinner size={13} /> : <Icon name="x" size={13} />} Disconnect
              </button>
            ) : (
              <button
                type="button"
                className="btn btnAccent btnSm"
                disabled={integBusy}
                onClick={() => void toggleIntegration(true)}
              >
                {integBusy ? <Spinner size={13} /> : <Icon name="plus" size={13} />} Connect
              </button>
            )}
          </div>
        </div>
        {integ.error ? (
          <div className="inlineResult bad">
            <Icon name="alert" size={14} />
            <span>{integ.error}</span>
          </div>
        ) : null}
        <div className="hintLine">
          <Icon name="info" size={13} />
          <span>
            Tasks you start in openSee don't need this — openSee already gives each OpenCode run its own isolated
            config and agent. Connect only if you also want to call openSee from your own OpenCode sessions.
          </span>
        </div>
      </Card>

      <div className="hintLine secNote">
        <Icon name="sparkle" size={13} />
        <span>
          Using the Direct engine instead?{' '}
          <button type="button" className="linkBtn" onClick={() => go('models')}>
            Connect an API provider →
          </button>
        </span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Safety

export function SafetySection({ app, patch }: SectionProps) {
  const s = app.settings;
  const [steps, setSteps] = useState(s.maxSteps);

  useEffect(() => {
    setSteps(s.maxSteps);
  }, [s.maxSteps]);

  const commitSteps = () => {
    if (steps !== s.maxSteps) void patch({ maxSteps: steps });
  };

  return (
    <div className="sec">
      <SectionHead icon="shield" title="Safety" sub="You are always in control of what openSee is allowed to do." />

      <Card>
        <Row
          icon="shield"
          title="Ask before risky actions"
          hint="Pause and ask for approval before clicks or key presses that look consequential — words like delete, send, submit, pay, buy, publish, shutdown and similar."
          align="start"
        >
          <Toggle checked={s.confirmRisky} onChange={(v) => void patch({ confirmRisky: v })} ariaLabel="Ask before risky actions" />
        </Row>
        <div className="divider" />
        <Row
          icon="lock"
          title="Approve every action"
          hint="Ask before each click, drag, scroll, typed text or key press. Maximum control — best when you want to watch every move."
          align="start"
        >
          <Toggle checked={s.confirmAll} onChange={(v) => void patch({ confirmAll: v })} ariaLabel="Approve every action" />
        </Row>
        <div className="divider" />
        <Row
          icon="userCheck"
          title="Hands-off protection"
          hint="Pause automatically when you move the mouse or type while openSee is working. You never have to fight it for the keyboard."
          align="start"
        >
          <Toggle checked={s.handsOff} onChange={(v) => void patch({ handsOff: v })} ariaLabel="Hands-off protection" />
        </Row>
        <div className="divider" />
        <Row
          icon="scan"
          title={
            <span className="stepsLabel">
              Step budget per task <Badge tone="accent">{steps} steps</Badge>
            </span>
          }
          hint="How many model steps a single task may take with the Direct engine before openSee stops and asks. OpenCode manages its own steps."
          align="start"
        >
          <div className="rangeWrap">
            <input
              className="range"
              type="range"
              min={5}
              max={80}
              step={5}
              value={steps}
              aria-label="Max steps per task"
              onChange={(e) => setSteps(Number(e.target.value))}
              onMouseUp={commitSteps}
              onTouchEnd={commitSteps}
              onKeyUp={commitSteps}
              onBlur={commitSteps}
            />
          </div>
        </Row>
      </Card>

      <h2 className="subHead">What counts as risky?</h2>
      <div className="modeCards">
        <div className="modeCard static">
          <span className="modeCardTop">
            <span className="modeCardIcon">
              <Icon name="mouse" size={16} />
            </span>
            <strong>Clicking</strong>
          </span>
          <span className="modeCardText">
            Elements whose label or accessibility name contain words like <em>Send, Delete, Submit, Pay, Buy, Publish,
            Log out, Allow, Confirm, Reset</em>.
          </span>
        </div>
        <div className="modeCard static">
          <span className="modeCardTop">
            <span className="modeCardIcon">
              <Icon name="keyboardRect" size={16} />
            </span>
            <strong>Pressing keys</strong>
          </span>
          <span className="modeCardText">
            Shortcuts such as <Kbd>Alt</Kbd>+<Kbd>F4</Kbd> or <Kbd>Shift</Kbd>+<Kbd>Delete</Kbd>, or Enter / Delete /
            Backspace while focused on something that looks consequential.
          </span>
        </div>
        <div className="modeCard static">
          <span className="modeCardTop">
            <span className="modeCardIcon">
              <Icon name="shieldCheck" size={16} />
            </span>
            <strong>Your decision</strong>
          </span>
          <span className="modeCardText">
            <strong>Allow once</strong> approves just that action. <strong>Allow for this run</strong> approves repeats
            for the rest of the task. <strong>Deny</strong> skips it — openSee won't retry a denied action.
          </span>
        </div>
      </div>

      <div className="hintLine secNote">
        <Icon name="info" size={13} />
        <span>
          openSee never types passwords, API keys or card numbers unless you explicitly gave them for the task. In
          Guide and Dry run modes nothing is ever clicked or typed.
        </span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- History

const STATUS_TONE: Record<HistoryRecord['status'], Tone> = {
  done: 'ok',
  blocked: 'warn',
  failed: 'bad',
  stopped: 'muted',
  error: 'bad',
};

const STATUS_LABEL: Record<HistoryRecord['status'], string> = {
  done: 'Done',
  blocked: 'Needs input',
  failed: 'Failed',
  stopped: 'Stopped',
  error: 'Error',
};

export function HistorySection({ app, notify }: SectionProps) {
  const [confirmClear, setConfirmClear] = useState(false);
  const history = app.history;

  const clear = async () => {
    try {
      await window.openSee.clearHistory();
      setConfirmClear(false);
      notify('History cleared.');
    } catch (e) {
      notify((e as Error)?.message || 'Could not clear history.', 'bad');
    }
  };

  return (
    <div className="sec">
      <div className="secHeadRow">
        <SectionHead icon="clock" title="History" sub="The last 100 tasks openSee ran on this computer." />
        {history.length ? (
          confirmClear ? (
            <div className="clearConfirm">
              <button type="button" className="btn btnDanger btnSm" onClick={() => void clear()}>
                <Icon name="trash" size={13} /> Confirm clear
              </button>
              <button type="button" className="btn btnGhost btnSm" onClick={() => setConfirmClear(false)}>
                Cancel
              </button>
            </div>
          ) : (
            <button type="button" className="btn btnSm" onClick={() => setConfirmClear(true)}>
              <Icon name="trash" size={13} /> Clear history
            </button>
          )
        ) : null}
      </div>

      {history.length === 0 ? (
        <Card>
          <EmptyState
            icon="clock"
            title="No runs yet"
            text="Tasks you start from the overlay will show up here with their mode, engine, duration and result."
          />
        </Card>
      ) : (
        <div className="histList">
          {history.map((h) => (
            <div key={h.id} className="histItem">
              <div className="histBody">
                <div className="histTop">
                  <span className="histTask">{h.task}</span>
                  <Badge tone={STATUS_TONE[h.status]}>{STATUS_LABEL[h.status]}</Badge>
                </div>
                {h.summary ? <div className="histSummary">{h.summary}</div> : null}
                <div className="histMeta">
                  <span className="histMode">{MODE_LABELS[h.mode]}</span>
                  <span>{ENGINE_LABELS[h.engine]}</span>
                  <span className="histModel">{h.model || 'model'}</span>
                  <span>{h.steps} step{h.steps === 1 ? '' : 's'}</span>
                  <span>{formatDuration(Math.max(0, h.endedAt - h.startedAt))}</span>
                  <span title={`${formatTime(h.startedAt)}`}>{timeAgo(h.startedAt)}</span>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- About

const FEATURES: Array<{ icon: IconName; title: string; text: string }> = [
  { icon: 'sparkle', title: 'Free & fast', text: 'No subscription. A tiny always-ready pill that expands only when you need it.' },
  { icon: 'mouse', title: 'Actually uses your PC', text: 'Sees the screen, clicks, drags, scrolls, types and presses keys like a person would.' },
  { icon: 'shieldCheck', title: 'You stay in control', text: 'Pause, stop, approve risky steps, or let hands-off protection step aside when you take over.' },
  { icon: 'eye', title: 'Three modes', text: 'Act for full autonomy, Dry run to see the plan without touching anything, Guide to be shown where to click.' },
  { icon: 'globe', title: 'Any provider', text: 'OpenCode with free models, or OpenRouter, OpenAI, Anthropic, Gemini, Groq, DeepSeek, xAI, Mistral, Ollama and more.' },
  { icon: 'lock', title: 'Local & private', text: 'Settings, history and encrypted API keys stay on this PC in %APPDATA%\\openSee.' },
];

export function AboutSection({ app, patch, go }: SectionProps) {
  return (
    <div className="sec about">
      <div className="aboutHero">
        <div className="aboutMascot">
          <Mascot size={46} />
        </div>
        <h1>
          openSee <span className="aboutVer">v{app.version}</span>
        </h1>
        <p className="aboutTag">See it. Say it. Done.</p>
        <p className="aboutLead">
          A free, fast, minimalist desktop agent overlay for Windows. Press a hotkey, say what you want, and watch it
          happen — with an easy way to pause, approve or stop at any moment.
        </p>
        <div className="aboutBadges">
          <Badge tone="accent">Free</Badge>
          <Badge tone="ok">Local-first</Badge>
          <Badge tone="muted">Multi-provider</Badge>
          <Badge tone="muted">Windows · Electron</Badge>
        </div>
      </div>

      <div className="featureGrid">
        {FEATURES.map((f) => (
          <div key={f.title} className="featureCard">
            <span className="featureIcon">
              <Icon name={f.icon} size={17} />
            </span>
            <div>
              <strong>{f.title}</strong>
              <span>{f.text}</span>
            </div>
          </div>
        ))}
      </div>

      <Card className="aboutCard">
        <div className="aboutRow">
          <span className="aboutRowLabel">Engines</span>
          <span>
            <strong>OpenCode</strong> (local CLI, free models) and <strong>Direct API</strong> (OpenAI-compatible +
            Anthropic Messages). Switch any time in Models &amp; Providers.
          </span>
        </div>
        <div className="divider" />
        <div className="aboutRow">
          <span className="aboutRowLabel">Your data</span>
          <span>
            Everything is stored locally in <code>%APPDATA%\openSee</code> — settings, providers, history and a private
            workspace. API keys are encrypted with Windows DPAPI (Electron safeStorage); with encryption unavailable
            they fall back to plain local storage. Keys are only sent to the provider you configured.
          </span>
        </div>
        <div className="divider" />
        <div className="aboutRow">
          <span className="aboutRowLabel">OpenCode</span>
          <span>
            openSee drives your locally installed <code>opencode</code> CLI and writes an isolated agent config per
            run. Install or learn more at{' '}
            <button
              type="button"
              className="linkBtn"
              onClick={() => window.openSee.openExternal('https://opencode.ai/docs/')}
            >
              opencode.ai/docs
            </button>
            .
          </span>
        </div>
        <div className="divider" />
        <div className="aboutRow">
          <span className="aboutRowLabel">Disclaimer</span>
          <span>
            openSee is an independent project. <strong>Not affiliated with OpenAI, OpenCode, or any AI provider.</strong>{' '}
            Product names are used only to describe compatibility.
          </span>
        </div>
      </Card>

      <div className="aboutActions">
        <button
          type="button"
          className="btn"
          onClick={() => {
            void patch({ onboarded: false });
            go('welcome');
          }}
        >
          <Icon name="sparkle" size={14} /> Show welcome screen again
        </button>
        <button
          type="button"
          className="btn btnGhost"
          onClick={() => window.openSee.openExternal('https://openrouter.ai/keys')}
        >
          Get an OpenRouter key <Icon name="external" size={13} />
        </button>
      </div>
    </div>
  );
}
