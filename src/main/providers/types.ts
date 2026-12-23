import type { ProviderKind, ToolCall, ToolImage } from '../../shared/types';
import type { ToolDef } from '../../shared/tools';

export type LlmContentPart = { type: 'text'; text: string } | { type: 'image'; data: string; mime: string };

export type LlmMessage =
  | { role: 'user'; content: string | LlmContentPart[] }
  | { role: 'assistant'; content: string; toolCalls: ToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; text: string; image?: ToolImage };

export interface ResolvedProvider {
  id: string;
  label: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
}

export interface ChatRequest {
  provider: ResolvedProvider;
  model: string;
  system: string;
  messages: LlmMessage[];
  tools: ToolDef[];
  signal: AbortSignal;
  onText?: (delta: string) => void;
}

export interface ChatResponse {
  text: string;
  toolCalls: ToolCall[];
  stopReason: string;
}

export class LlmError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'LlmError';
    this.status = status;
  }
}

export function isAbortError(e: unknown): boolean {
  if (!e) return false;
  const name = (e as { name?: string }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}

export function joinUrl(baseUrl: string, pathname: string): string {
  const base = (baseUrl || '').replace(/\/+$/, '');
  const suffix = pathname.startsWith('/') ? pathname : '/' + pathname;
  return base + suffix;
}

export function parseArgs(raw: string): Record<string, unknown> {
  const s = (raw || '').trim();
  if (!s) return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function extractProviderMessage(bodyText: string): string {
  try {
    const j = JSON.parse(bodyText);
    const m = j?.error?.message ?? j?.message ?? j?.error?.error?.message ?? j?.error;
    if (typeof m === 'string' && m.trim()) return m.trim().slice(0, 400);
  } catch {
    /* not JSON */
  }
  return (bodyText || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
}

export function friendlyHttpError(label: string, status: number, bodyText: string, model?: string): string {
  const detail = extractProviderMessage(bodyText);
  const tail = detail ? ` (${detail})` : '';
  if (status === 401 || status === 403) {
    return `${label} rejected the API key${tail}. Check the key in Settings → Models & Providers.`;
  }
  if (status === 404) {
    return model
      ? `${label}: model "${model}" or the endpoint was not found${tail}. Pick another model or check the base URL.`
      : `${label}: endpoint not found${tail}. Check the base URL.`;
  }
  if (status === 429) return `${label} is rate limiting requests${tail}. Wait a moment and try again.`;
  if (status === 402) return `${label}: payment or credits required${tail}.`;
  if (status === 400 || status === 422) {
    return `${label} did not accept the request${tail}. Some models do not support tool calling or images — try a vision-capable tool-calling model.`;
  }
  if (status >= 500) return `${label} had a server error (${status})${tail}. Try again in a moment.`;
  return `${label} returned HTTP ${status}${tail}.`;
}

/** Iterate Server-Sent Events from a fetch Response body. */
export async function* readSSE(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let evName = '';
  let dataLines: string[] = [];
  const flush = function* (): Generator<{ event: string; data: string }> {
    if (dataLines.length || evName) {
      yield { event: evName, data: dataLines.join('\n') };
      evName = '';
      dataLines = [];
    }
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.search(/\r?\n/)) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl).replace(/^\r?\n/, '');
        if (line === '') {
          yield* flush();
          continue;
        }
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) evName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (buf.trim()) {
      if (buf.startsWith('data:')) dataLines.push(buf.slice(5).replace(/^ /, ''));
    }
    yield* flush();
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}
