import { app, safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeVoiceHotkey } from '../shared/hotkeys';
import {
  DEFAULT_SETTINGS,
  type HistoryRecord,
  type ProviderConfig,
  type ProviderInput,
  type PublicProvider,
  type Settings,
} from '../shared/types';

interface KeyRecord {
  enc?: string;
  plain?: string;
  hint?: string;
}

interface ProvidersFile {
  providers: ProviderConfig[];
  models: Record<string, string[]>;
}

const MAX_HISTORY = 100;

function atomicWrite(file: string, data: unknown): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch {
    /* never crash the app over a failed settings write */
  }
}

function readJson<T>(file: string, fallback: T): T {
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

export function sanitizeSettings(input: Partial<Settings> | undefined, base: Settings): Settings {
  const s: Settings = { ...base };
  if (!input || typeof input !== 'object') return s;
  if (typeof input.onboarded === 'boolean') s.onboarded = input.onboarded;
  if (input.theme === 'light' || input.theme === 'dark') s.theme = input.theme;
  if (input.engine === 'direct' || input.engine === 'opencode') s.engine = input.engine;
  if (input.defaultMode === 'act' || input.defaultMode === 'dry' || input.defaultMode === 'guide') {
    s.defaultMode = input.defaultMode;
  }
  if (typeof input.providerId === 'string') s.providerId = input.providerId.slice(0, 80);
  if (typeof input.model === 'string') s.model = input.model.slice(0, 160);
  if (typeof input.opencodeModel === 'string' && input.opencodeModel.trim()) {
    s.opencodeModel = input.opencodeModel.trim().slice(0, 160);
  }
  if (typeof input.opencodePath === 'string') s.opencodePath = input.opencodePath.trim().slice(0, 400);
  if (typeof input.fastModel === 'string') s.fastModel = input.fastModel.trim().slice(0, 160);
  if (typeof input.voiceHotkey === 'string') s.voiceHotkey = normalizeVoiceHotkey(input.voiceHotkey);
  for (const key of ['confirmRisky', 'confirmAll', 'handsOff', 'autoCollapse', 'launchAtLogin', 'smartRouting', 'fastPath'] as const) {
    if (typeof input[key] === 'boolean') s[key] = input[key] as boolean;
  }
  if (typeof input.maxSteps === 'number' && Number.isFinite(input.maxSteps)) {
    s.maxSteps = Math.max(5, Math.min(80, Math.round(input.maxSteps)));
  }
  return s;
}

export class Store {
  settings: Settings = { ...DEFAULT_SETTINGS };
  providers: ProviderConfig[] = [];
  models: Record<string, string[]> = {};
  history: HistoryRecord[] = [];
  private keys: Record<string, KeyRecord> = {};
  private dir = '';

  init(userDataDir: string): void {
    this.dir = userDataDir;
    fs.mkdirSync(this.dir, { recursive: true });
    const loadedSettings = readJson<Partial<Settings>>(this.file('settings.json'), {});
    this.settings = sanitizeSettings(loadedSettings, { ...DEFAULT_SETTINGS });
    const pf = readJson<ProvidersFile>(this.file('providers.json'), { providers: [], models: {} });
    this.providers = Array.isArray(pf.providers) ? pf.providers.filter((p) => p && typeof p.id === 'string') : [];
    this.models = pf.models && typeof pf.models === 'object' ? pf.models : {};
    const kf = readJson<Record<string, KeyRecord>>(this.file('keys.json'), {});
    this.keys = kf && typeof kf === 'object' ? kf : {};
    const hf = readJson<HistoryRecord[]>(this.file('history.json'), []);
    this.history = Array.isArray(hf) ? hf.filter((h) => h && typeof h.id === 'string').slice(0, MAX_HISTORY) : [];
  }

  private file(name: string): string {
    return path.join(this.dir, name);
  }

  // ---- settings ----
  updateSettings(patch: Partial<Settings>): Settings {
    this.settings = sanitizeSettings(patch, this.settings);
    this.saveSettings();
    return this.settings;
  }

  saveSettings(): void {
    atomicWrite(this.file('settings.json'), this.settings);
  }

  // ---- providers ----
  private saveProviders(): void {
    atomicWrite(this.file('providers.json'), { providers: this.providers, models: this.models });
  }

  private saveKeys(): void {
    atomicWrite(this.file('keys.json'), this.keys);
  }

  saveProvider(input: ProviderInput): ProviderConfig {
    const id = input.id && this.providers.some((p) => p.id === input.id) ? input.id : this.newProviderId(input.preset || input.label);
    const baseUrl = (input.baseUrl || '').trim().replace(/\/+$/, '');
    const existing = this.providers.find((p) => p.id === id);
    const cfg: ProviderConfig = {
      id,
      label: (input.label || 'Provider').trim().slice(0, 40),
      kind: input.kind === 'anthropic' ? 'anthropic' : 'openai',
      baseUrl: baseUrl.slice(0, 300),
      preset: input.preset || existing?.preset,
      addedAt: existing?.addedAt ?? Date.now(),
    };
    if (existing) {
      this.providers = this.providers.map((p) => (p.id === id ? cfg : p));
    } else {
      this.providers = [...this.providers, cfg];
    }
    if (input.clearKey) {
      delete this.keys[id];
      this.saveKeys();
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      this.setApiKey(id, input.apiKey.trim());
    }
    this.saveProviders();
    return cfg;
  }

  private newProviderId(seed: string): string {
    const slug = seed.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'provider';
    let id = slug;
    let n = 2;
    while (this.providers.some((p) => p.id === id)) id = `${slug}-${n++}`;
    return id;
  }

  removeProvider(id: string): void {
    this.providers = this.providers.filter((p) => p.id !== id);
    delete this.models[id];
    delete this.keys[id];
    this.saveKeys();
    this.saveProviders();
  }

  setModels(id: string, models: string[]): void {
    this.models[id] = Array.from(new Set(models.map((m) => String(m)).filter(Boolean))).slice(0, 400);
    this.saveProviders();
  }

  getModels(id: string): string[] {
    return this.models[id] ?? [];
  }

  // ---- API keys (DPAPI via safeStorage when available) ----
  setApiKey(id: string, key: string): void {
    const hint = key.length >= 8 ? '…' + key.slice(-4) : '';
    try {
      if (safeStorage.isEncryptionAvailable()) {
        const enc = safeStorage.encryptString(key).toString('base64');
        this.keys[id] = { enc, hint };
      } else {
        this.keys[id] = { plain: Buffer.from(key, 'utf8').toString('base64'), hint };
      }
    } catch {
      this.keys[id] = { plain: Buffer.from(key, 'utf8').toString('base64'), hint };
    }
    this.saveKeys();
  }

  getApiKey(id: string): string {
    const rec = this.keys[id];
    if (!rec) return '';
    try {
      if (rec.enc && safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(Buffer.from(rec.enc, 'base64'));
      }
      if (rec.plain) return Buffer.from(rec.plain, 'base64').toString('utf8');
    } catch {
      return '';
    }
    return '';
  }

  hasApiKey(id: string): boolean {
    return Boolean(this.keys[id]?.enc || this.keys[id]?.plain);
  }

  keyHint(id: string): string | undefined {
    return this.keys[id]?.hint || undefined;
  }

  publicProviders(): PublicProvider[] {
    return this.providers.map((p) => ({
      ...p,
      hasKey: this.hasApiKey(p.id),
      keyHint: this.keyHint(p.id),
      models: this.getModels(p.id),
    }));
  }

  // ---- history ----
  pushHistory(rec: HistoryRecord): void {
    this.history = [rec, ...this.history.filter((h) => h.id !== rec.id)].slice(0, MAX_HISTORY);
    atomicWrite(this.file('history.json'), this.history);
  }

  clearHistory(): void {
    this.history = [];
    atomicWrite(this.file('history.json'), this.history);
  }

  get userDataDir(): string {
    return this.dir || app.getPath('userData');
  }
}

export const store = new Store();
