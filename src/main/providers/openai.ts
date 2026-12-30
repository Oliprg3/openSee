import type { ToolCall } from '../../shared/types';
import { toOpenAiTools } from '../../shared/tools';
import {
  effortFor,
  effortParamUnsupported,
  isEffortRejection,
  isToolChoiceRejection,
  lowLatencyEffort,
  nextEffort,
  rememberEffort,
  rememberThinkingOffRejection,
  rememberToolChoiceRejection,
  resetEffortCache,
  supportsThinkingOff,
  thinkingOffRejected,
  toolChoiceRejected,
} from './effort';
import {
  friendlyHttpError,
  joinUrl,
  LlmError,
  parseArgs,
  readSSE,
  type ChatRequest,
  type ChatResponse,
  type LlmMessage,
  type ResolvedProvider,
} from './types';

export { lowLatencyEffort, resetEffortCache };

export function toOpenAiMessages(system: string, messages: LlmMessage[]): any[] {
  const out: any[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') {
      if (typeof m.content === 'string') {
        out.push({ role: 'user', content: m.content });
      } else {
        out.push({
          role: 'user',
          content: m.content.map((p) =>
            p.type === 'text'
              ? { type: 'text', text: p.text }
              : { type: 'image_url', image_url: { url: `data:${p.mime};base64,${p.data}` } },
          ),
        });
      }
    } else if (m.role === 'assistant') {
      const msg: any = { role: 'assistant', content: m.content || null };
      if (m.toolCalls.length) {
        msg.tool_calls = m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
          ...(c.extraContent && Object.keys(c.extraContent).length ? { extra_content: c.extraContent } : {}),
        }));
      }
      if (m.content || m.toolCalls.length) out.push(msg);
    } else {
      out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.text });
      if (m.image) {
        out.push({
          role: 'user',
          content: [
            { type: 'text', text: `Screenshot from ${m.name} — coordinates refer to this image:` },
            { type: 'image_url', image_url: { url: `data:${m.image.mime};base64,${m.image.data}` } },
          ],
        });
      }
    }
  }
  return out;
}

/**
 * Read "use models/<name>" from a retired-model error and return the new name.
 * The message often repeats the requested model first, so skip any mention of the old name.
 */
function suggestedModel(errorText: string, oldModel: string): string | undefined {
  const re = /models\/([A-Za-z0-9._-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(errorText))) {
    const name = m[1].replace(/[.,;:)'"]+$/, '');
    if (name && name !== oldModel) return name;
  }
  return undefined;
}

/** If one call carries a provider extra (Gemini sends it once per batch), copy it to the other calls in the batch. */
function shareExtra(toolCalls: ToolCall[]): ToolCall[] {
  const withExtra = toolCalls.find((c) => c.extraContent);
  if (!withExtra?.extraContent) return toolCalls;
  return toolCalls.map((c) => (c.extraContent ? c : { ...c, extraContent: withExtra.extraContent }));
}

/** Keep provider extras (like Gemini thought_signature) so they are sent back with the call. */
function pickExtra(c: any): Record<string, unknown> | undefined {
  if (c && c.extra_content && typeof c.extra_content === 'object') return c.extra_content;
  if (c && typeof c.thought_signature === 'string' && c.thought_signature) {
    return { google: { thought_signature: c.thought_signature } };
  }
  return undefined;
}

function normalizeMessage(j: any, fallbackId: string): ChatResponse {
  const msg = j?.choices?.[0]?.message ?? {};
  const text: string = typeof msg.content === 'string' ? msg.content : '';
  const toolCalls: ToolCall[] = Array.isArray(msg.tool_calls)
    ? msg.tool_calls
        .filter((c: any) => c?.function?.name)
        .map((c: any, i: number) => ({
          id: c.id || `${fallbackId}_${i}`,
          name: c.function.name,
          args: parseArgs(typeof c.function.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function.arguments ?? {})),
          ...(pickExtra(c) ? { extraContent: pickExtra(c) } : {}),
        }))
    : [];
  return { text, toolCalls: shareExtra(toolCalls), stopReason: String(j?.choices?.[0]?.finish_reason || 'stop') };
}

