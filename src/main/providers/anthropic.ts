import type { ToolCall } from '../../shared/types';
import { toAnthropicTools } from '../../shared/tools';
import {
  effortFor,
  isEffortRejection,
  isToolChoiceRejection,
  rememberEffort,
  rememberToolChoiceRejection,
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
} from './types';

const ANTHROPIC_VERSION = '2023-06-01';

/** Mark the end of the conversation as a prompt-cache breakpoint so the next turn reuses it. */
function addPromptCache(messages: Array<{ role: 'user' | 'assistant'; content: any[] }>): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const blocks = messages[i].content;
    if (!Array.isArray(blocks) || !blocks.length) continue;
    const last = blocks[blocks.length - 1];
    if (last && typeof last === 'object') {
      last.cache_control = { type: 'ephemeral' };
      return;
    }
  }
}

export function toAnthropicMessages(messages: LlmMessage[]): Array<{ role: 'user' | 'assistant'; content: any[] }> {
  const out: Array<{ role: 'user' | 'assistant'; content: any[] }> = [];
  for (const m of messages) {
    if (m.role === 'user') {
      const blocks: any[] =
        typeof m.content === 'string'
          ? m.content
            ? [{ type: 'text', text: m.content }]
            : []
          : m.content.map((p) =>
              p.type === 'text'
                ? { type: 'text', text: p.text }
                : { type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } },
            );
      if (!blocks.length) continue;
      const prev = out[out.length - 1];
      if (prev && prev.role === 'user' && prev.content.every((b) => b.type !== 'tool_result')) {
        prev.content.push(...blocks);
      } else {
        out.push({ role: 'user', content: blocks });
      }
    } else if (m.role === 'assistant') {
      const blocks: any[] = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const c of m.toolCalls) {
        blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args ?? {} });
      }
      if (blocks.length) out.push({ role: 'assistant', content: blocks });
    } else {
      const content: any[] = [{ type: 'text', text: m.text || '(no output)' }];
      if (m.image) {
        content.push({ type: 'image', source: { type: 'base64', media_type: m.image.mime, data: m.image.data } });
      }
      const block = { type: 'tool_result', tool_use_id: m.toolCallId, content };
      const prev = out[out.length - 1];
      if (prev && prev.role === 'user' && prev.content.every((b) => b.type === 'tool_result')) {
        prev.content.push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
    }
  }
  return out;
}

interface WireBlock {
  type: 'text' | 'tool_use';
  id?: string;
  name?: string;
  text: string;
  json: string;
}

