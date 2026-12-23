import type { ProviderKind } from './types';

export interface ProviderPreset {
  id: string;
  label: string;
  kind: ProviderKind;
  baseUrl: string;
  needsKey: boolean;
  local?: boolean;
  hint: string;
  sampleModels: string[];
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'openrouter',
    label: 'OpenRouter',
    kind: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    needsKey: true,
    hint: 'One key, hundreds of models',
    sampleModels: ['google/gemini-2.5-flash', 'openai/gpt-4o-mini', 'anthropic/claude-sonnet-4.5'],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    kind: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    needsKey: true,
    hint: 'GPT & computer-use models',
    sampleModels: ['gpt-4o', 'gpt-4.1', 'gpt-4o-mini'],
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    needsKey: true,
    hint: 'Claude models',
    sampleModels: ['claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-opus-4-1'],
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    kind: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    needsKey: true,
    hint: 'Gemini via OpenAI-compatible API',
    sampleModels: ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-pro'],
  },
  {
    id: 'groq',
    label: 'Groq',
    kind: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    needsKey: true,
    hint: 'Fast open models',
    sampleModels: ['llama-3.3-70b-versatile', 'meta-llama/llama-4-scout-17b-16e-instruct'],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    kind: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    needsKey: true,
    hint: 'DeepSeek chat & reasoner',
    sampleModels: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'xai',
    label: 'xAI',
    kind: 'openai',
    baseUrl: 'https://api.x.ai/v1',
    needsKey: true,
    hint: 'Grok models',
    sampleModels: ['grok-3-fast', 'grok-2-vision-1212'],
  },
  {
    id: 'mistral',
    label: 'Mistral',
    kind: 'openai',
    baseUrl: 'https://api.mistral.ai/v1',
    needsKey: true,
    hint: 'Mistral & Pixtral',
    sampleModels: ['pixtral-large-latest', 'mistral-small-latest'],
  },
  {
    id: 'ollama',
    label: 'Ollama',
    kind: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    needsKey: false,
    local: true,
    hint: 'Local models · free',
    sampleModels: ['qwen2.5vl:7b', 'llama3.2-vision'],
  },
  {
    id: 'lmstudio',
    label: 'LM Studio',
    kind: 'openai',
    baseUrl: 'http://127.0.0.1:1234/v1',
    needsKey: false,
    local: true,
    hint: 'Local models · free',
    sampleModels: ['qwen2-vl-7b-instruct'],
  },
  {
    id: 'custom',
    label: 'Custom',
    kind: 'openai',
    baseUrl: '',
    needsKey: false,
    hint: 'Any OpenAI-compatible endpoint',
    sampleModels: [],
  },
];

export function presetById(id?: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((p) => p.id === id);
}

// Models known to combine vision (screenshots) with reliable tool calling, in order of preference.
const PREFERRED_MODELS: Record<string, string[]> = {
  gemini: ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemini-flash-latest', 'gemini-2.5-pro'],
  openai: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1', 'gpt-5-mini', 'gpt-5'],
  openrouter: [
    'google/gemini-2.5-flash',
    'openai/gpt-4o-mini',
    'openai/gpt-4o',
    'anthropic/claude-sonnet-4.5',
    'google/gemini-2.5-pro',
  ],
  anthropic: ['claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-3-7-sonnet-latest', 'claude-3-5-sonnet-latest'],
  groq: [
    'meta-llama/llama-4-scout-17b-16e-instruct',
    'meta-llama/llama-4-maverick-17b-128e-instruct',
    'llama-3.2-11b-vision-preview',
    'llama-3.3-70b-versatile',
  ],
  deepseek: ['deepseek-chat', 'deepseek-reasoner'],
  xai: ['grok-2-vision-1212', 'grok-2-vision-latest', 'grok-4-fast', 'grok-4'],
  mistral: ['pixtral-12b-2409', 'pixtral-large-latest', 'mistral-small-latest', 'mistral-medium-latest'],
  ollama: [],
  lmstudio: [],
  custom: [],
};

// Models that cannot chat with images/tools; avoid auto-selecting them.
const NON_CHAT_MODEL =
  /(embed|tts|transcribe|whisper|audio|realtime|-live|image|imagen|nano-banana|lyria|veo|robotics|computer-use|deep-research|aqa|gemma|genie|moderation|rerank|guard|dall-e|sora|search-preview)/i;

/**
 * Pick a sensible default model for a provider: a known vision+tool model first, then a
 * vision/flash heuristic, then the first chat-capable model that isn't obviously non-chat.
 */
export function pickPreferredModel(preset: string | undefined, models: string[]): string {
  const list = (models || []).filter((m) => typeof m === 'string' && m.trim());
  if (!list.length) return '';
  const prefs = PREFERRED_MODELS[preset || ''] || [];
  for (const p of prefs) {
    const hit = list.find((m) => m === p) || list.find((m) => m.toLowerCase() === p.toLowerCase());
    if (hit) return hit;
  }
  const good = list.filter((m) => !NON_CHAT_MODEL.test(m));
  const vision = good.find((m) =>
    /(vl|vision|gpt-4o|gpt-4\.1|gemini-[\d.]+-(flash|pro)|claude-(sonnet|haiku)|pixtral|grok-[234])/i.test(m),
  );
  if (vision) return vision;
  const flash = good.find((m) => /flash|mini|sonnet/i.test(m));
  if (flash) return flash;
  return good[0] || list[0];
}

// Curated OpenCode free vision-capable models. Live `opencode models` output is appended at runtime.
export const OPENCODE_SUGGESTED_MODELS: string[] = [
  'opencode/nemotron-3.5-super-vl-free',
  'opencode/deepseek-v4.1-flash-free',
  'opencode/mimo-v2.6-flash-free',
  'opencode/subq-savant-1.4-free',
  'opencode/muse-ember-1.1-free',
  'opencode/hy4-flash-free',
];

export const OPENCODE_SUGGESTED_SET = new Set(OPENCODE_SUGGESTED_MODELS);