/** Chat completion against any OpenAI-compatible API, with streaming and tool calls. */
export async function openaiChat(req: ChatRequest): Promise<ChatResponse> {
  const url = joinUrl(req.provider.baseUrl, '/chat/completions');
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json' };
  if (req.provider.apiKey) headers.Authorization = `Bearer ${req.provider.apiKey}`;
  if (/openrouter\.ai/i.test(req.provider.baseUrl)) {
    headers['HTTP-Referer'] = 'https://opensee.local';
    headers['X-Title'] = 'OpenSee';
  }
  // OpenRouter has a unified `reasoning` object (maps to Anthropic/Google/OpenAI/... effort), can
  // omit reasoning tokens from the stream, and can route to the lowest-latency upstream endpoint.
  const isOpenRouter = /openrouter\.ai/i.test(req.provider.baseUrl);
  const messages = toOpenAiMessages(req.system, req.messages);
  const tools = toOpenAiTools();
  const hasTools = tools.length > 0;
  // Force a tool call on each turn (models otherwise tend to answer with plain text or stall);
  // providers/models that reject forced tool choice are remembered and use "auto" instead.
  const send = (model: string, effort: string | undefined, thinkingOff: boolean) => ({
    model,
    messages,
    tools,
    ...(hasTools ? { tool_choice: toolChoiceRejected(req.provider, model) ? 'auto' : 'required' } : {}),
    stream: true,
    ...(effort ? (isOpenRouter ? { reasoning: { effort, exclude: true } } : { reasoning_effort: effort }) : {}),
    // DeepSeek thinking models: explicitly switch thinking off on gateways that ignore reasoning_effort.
    ...(thinkingOff ? { thinking: { type: 'disabled' } } : {}),
    ...(isOpenRouter ? { provider: { sort: 'latency' } } : {}),
  });
  let model = req.model;
  const triedModels = new Set<string>([model]);
  let res: Response | undefined;
  for (let attempt = 0; attempt < 14; attempt++) {
    const effort = effortFor(req.provider, model);
    const thinkingOff =
      !isOpenRouter && effort === 'none' && supportsThinkingOff(model) && !thinkingOffRejected(req.provider, model);
    try {
      res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(send(model, effort, thinkingOff)), signal: req.signal });
    } catch (e) {
      if ((e as { name?: string })?.name === 'AbortError') throw e;
      throw new LlmError(`Could not reach ${req.provider.label} at ${req.provider.baseUrl}. Check your connection or base URL.`);
    }
    if (res.ok) break;
    let text = '';
    try {
      text = await res.text();
    } catch {
      /* ignore */
    }
    // Some models reject a reasoning effort value: step down to the next lower level, or omit it
    // entirely when the parameter itself is unsupported. The result is remembered for later turns.
    if (effort && isEffortRejection(res.status, text)) {
      // A rejected thinking-off object (e.g. an "always on" model): drop it and keep the effort.
      // Only remember the rejection when the error is clearly about "thinking", not reasoning_effort.
      if (thinkingOff) {
        if (/thinking/i.test(text) && !/reasoning_effort|reasoning\.effort/i.test(text)) {
          rememberThinkingOffRejection(req.provider, model);
        }
        res = undefined;
        continue;
      }
      const next = effortParamUnsupported(text) ? null : nextEffort(effort);
      rememberEffort(req.provider, model, next);
      res = undefined;
      continue;
    }
    // Some models reject forced tool_choice (e.g. with thinking enabled): fall back to "auto"
    // once and remember it so later turns skip the failed request.
    if (hasTools && !toolChoiceRejected(req.provider, model) && isToolChoiceRejection(res.status, text)) {
      rememberToolChoiceRejection(req.provider, model);
      res = undefined;
      continue;
    }
    // Some gateways retire old model names and tell us the replacement in the 404 body.
    const next = res.status === 404 ? suggestedModel(text, model) : undefined;
    if (next && !triedModels.has(next)) {
      triedModels.add(next);
      model = next;
      res = undefined;
      continue;
    }
    throw new LlmError(friendlyHttpError(req.provider.label, res.status, text, model), res.status);
  }
  if (!res) throw new LlmError(`${req.provider.label} returned no response.`);
  const ctype = (res.headers.get('content-type') || '').toLowerCase();
  if (ctype.includes('application/json')) {
    const j = await res.json();
    if (j?.error) throw new LlmError(`${req.provider.label}: ${j.error?.message || JSON.stringify(j.error).slice(0, 200)}`);
    const out = normalizeMessage(j, 'call');
    if (out.text) req.onText?.(out.text);
    return out;
  }
  if (!res.body) throw new LlmError(`${req.provider.label} returned an empty response.`);

  let text = '';
  const acc: Array<{ id: string; name: string; args: string; extra?: Record<string, unknown> }> = [];
  let finish = '';
  for await (const ev of readSSE(res.body)) {
    const data = ev.data.trim();
    if (!data) continue;
    if (data === '[DONE]') break;
    let j: any;
    try {
      j = JSON.parse(data);
    } catch {
      continue;
    }
    if (j?.error) {
      const m = j.error?.message || j.error?.metadata?.raw || JSON.stringify(j.error).slice(0, 200);
      throw new LlmError(`${req.provider.label}: ${m}`);
    }
    const choice = j?.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta ?? choice.message ?? {};
    if (typeof delta.content === 'string' && delta.content) {
      text += delta.content;
      req.onText?.(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = typeof tc.index === 'number' ? tc.index : acc.length;
        while (acc.length <= idx) acc.push({ id: '', name: '', args: '' });
        const slot = acc[idx];
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name) slot.name += tc.function.name;
        if (typeof tc.function?.arguments === 'string') slot.args += tc.function.arguments;
        else if (tc.function?.arguments && typeof tc.function.arguments === 'object') slot.args += JSON.stringify(tc.function.arguments);
        const extra = pickExtra(tc);
        if (extra) slot.extra = extra;
      }
    }
    if (choice.finish_reason) finish = String(choice.finish_reason);
  }
  const stamp = `call_${Date.now().toString(36)}`;
  const toolCalls: ToolCall[] = acc
    .filter((c) => c.name)
    .map((c, i) => ({
      id: c.id || `${stamp}_${i}`,
      name: c.name,
      args: parseArgs(c.args),
      ...(c.extra ? { extraContent: c.extra } : {}),
    }));
  return { text, toolCalls: shareExtra(toolCalls), stopReason: finish || (toolCalls.length ? 'tool_calls' : 'stop') };
}

/** List model ids from an OpenAI-compatible /models endpoint. */
export async function openaiListModels(provider: { label: string; baseUrl: string; apiKey: string }): Promise<string[]> {
  const url = joinUrl(provider.baseUrl, '/models');
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
  let res: Response;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  } catch {
    throw new LlmError(`Could not reach ${provider.label} at ${provider.baseUrl}. Is the server running?`);
  }
  if (!res.ok) {
    let text = '';
    try {
      text = await res.text();
    } catch {
      /* ignore */
    }
    throw new LlmError(friendlyHttpError(provider.label, res.status, text));
  }
  const j: any = await res.json();
  const list: any[] = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : Array.isArray(j) ? j : [];
  const ids = list
    .map((m) => (typeof m === 'string' ? m : m?.id || m?.name || m?.model || ''))
    .map((s: string) => String(s).replace(/^models\//, ''))
    .filter(Boolean);
  return Array.from(new Set(ids)).sort((a, b) => a.localeCompare(b));
}
