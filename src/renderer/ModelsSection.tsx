// Settings → Models & Providers: task engine choice, OpenCode model shortcut, provider cards
// (activate, refresh models, model picker, edit, delete) and the add/edit provider form.
import { useEffect, useState } from 'react';
import { PROVIDER_PRESETS, pickPreferredModel, presetById } from '../shared/providers';
import type { EngineKind, ProviderKind, PublicProvider } from '../shared/types';
import { Icon } from './icons';
import { Badge, Card, Row, SectionHead, Segmented, Spinner, Toggle, type SectionProps } from './ui';
import { cls } from './util';

interface FormSeed {
  key: string;
  id?: string;
}

export function ModelsSection({ app, patch, notify, go }: SectionProps) {
  const s = app.settings;
  const [form, setForm] = useState<FormSeed | null>(null);
  const [refreshingOc, setRefreshingOc] = useState(false);
  const oc = app.opencode;

  const refreshOc = async () => {
    if (refreshingOc) return;
    setRefreshingOc(true);
    try {
      const st = await window.openSee.refreshOpencode();
      if (st.installed) notify(`OpenCode ${st.version} detected.`);
      else notify('OpenCode was not found on this PC.', 'warn');
    } catch (e) {
      notify((e as Error)?.message || 'Could not check OpenCode.', 'bad');
    } finally {
      setRefreshingOc(false);
    }
  };

  const ocModels = Array.from(new Set([s.opencodeModel, ...oc.models].filter(Boolean)));
  const local = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|$)/i;

  return (
    <div className="sec">
      <SectionHead icon="globe" title="Models & Providers" sub="Pick the engine that runs your tasks and connect the models you want to use." />

      <Card className="enginePick">
        <Row
          icon="sparkle"
          title="Task engine"
          hint="OpenCode uses your local install and its free models. Direct API talks straight to the provider you choose."
          align="start"
        >
          <Segmented
            value={s.engine}
            options={[
              { value: 'opencode', label: 'OpenCode', icon: 'window' },
              { value: 'direct', label: 'Direct API', icon: 'globe' },
            ]}
            onChange={(v) => void patch({ engine: v as EngineKind })}
          />
        </Row>
      </Card>

      <h2 className="subHead">OpenCode engine</h2>
      <Card className={cls('ocMini', s.engine === 'opencode' && 'provActive')}>
        <div className="ocMiniTop">
          <span className="provGlyph">
            <Icon name="window" size={18} />
          </span>
          <div className="provInfo">
            <div className="provName">
              OpenCode{' '}
              {oc.installed ? <Badge tone="ok">Installed {oc.version}</Badge> : <Badge tone="warn">{oc.checking ? 'Checking…' : 'Not found'}</Badge>}
            </div>
            <div className="provUrl">{oc.installed ? oc.path || 'opencode' : 'Install with: npm i -g opencode-ai'}</div>
          </div>
          <div className="provActions">
            <button type="button" className="btn btnSm" disabled={refreshingOc} onClick={() => void refreshOc()}>
              {refreshingOc ? <Spinner size={13} /> : <Icon name="refresh" size={13} />} Refresh
            </button>
            <button type="button" className="btn btnSm" onClick={() => go('opencode')}>
              Details <Icon name="arrowRight" size={13} />
            </button>
          </div>
        </div>
        <label className="field ocMiniModel">
          <span>OpenCode model</span>
          <select
            className="select"
            value={s.opencodeModel}
            onChange={(e) => void patch({ opencodeModel: e.target.value })}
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
            {s.engine === 'opencode'
              ? 'OpenCode is your active engine. Free vision models work without any API key.'
              : 'You are using the Direct engine right now — this model is used when you switch back to OpenCode.'}
          </span>
        </div>
      </Card>

      <div className="subHeadRow">
        <div>
          <h2 className="subHead">Direct API providers</h2>
          <p className="subHeadSub">
            Used when the task engine is Direct API. Works with OpenAI, OpenRouter, Anthropic, Gemini, Groq, DeepSeek,
            xAI, Mistral, Ollama, LM Studio and any OpenAI-compatible endpoint.
          </p>
        </div>
        <button
          type="button"
          className="btn btnAccent btnSm"
          onClick={() => setForm({ key: `new-${Date.now()}` })}
        >
          <Icon name="plus" size={14} /> Add provider
        </button>
      </div>

      {form ? (
        <ProviderForm
          key={form.key}
          app={app}
          patch={patch}
          notify={notify}
          editId={form.id}
          onClose={() => setForm(null)}
        />
      ) : null}

      {app.providers.length === 0 && !form ? (
        <Card className="providerEmpty">
          <span className="emptyIcon">
            <Icon name="globe" size={22} />
          </span>
          <div className="providerEmptyTitle">No providers connected yet</div>
          <div className="providerEmptyText">
            Add OpenRouter for one key and hundreds of models, use your own OpenAI or Anthropic key, or point openSee
            at a local Ollama / LM Studio server. You can also just use the OpenCode engine with free models.
          </div>
          <button type="button" className="btn btnAccent" onClick={() => setForm({ key: `new-${Date.now()}` })}>
            <Icon name="plus" size={14} /> Add your first provider
          </button>
        </Card>
      ) : null}

      <div className="provList">
        {app.providers.map((p) => (
          <ProviderCard
            key={p.id}
            provider={p}
            active={s.providerId === p.id}
            engineDirect={s.engine === 'direct'}
            app={app}
            patch={patch}
            notify={notify}
            onEdit={() => setForm({ key: `edit-${p.id}-${Date.now()}`, id: p.id })}
            local={local}
          />
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- provider card

function ProviderCard({
  provider: p,
  active,
  engineDirect,
  app,
  patch,
  notify,
  onEdit,
  local,
}: {
  provider: PublicProvider;
  active: boolean;
  engineDirect: boolean;
  app: SectionProps['app'];
  patch: SectionProps['patch'];
  notify: SectionProps['notify'];
  onEdit: () => void;
  local: RegExp;
}) {
  const [refreshing, setRefreshing] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const isLocal = local.test(p.baseUrl);
  const keyOk = p.hasKey || isLocal;

  const activate = async () => {
    try {
      await patch({ providerId: p.id, model: pickPreferredModel(p.preset, p.models) });
      notify(`${p.label} is now the active provider.`);
    } catch {
      /* patch reports errors via toast */
    }
  };

  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setMsg(null);
    try {
      const res = await window.openSee.refreshModels(p.id);
      if (res.ok) {
        if (res.models.length) {
          setMsg({ ok: true, text: `Found ${res.models.length} models.` });
          notify(`${p.label}: ${res.models.length} models available.`);
          if (active && !app.settings.model) {
            const preferred = pickPreferredModel(p.preset, res.models);
            if (preferred) await patch({ model: preferred });
          }
        } else {
          setMsg({ ok: false, text: 'The endpoint connected but listed no models. Type the model ID manually below.' });
        }
      } else {
        setMsg({ ok: false, text: res.error || 'Could not list models.' });
      }
    } catch (e) {
      setMsg({ ok: false, text: (e as Error)?.message || String(e) });
    } finally {
      setRefreshing(false);
    }
  };

  const remove = async () => {
    try {
      await window.openSee.removeProvider(p.id);
      notify(`${p.label} removed.`);
    } catch (e) {
      notify((e as Error)?.message || 'Could not remove the provider.', 'bad');
    }
  };

  return (
    <Card className={cls('provCard', active && 'provActive')}>
      <div className="provTop">
        <span className="provGlyph">
          <Icon name={p.kind === 'anthropic' ? 'sparkle' : 'globe'} size={18} />
        </span>
        <div className="provInfo">
          <div className="provName">
            {p.label}{' '}
            {active ? (
              <Badge tone={engineDirect ? 'accent' : 'muted'}>
                {engineDirect ? 'Active' : 'Selected · not used'}
              </Badge>
            ) : null}{' '}
            <Badge tone="muted">{p.kind === 'anthropic' ? 'Anthropic API' : 'OpenAI-compatible'}</Badge>
          </div>
          <div className="provUrl" title={p.baseUrl}>
            {p.baseUrl}
          </div>
          <div className={cls('provKey', !keyOk && 'warn')}>
            {p.hasKey ? (
              <>
                <Icon name="lock" size={12} /> API key saved {p.keyHint || ''}
              </>
            ) : isLocal ? (
              <>
                <Icon name="check" size={12} /> Local endpoint — no key required
              </>
            ) : (
              <>
                <Icon name="alert" size={12} /> No API key saved — edit to add one
              </>
            )}
          </div>
        </div>
        <div className="provActions">
          {!active ? (
            <button type="button" className="btn btnAccent btnSm" onClick={() => void activate()}>
              Use
            </button>
          ) : null}
          <button type="button" className="btn btnSm" disabled={refreshing} onClick={() => void refresh()}>
            {refreshing ? <Spinner size={13} /> : <Icon name="refresh" size={13} />} Models
          </button>
          <button type="button" className="iconBtn" title="Edit provider" onClick={onEdit}>
            <Icon name="settings2" size={15} />
          </button>
          {confirmDel ? (
            <>
              <button type="button" className="btn btnDanger btnSm" onClick={() => void remove()}>
                Delete
              </button>
              <button type="button" className="iconBtn" title="Cancel" onClick={() => setConfirmDel(false)}>
                <Icon name="x" size={14} />
              </button>
            </>
          ) : (
            <button
              type="button"
              className="iconBtn iconBtnDanger"
              title="Delete provider"
              onClick={() => {
                setConfirmDel(true);
                setTimeout(() => setConfirmDel(false), 5000);
              }}
            >
              <Icon name="trash" size={15} />
            </button>
          )}
        </div>
      </div>

      {active ? <ModelPicker provider={p} app={app} patch={patch} /> : null}

      {msg ? (
        <div className={cls('inlineResult', msg.ok ? 'ok' : 'bad')}>
          <Icon name={msg.ok ? 'check' : 'alert'} size={14} />
          <span>{msg.text}</span>
        </div>
      ) : null}
    </Card>
  );
}

function ModelPicker({
  provider,
  app,
  patch,
}: {
  provider: PublicProvider;
  app: SectionProps['app'];
  patch: SectionProps['patch'];
}) {
  const current = app.settings.model;
  const [draft, setDraft] = useState(current);
  useEffect(() => {
    setDraft(current);
  }, [current]);

  const preferred = pickPreferredModel(provider.preset, provider.models);
  const options = Array.from(new Set([...(preferred ? [preferred] : []), ...(current ? [current] : []), ...provider.models]));
  const fastModel = app.settings.fastModel || '';
  const fastOptions = Array.from(new Set([fastModel, ...options].filter(Boolean)));
  const commit = () => {
    const m = draft.trim();
    if (!m || m === current) return;
    void patch({ model: m });
  };

  return (
    <div className="modelPick">
      <div className="modelPickRow">
        <label className="field">
          <span>Model</span>
          <select
            className="select"
            value={current}
            onChange={(e) => {
              const m = e.target.value;
              setDraft(m);
              void patch({ model: m });
            }}
          >
            {options.length === 0 ? <option value="">No models listed — type one →</option> : null}
            {options.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
        <label className="field fieldGrow">
          <span>Or type a model ID</span>
          <input
            className="input"
            value={draft}
            spellCheck={false}
            autoComplete="off"
            placeholder="e.g. gpt-4o-mini"
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commit();
              }
            }}
          />
        </label>
      </div>
      <div className="modelPickRow">
        <label className="field">
          <span>Fast model (for simple tasks)</span>
          <select
            className="select"
            value={fastModel}
            onChange={(e) => void patch({ fastModel: e.target.value })}
          >
            <option value="">Off — use the main model for every task</option>
            {fastOptions.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
        <div className="field fieldGrow">
          <span>Smart routing</span>
          <div className="hintLine">
            <Toggle
              checked={app.settings.smartRouting}
              onChange={(v) => void patch({ smartRouting: v })}
              ariaLabel="Smart model routing"
            />
            <span>Use the fast model for short, simple tasks and the main model for hard ones.</span>
          </div>
        </div>
      </div>
      {provider.models.length === 0 ? (
        <div className="hintLine">
          <Icon name="info" size={13} />
          <span>
            No model list yet — press <strong>Models</strong> to refresh, or type the exact model ID your provider
            expects.
          </span>
        </div>
      ) : null}
      {provider.models.length > 0 ? (
        <div className="hintLine">
          <Icon name="info" size={13} />
          <span>
            {provider.models.length} models listed. A model needs vision (image input) to see your screen.
          </span>
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- add / edit form

function ProviderForm({
  app,
  patch,
  notify,
  editId,
  onClose,
}: {
  app: SectionProps['app'];
  patch: SectionProps['patch'];
  notify: SectionProps['notify'];
  editId?: string;
  onClose: () => void;
}) {
  const editing = editId ? app.providers.find((p) => p.id === editId) : undefined;
  const [presetId, setPresetId] = useState(() => editing?.preset || (editing ? 'custom' : 'openrouter'));
  const initialPreset = presetById(editing?.preset);
  const [label, setLabel] = useState(editing?.label || initialPreset?.label || '');
  const [kind, setKind] = useState<ProviderKind>(editing?.kind || initialPreset?.kind || 'openai');
  const [baseUrl, setBaseUrl] = useState(editing?.baseUrl || initialPreset?.baseUrl || '');
  const [apiKey, setApiKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const preset = presetById(presetId);
  const busy = testing || saving;

  const changePreset = (id: string) => {
    setPresetId(id);
    setMsg(null);
    const pr = presetById(id);
    if (!pr) return;
    if (id === 'custom') {
      if (!editing) {
        setLabel('Custom');
        setKind('openai');
        setBaseUrl('');
      }
      return;
    }
    setLabel(pr.label);
    setKind(pr.kind);
    setBaseUrl(pr.baseUrl);
  };

  const validate = (): string => {
    if (!baseUrl.trim()) return 'Enter the provider base URL.';
    if (!/^https?:\/\//i.test(baseUrl.trim())) return 'The base URL should start with http:// or https://';
    if (!label.trim() && !preset?.label) return 'Give the provider a name.';
    return '';
  };

  const test = async () => {
    const bad = validate();
    if (bad) {
      setMsg({ ok: false, text: bad });
      return;
    }
    setTesting(true);
    setMsg(null);
    try {
      const res = await window.openSee.testProvider({
        ...(editing ? { id: editing.id } : {}),
        label: label.trim() || preset?.label || 'Provider',
        kind,
        baseUrl: baseUrl.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        ...(preset ? { preset: preset.id } : {}),
      });
      if (res.ok) {
        const models = res.models || [];
        const sample = models.slice(0, 4).join(', ');
        setMsg({
          ok: true,
          text: models.length
            ? `Connected — found ${models.length} models: ${sample}${models.length > 4 ? `, +${models.length - 4} more` : ''}`
            : 'Connected, but the endpoint listed no models. You can still save it and type a model ID manually.',
        });
      } else {
        setMsg({ ok: false, text: res.error || 'Connection failed.' });
      }
    } catch (e) {
      setMsg({ ok: false, text: (e as Error)?.message || String(e) });
    } finally {
      setTesting(false);
    }
  };

  const save = async () => {
    const bad = validate();
    if (bad) {
      setMsg({ ok: false, text: bad });
      return;
    }
    setSaving(true);
    setMsg(null);
    try {
      const res = await window.openSee.saveProvider({
        ...(editing ? { id: editing.id } : {}),
        label: label.trim() || preset?.label || 'Provider',
        kind,
        baseUrl: baseUrl.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        ...(clearKey && !apiKey.trim() ? { clearKey: true } : {}),
        ...(preset ? { preset: preset.id } : {}),
      });
      if (!res.ok || !res.providerId) {
        setMsg({ ok: false, text: res.error || 'Could not save the provider.' });
        return;
      }
      const models = res.models || [];
      const wasActive = app.settings.providerId === res.providerId;
      const preferred = pickPreferredModel(preset?.id || editing?.preset, models);
      const nextModel = wasActive
        ? app.settings.model && models.includes(app.settings.model)
          ? app.settings.model
          : preferred || app.settings.model || ''
        : preferred || '';
      await patch({ providerId: res.providerId, model: nextModel });
      notify(
        res.warning ? `${label.trim() || 'Provider'} saved — ${res.warning}` : `${label.trim() || 'Provider'} saved and selected.`,
        res.warning ? 'warn' : 'ok',
      );
      onClose();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error)?.message || String(e) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="provForm">
      <div className="provFormHead">
        <div>
          <strong>{editing ? `Edit ${editing.label}` : 'Add a provider'}</strong>
          <span>{editing ? 'Update the connection details. Leave the key empty to keep the saved one.' : 'Presets fill in the endpoint for you — adjust anything you need.'}</span>
        </div>
        <button type="button" className="iconBtn" title="Close" onClick={onClose}>
          <Icon name="x" size={15} />
        </button>
      </div>

      <div className="formGrid">
        <label className="field">
          <span>Preset</span>
          <select className="select" value={presetId} onChange={(e) => changePreset(e.target.value)}>
            {PROVIDER_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label} — {p.hint}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Display name</span>
          <input
            className="input"
            value={label}
            spellCheck={false}
            autoComplete="off"
            placeholder="e.g. OpenRouter"
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>
        <label className="field fieldFull">
          <span>Base URL</span>
          <input
            className="input mono"
            value={baseUrl}
            spellCheck={false}
            autoComplete="off"
            placeholder="https://api.openai.com/v1"
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </label>
        <div className="field">
          <span>API style</span>
          <Segmented
            value={kind}
            size="sm"
            options={[
              { value: 'openai', label: 'OpenAI-compatible' },
              { value: 'anthropic', label: 'Anthropic' },
            ]}
            onChange={(v) => setKind(v as ProviderKind)}
          />
        </div>
        <label className="field fieldGrow">
          <span>API key</span>
          <input
            className="input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={
              editing?.hasKey && !clearKey
                ? `Saved ${editing.keyHint || '••••'} — leave empty to keep`
                : preset && !preset.needsKey
                  ? 'Optional for local models'
                  : 'Paste your API key'
            }
            value={apiKey}
            onChange={(e) => {
              setApiKey(e.target.value);
              if (e.target.value) setClearKey(false);
            }}
          />
        </label>
      </div>

      {editing?.hasKey ? (
        <div className="formKeyRow">
          <span>Remove the saved API key</span>
          <Toggle checked={clearKey} onChange={setClearKey} ariaLabel="Remove the saved API key" />
        </div>
      ) : null}

      {preset?.sampleModels.length ? (
        <div className="hintLine">
          <Icon name="sparkle" size={13} />
          <span>Popular models: {preset.sampleModels.join(' · ')}</span>
        </div>
      ) : null}

      {msg ? (
        <div className={cls('inlineResult', msg.ok ? 'ok' : 'bad')}>
          <Icon name={msg.ok ? 'check' : 'alert'} size={14} />
          <span>{msg.text}</span>
        </div>
      ) : null}

      <div className="formActions">
        <button type="button" className="btn" disabled={busy} onClick={() => void test()}>
          {testing ? <Spinner size={14} /> : <Icon name="power" size={14} />} Test connection
        </button>
        <button type="button" className="btn btnAccent" disabled={busy} onClick={() => void save()}>
          {saving ? <Spinner size={14} /> : <Icon name="check" size={14} />} Save provider
        </button>
        <button type="button" className="btn btnGhost" disabled={busy} onClick={onClose}>
          Cancel
        </button>
      </div>
    </Card>
  );
}
