import { anthropicChat, anthropicListModels } from './anthropic';
import { openaiChat, openaiListModels } from './openai';
import { joinUrl, type ChatRequest, type ChatResponse, type ResolvedProvider } from './types';

export * from './types';

/**
 * Warm the connection (DNS + TLS + keep-alive socket) to the provider while the user is still
 * finishing their request or the first screenshot is being captured. Best-effort: never throws,
 * never blocks, and the response body is drained so the socket can be reused immediately.
 */
export function prewarmChat(provider: ResolvedProvider): void {
  try {
    if (!provider?.baseUrl) return;
    const anthropic = provider.kind === 'anthropic';
    const url = joinUrl(provider.baseUrl, anthropic ? '/messages' : '/chat/completions');
    const headers: Record<string, string> = anthropic
      ? { 'anthropic-version': '2023-06-01' }
      : { Accept: 'application/json' };
    if (provider.apiKey) {
      if (anthropic) headers['x-api-key'] = provider.apiKey;
      else headers.Authorization = `Bearer ${provider.apiKey}`;
    }
    void fetch(url, { method: 'OPTIONS', headers, signal: AbortSignal.timeout(1500) })
      .then((res) => res.arrayBuffer().catch(() => undefined))
      .catch(() => undefined);
  } catch {
    /* prewarm is best-effort */
  }
}

/** Send a chat turn to the provider, picking the right wire protocol. */
export function chat(req: ChatRequest): Promise<ChatResponse> {
  if (!req.provider.baseUrl) {
    return Promise.reject(new Error(`${req.provider.label} has no base URL. Set it in Settings → Models & Providers.`));
  }
  return req.provider.kind === 'anthropic' ? anthropicChat(req) : openaiChat(req);
}

export async function listModels(provider: {
  kind: 'openai' | 'anthropic';
  label: string;
  baseUrl: string;
  apiKey: string;
}): Promise<string[]> {
  if (!provider.baseUrl) throw new Error('Set a base URL first.');
  return provider.kind === 'anthropic' ? anthropicListModels(provider) : openaiListModels(provider);
}