/** Native Anthropic Messages API with streaming and tool use. */
export async function anthropicChat(req: ChatRequest): Promise<ChatResponse> {
  const url = joinUrl(req.provider.baseUrl, '/messages');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
    'anthropic-version': ANTHROPIC_VERSION,
  };
  if (req.provider.apiKey) headers['x-api-key'] = req.provider.apiKey;
  // Cache the stable prefix (system prompt + tool catalog) and the end of the conversation so
  // later turns of a run only prefill the newest messages.
  const tools = toAnthropicTools();
  if (tools.length) {
    (tools[tools.length - 1] as Record<string, unknown>).cache_control = { type: 'ephemeral' };
  }
  const messages = toAnthropicMessages(req.messages);
  addPromptCache(messages);
  // Claude 4.5+ reason adaptively at "high" (or "medium") effort by default; ask for "low" and
  // drop the parameter for models that reject it (remembered per provider+model).
  let effort = effortFor(req.provider, req.model);
  const buildBody = () => {
    const level = effort === 'low' || effort === 'minimal' ? 'low' : undefined;
    return {
      model: req.model,
      max_tokens: 4096,
      system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
      messages,
      tools,
      // Force a tool_use block on every turn; fall back to the default ("auto") when rejected.
      ...(tools.length && !toolChoiceRejected(req.provider, req.model) ? { tool_choice: { type: 'any' } } : {}),
      stream: true,
      ...(level ? { output_config: { effort: level } } : {}),
    };
  };
  let res: Response | undefined;
  for (let attempt = 0; attempt < 5; attempt++) {
    const sentEffort = effort === 'low' || effort === 'minimal';
    try {
      res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(buildBody()), signal: req.signal });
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
    if (sentEffort && isEffortRejection(res.status, text)) {
      rememberEffort(req.provider, req.model, null);
      effort = undefined;
      res = undefined;
      continue;
    }
    if (tools.length && !toolChoiceRejected(req.provider, req.model) && isToolChoiceRejection(res.status, text)) {
      rememberToolChoiceRejection(req.provider, req.model);
      res = undefined;
      continue;
    }
    throw new LlmError(friendlyHttpError(req.provider.label, res.status, text, req.model), res.status);
  }
  if (!res) throw new LlmError(`${req.provider.label} returned no response.`);
  const ctype = (res.headers.get('content-type') || '').toLowerCase();
  if (ctype.includes('application/json')) {
    const j: any = await res.json();
    if (j?.type === 'error' || j?.error) {
      throw new LlmError(`${req.provider.label}: ${j?.error?.message || 'request failed'}`);
    }
    const blocks: any[] = Array.isArray(j?.content) ? j.content : [];
    const text = blocks
      .filter((b) => b.type === 'text')
      .map((b) => b.text || '')
      .join('');
    if (text) req.onText?.(text);
    const toolCalls: ToolCall[] = blocks
      .filter((b) => b.type === 'tool_use')
      .map((b, i) => ({ id: b.id || `toolu_${i}`, name: b.name, args: (b.input ?? {}) as Record<string, unknown> }));
    return { text, toolCalls, stopReason: String(j?.stop_reason || 'end_turn') };
  }
  if (!res.body) throw new LlmError(`${req.provider.label} returned an empty response.`);

  let text = '';
  const blocks: WireBlock[] = [];
  let stopReason = '';
  for await (const ev of readSSE(res.body)) {
    const data = ev.data.trim();
    if (!data || data === '[DONE]') continue;
    let j: any;
    try {
      j = JSON.parse(data);
    } catch {
      continue;
    }
    const type: string = j?.type || ev.event;
    if (type === 'error') {
      throw new LlmError(`${req.provider.label}: ${j?.error?.message || 'stream error'}`);
    }
    if (type === 'content_block_start') {
      const cb = j.content_block || {};
      const idx = typeof j.index === 'number' ? j.index : blocks.length;
      if (cb.type === 'text') blocks[idx] = { type: 'text', text: cb.text || '', json: '' };
      else if (cb.type === 'tool_use') blocks[idx] = { type: 'tool_use', id: cb.id, name: cb.name, text: '', json: '' };
    } else if (type === 'content_block_delta') {
      const blk = blocks[j.index];
      const d = j.delta || {};
      if (!blk) continue;
      if (d.type === 'text_delta' && blk.type === 'text') {
        const chunk = String(d.text || '');
        blk.text += chunk;
        text += chunk;
        req.onText?.(chunk);
      } else if (d.type === 'input_json_delta' && blk.type === 'tool_use') {
        blk.json += String(d.partial_json || '');
      }
    } else if (type === 'message_delta') {
      if (j.delta?.stop_reason) stopReason = String(j.delta.stop_reason);
    }
  }
  const stamp = `toolu_${Date.now().toString(36)}`;
  const toolCalls: ToolCall[] = blocks
    .filter((b) => b && b.type === 'tool_use' && b.name)
    .map((b, i) => ({ id: b.id || `${stamp}_${i}`, name: b.name!, args: parseArgs(b.json || '{}') }));
  return { text, toolCalls, stopReason: stopReason || (toolCalls.length ? 'tool_use' : 'end_turn') };
}

/** List model ids from Anthropic's /models endpoint. */
export async function anthropicListModels(provider: { label: string; baseUrl: string; apiKey: string }): Promise<string[]> {
  const url = joinUrl(provider.baseUrl, '/models?limit=100');
  const headers: Record<string, string> = { Accept: 'application/json', 'anthropic-version': ANTHROPIC_VERSION };
  if (provider.apiKey) headers['x-api-key'] = provider.apiKey;
  let res: Response;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  } catch {
    throw new LlmError(`Could not reach ${provider.label} at ${provider.baseUrl}.`);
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
  const list: any[] = Array.isArray(j?.data) ? j.data : [];
  return Array.from(new Set(list.map((m) => String(m?.id || '')).filter(Boolean))).sort((a, b) => a.localeCompare(b));
}
