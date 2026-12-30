import type { ResolvedProvider } from './types';

/**
 * Many reasoning models think for many seconds by default. On a GUI loop that dominates latency,
 * so openSee asks each model family for its lowest supported effort level. The ladder below then
 * drops further (or omits the parameter) if the provider rejects a value, and the accepted value
 * is remembered for the rest of the app session.
 */
export function lowLatencyEffort(_provider: ResolvedProvider, model: string): string | undefined {
  const raw = String(model || '').toLowerCase().replace(/^models\//, '');
  // Gateways such as OpenRouter prefix the model with a vendor ("google/gemini-2.5-flash").
  const m = (raw.split('/').pop() || '').trim();
  if (!m) return undefined;
  // Media, speech and non-chat models never take a reasoning effort.
  if (
    /image|tts|audio|embedding|embed|aqa|whisper|transcribe|live|video|seedance|seedream|hailuo|nano-banana|lyria|veo|sora|imagen|robotics|deep-research|guard/.test(m)
  ) {
    return undefined;
  }

  // Gemini (direct or via any OpenAI-compatible gateway). Gemini 2.5 Flash / Flash-Lite accept
  // "none" (thinking off); Gemini 3 Flash has no "none", "minimal" is its lowest level; Pro cannot
  // disable thinking, so "low" keeps the budget small. Newer families start at "minimal" and the
  // fallback ladder finds the lowest level they accept.
  if (m.startsWith('gemini')) {
    if (/^gemini-2\.5-flash(-lite)?($|-|preview)/.test(m)) return 'none';
    if (/^gemini-(2\.5|3(\.\d+)?)-pro/.test(m)) return 'low';
    if (/^gemini-3(\.\d+)?-flash/.test(m)) return 'minimal';
    if (/^gemini-(flash|flash-lite)(-latest)?$/.test(m)) return 'none';
    if (/pro/.test(m)) return 'low';
    return 'minimal';
  }

  // Anthropic Claude. Effort ("low") is supported from 4.5 onward (and all 5.x / Fable / Mythos);
  // older Claude models don't reason by default and reject the parameter.
  if (/^claude/.test(m)) {
    if (/^claude-3/.test(m)) return undefined;
    const vm = m.match(/^claude-(?:opus|sonnet|haiku|fable|mythos)[-.](\d+)(?:[.-](\d+))?/);
    if (vm) {
      const major = Number(vm[1]);
      const minor = vm[2] != null ? Number(vm[2]) : 0;
      return major > 4 || (major === 4 && minor >= 5) ? 'low' : undefined;
    }
    return /latest/.test(m) ? 'low' : undefined;
  }

  // OpenAI reasoning models (official API, Azure, OpenRouter, compatible gateways).
  // GPT-5.1+ and GPT-6 accept "none" (no thinking); base GPT-5 starts at "minimal".
  if (/^codex/.test(m)) return undefined;
  if (/^gpt-5\.1/.test(m) || /^gpt-5\.[2-9]/.test(m)) return 'none';
  if (/^gpt-5($|-)/.test(m)) return 'minimal';
  if (/^gpt-6($|[.-])/.test(m)) return 'none';
  // Rolling aliases on gateways (e.g. "openai/gpt-astra-latest") point at GPT-6-class models.
  if (/^gpt-(astra|luna|sol|terra)($|[.-])/.test(m)) return 'none';
  if (/^gpt-oss/.test(m)) return 'low';
  if (/^o[134]($|-)/.test(m)) return 'low';

  // xAI Grok reasoning models.
  if (/^grok-/.test(m)) {
    if (/^grok-2($|[.-])/.test(m)) return undefined;
    if (/^grok-3($|[.-])/.test(m) && !/^grok-3-mini/.test(m)) return undefined;
    return 'low';
  }

  // DeepSeek V3/V4: Flash/Chat models can turn thinking off; Pro/R1/reasoner keep low effort.
  if (/deepseek/.test(m)) {
    if (/reasoner|(^|-)r1($|-)|pro($|-)/.test(m)) return 'low';
    return 'none';
  }

  // Moonshot Kimi / Z.ai GLM / MiniMax / Qwen reasoning models: try thinking-off first where the
  // family has a hybrid toggle, low for the "pro"/thinking-only variants.
  if (/kimi|moonshot/.test(m)) {
    if (/pro($|-)|thinking/.test(m)) return 'low';
    return 'none';
  }
  if (/^glm/.test(m)) return 'none';
  if (/minimax/.test(m)) return 'none';
  if (/^(qwen|qwq)/.test(m)) {
    if (/instruct|guard/.test(m)) return undefined;
    if (/^qwen-?2(\.|$|-)/.test(m)) return undefined;
    return 'none';
  }
  if (/nemotron/.test(m)) return 'low';
  if (/^magistral/.test(m)) return 'low';

  // Known non-reasoning families: never send an effort parameter they would reject.
  if (
    /^(?:chatgpt-|gpt-3|gpt-4|codex-mini|claude-3-|grok-2(?:$|[.-]))/.test(m) ||
    (/^grok-3(?:$|[.-])/.test(m) && !/^grok-3-mini/.test(m)) ||
    /(?:mistral|mixtral|devstral|ministral|pixtral|codestral|phi|gemma|llama|command|granite|olmo|falcon|internlm|baichuan|^yi(?![a-z])|aya|hermes|nous|solar|vicuna|wizardlm|openchat|zephyr|tinyllama|smollm|dolphin|sonar|pplx|davinci|curie|babbage|^ada(?:$|[.-]))/.test(
      m,
    )
  ) {
    return undefined;
  }

  // Unknown / newer models: ask for the lowest reasoning effort and let the fallback ladder and
  // rejection cache discover what the model accepts. This keeps brand-new reasoning models fast
  // without hard-coding every release.
  return 'low';
}

/** Effort fallbacks tried when a provider rejects a value (e.g. a model with no "none" level). */
const EFFORT_FALLBACKS: Record<string, Array<string | null>> = {
  none: ['minimal', 'low', null],
  minimal: ['low', null],
  low: [null],
};

/** Next lower effort after `effort`, or null to stop sending the reasoning parameter. */
export function nextEffort(effort: string): string | null {
  const ladder = EFFORT_FALLBACKS[effort];
  return ladder ? (ladder[0] ?? null) : null;
}

/** Learned per provider+model effort overrides so a rejected value is never retried on later turns. */
const effortCache = new Map<string, string | null>();
/** Gateways that rejected the thinking-off object ({"thinking":{"type":"disabled"}}). */
const thinkingOffRejections = new Set<string>();

/** Test hook: forget learned effort overrides. */
export function resetEffortCache(): void {
  effortCache.clear();
  toolChoiceRejections.clear();
  thinkingOffRejections.clear();
}

/** True when the model family accepts {"thinking":{"type":"disabled"}} to turn thinking off.
 * DeepSeek V4 / V4.1 Flash think by default with high effort; some gateways ignore
 * reasoning_effort, so the explicit switch is needed for a fast reply. */
export function supportsThinkingOff(model: string): boolean {
  const raw = String(model || '').toLowerCase().replace(/^models\//, '');
  const m = (raw.split('/').pop() || '').trim();
  return /deepseek/.test(m) && !/reasoner|(^|-)r1($|-)|pro($|-)/.test(m);
}

/** True when this provider+model rejected the thinking-off object. */
export function thinkingOffRejected(provider: ResolvedProvider, model: string): boolean {
  return thinkingOffRejections.has(effortKey(provider, model));
}

/** Remember that the thinking-off object does not work for this provider+model. */
export function rememberThinkingOffRejection(provider: ResolvedProvider, model: string): void {
  thinkingOffRejections.add(effortKey(provider, model));
}

function effortKey(provider: ResolvedProvider, model: string): string {
  return `${provider.baseUrl}\n${model}`;
}

/**
 * Learned per provider+model rejections of a forced tool_choice. Once a provider rejects it we
 * fall back to "auto" for the rest of the session instead of paying for another failed request.
 */
const toolChoiceRejections = new Set<string>();

/** True when forcing tool choice was rejected for this provider+model. */
export function toolChoiceRejected(provider: ResolvedProvider, model: string): boolean {
  return toolChoiceRejections.has(effortKey(provider, model));
}

/** Remember that forcing tool choice does not work for this provider+model. */
export function rememberToolChoiceRejection(provider: ResolvedProvider, model: string): void {
  toolChoiceRejections.add(effortKey(provider, model));
}

const TOOL_CHOICE_ERROR_RE =
  /tool_choice|tool choice|forced tool|requires? (?:a )?tool|must (?:call|use) (?:a )?tool|thinking[^.]*tool|tool[^.]*(?:not supported|unsupported|required)|tool_use[^.]*(?:not supported|unsupported|disabled)/i;

/** True when a 400/422 response looks like a rejected forced tool_choice. */
export function isToolChoiceRejection(status: number, bodyText: string): boolean {
  return (status === 400 || status === 422) && TOOL_CHOICE_ERROR_RE.test(String(bodyText || ''));
}

/** Effort to request for this provider+model, honoring a remembered rejection. */
export function effortFor(provider: ResolvedProvider, model: string): string | undefined {
  const key = effortKey(provider, model);
  if (effortCache.has(key)) return effortCache.get(key) ?? undefined;
  return lowLatencyEffort(provider, model);
}

/** Remember the accepted value, or null when the provider rejected the parameter entirely. */
export function rememberEffort(provider: ResolvedProvider, model: string, value: string | null): void {
  effortCache.set(effortKey(provider, model), value);
}

const EFFORT_ERROR_RE =
  /reasoning|effort|thinking|output_config|unsupported parameter|unrecognized request argument|unknown (argument|parameter|field)|extra inputs|invalid (value|parameter)|not supported|does not support/i;

/** True when a 400/422 response looks like a rejected reasoning/effort parameter. */
export function isEffortRejection(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 422) return false;
  const body = String(bodyText || '');
  // A forced tool_choice rejection ("tool_choice ... not supported", "Extra inputs ...") must not
  // be mistaken for an effort rejection: the effort ladder runs first and would burn attempts
  // stripping reasoning before the tool-choice fallback ever gets a chance to run.
  if (isToolChoiceRejection(status, body) && !/reasoning|effort|output_config|thinking/i.test(body)) return false;
  return EFFORT_ERROR_RE.test(body);
}

/** True when the provider says the parameter itself does not exist (so don't try other values). */
export function effortParamUnsupported(bodyText: string): boolean {
  return /unsupported parameter|unrecognized request argument|unknown (argument|parameter|field)|extra inputs|does not support|not supported/i.test(
    String(bodyText || ''),
  );
}
