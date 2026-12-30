import { afterEach, describe, expect, it, vi } from 'vitest';
import { prewarmChat } from '../src/main/providers';
import { anthropicChat, anthropicListModels, toAnthropicMessages } from '../src/main/providers/anthropic';
import {
  isEffortRejection,
  isToolChoiceRejection,
  lowLatencyEffort,
  resetEffortCache,
  toolChoiceRejected,
} from '../src/main/providers/effort';
import { openaiChat, openaiListModels, toOpenAiMessages } from '../src/main/providers/openai';
import {
  friendlyHttpError,
  joinUrl,
  LlmError,
  parseArgs,
  readSSE,
  type ChatRequest,
  type LlmMessage,
  type ResolvedProvider,
} from '../src/main/providers/types';
import { TOOL_DEFS } from '../src/shared/tools';

const enc = new TextEncoder();

function sseResponse(chunks: string[], init: { status?: number; headers?: Record<string, string> } = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
  return new Response(stream, {
    status: init.status ?? 200,
    headers: { 'content-type': 'text/event-stream', ...(init.headers || {}) },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function stubFetch(impl: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => impl(String(input), init));
  vi.stubGlobal('fetch', fn);
  return fn;
}

const OPENAI_PROVIDER: ResolvedProvider = {
  id: 'p1',
  label: 'OpenRouter',
  kind: 'openai',
  baseUrl: 'https://openrouter.ai/api/v1/',
  apiKey: 'sk-or-test',
};

const ANTHROPIC_PROVIDER: ResolvedProvider = {
  id: 'p2',
  label: 'Anthropic',
  kind: 'anthropic',
  baseUrl: 'https://api.anthropic.com/v1',
  apiKey: 'sk-ant-test',
};

const DIRECT_OPENAI_PROVIDER: ResolvedProvider = {
  id: 'p3',
  label: 'OpenAI',
  kind: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-openai-test',
};

function chatReq(provider: ResolvedProvider, over: Partial<ChatRequest> = {}): ChatRequest {
  return {
    provider,
    model: 'test-model',
    system: 'SYSTEM',
    messages: [{ role: 'user', content: 'Hello' }],
    tools: TOOL_DEFS,
    signal: new AbortController().signal,
    ...over,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetEffortCache();
});

describe('provider type helpers', () => {
  it('joinUrl handles trailing slashes', () => {
    expect(joinUrl('https://x.test/v1/', '/models')).toBe('https://x.test/v1/models');
    expect(joinUrl('https://x.test/v1', 'models')).toBe('https://x.test/v1/models');
    expect(joinUrl('https://x.test', '/a/b')).toBe('https://x.test/a/b');
  });

  it('parseArgs accepts only JSON objects', () => {
    expect(parseArgs('{"a":1}')).toEqual({ a: 1 });
    expect(parseArgs('')).toEqual({});
    expect(parseArgs('[1,2]')).toEqual({});
    expect(parseArgs('nope')).toEqual({});
    expect(parseArgs('"str"')).toEqual({});
  });

  it('friendlyHttpError explains common failures', () => {
    const body = JSON.stringify({ error: { message: 'Invalid API key provided' } });
    expect(friendlyHttpError('OpenAI', 401, body)).toContain('rejected the API key');
    expect(friendlyHttpError('OpenAI', 401, body)).toContain('Invalid API key provided');
    expect(friendlyHttpError('OpenAI', 404, '', 'gpt-9')).toContain('model "gpt-9"');
    expect(friendlyHttpError('Groq', 429, 'slow down')).toContain('rate limiting');
    expect(friendlyHttpError('X', 402, '')).toContain('credits');
    expect(friendlyHttpError('X', 400, 'bad')).toContain('tool calling');
    expect(friendlyHttpError('X', 503, '<html>down</html>')).toContain('server error (503)');
    expect(friendlyHttpError('X', 418, 'teapot')).toContain('HTTP 418');
  });

  it('readSSE yields events with multi-line data and ignores comments', async () => {
    const stream = sseResponse([
      ': keep-alive\n\n',
      'event: delta\ndata: {"a":1}\n\n',
      'data: line1\ndata: line2\n\n',
      'data: tail',
    ]).body!;
    const events: Array<{ event: string; data: string }> = [];
    for await (const ev of readSSE(stream)) events.push(ev);
    expect(events).toEqual([
      { event: 'delta', data: '{"a":1}' },
      { event: '', data: 'line1\nline2' },
      { event: '', data: 'tail' },
    ]);
  });

  it('toOpenAiMessages maps tool results, screenshots and assistant tool calls', () => {
    const messages: LlmMessage[] = [
      { role: 'user', content: 'Do it' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'see this' },
          { type: 'image', data: 'IMG', mime: 'image/png' },
        ],
      },
      { role: 'assistant', content: 'Looking', toolCalls: [{ id: 'c1', name: 'look', args: { includeUi: false } }] },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'finish', args: {} }] },
      { role: 'tool', toolCallId: 'c1', name: 'look', text: 'shot text', image: { data: 'SHOT', mime: 'image/jpeg' } },
      { role: 'tool', toolCallId: 'c2', name: 'finish', text: 'plain result' },
    ];
    const out = toOpenAiMessages('SYS', messages) as any[];
    expect(out[0]).toEqual({ role: 'system', content: 'SYS' });
    expect(out[1]).toEqual({ role: 'user', content: 'Do it' });
    expect(out[2]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'see this' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,IMG' } },
      ],
    });
    expect(out[3]).toEqual({
      role: 'assistant',
      content: 'Looking',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'look', arguments: '{"includeUi":false}' } }],
    });
    expect(out[4]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c2', type: 'function', function: { name: 'finish', arguments: '{}' } }],
    });
    expect(out[5]).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'shot text' });
    expect(out[6]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Screenshot from look — coordinates refer to this image:' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,SHOT' } },
      ],
    });
    expect(out[7]).toEqual({ role: 'tool', tool_call_id: 'c2', content: 'plain result' });
    expect(out).toHaveLength(8);
  });

  it('toAnthropicMessages merges consecutive tool results and maps blocks', () => {
    const messages: LlmMessage[] = [
      { role: 'user', content: 'Do it' },
      { role: 'assistant', content: 'Working', toolCalls: [{ id: 't1', name: 'look', args: {} }] },
      { role: 'tool', toolCallId: 't1', name: 'look', text: 'first', image: { data: 'IMG', mime: 'image/png' } },
      { role: 'tool', toolCallId: 't2', name: 'finish', text: 'second' },
      { role: 'user', content: [{ type: 'text', text: 'next' }, { type: 'image', data: 'P', mime: 'image/jpeg' }] },
    ];
    const out = toAnthropicMessages(messages) as any[];
    expect(out).toHaveLength(4);
    expect(out[0]).toEqual({ role: 'user', content: [{ type: 'text', text: 'Do it' }] });
    expect(out[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'text', text: 'Working' },
        { type: 'tool_use', id: 't1', name: 'look', input: {} },
      ],
    });
    expect(out[2].role).toBe('user');
    expect(out[2].content.map((b: any) => b.type)).toEqual(['tool_result', 'tool_result']);
    expect(out[2].content[0]).toEqual({
      type: 'tool_result',
      tool_use_id: 't1',
      content: [
        { type: 'text', text: 'first' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'IMG' } },
      ],
    });
    expect(out[2].content[1].content).toEqual([{ type: 'text', text: 'second' }]);
    expect(out[3]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'next' },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'P' } },
      ],
    });
  });
});

describe('openaiChat', () => {
  it('streams text and assembles streamed tool calls', async () => {
    const fetchMock = stubFetch(() =>
      sseResponse([
        'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"look","arguments":"{\\"include"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"Ui\\":false}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_2","type":"function","function":{"name":"click","arguments":"{\\"x\\":5}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
        'data: [DONE]\n\n',
      ]),
    );
    const deltas: string[] = [];
    const res = await openaiChat(chatReq(OPENAI_PROVIDER, { onText: (d) => deltas.push(d) }));
    expect(res.text).toBe('Hello');
    expect(res.toolCalls).toEqual([
      { id: 'call_1', name: 'look', args: { includeUi: false } },
      { id: 'call_2', name: 'click', args: { x: 5 } },
    ]);
    expect(res.stopReason).toBe('tool_calls');
    expect(deltas).toEqual(['Hel', 'lo']);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    const headers = init!.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer sk-or-test');
    expect(headers['HTTP-Referer']).toBe('https://opensee.local');
    expect(headers['X-Title']).toBe('OpenSee');
    const body = JSON.parse(String(init!.body));
    expect(body.model).toBe('test-model');
    expect(body.stream).toBe(true);
    expect(body.tool_choice).toBe('required');
    expect(body.messages[0]).toEqual({ role: 'system', content: 'SYSTEM' });
    expect(body.tools).toHaveLength(TOOL_DEFS.length);
    expect(body.tools[0]).toMatchObject({ type: 'function', function: { name: 'look' } });
  });

  it('handles non-streaming JSON responses', async () => {
    stubFetch(() =>
      jsonResponse({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: 'Sure',
              tool_calls: [{ id: 'x', function: { name: 'finish', arguments: '{"summary":"done"}' } }],
            },
          },
        ],
      }),
    );
    const res = await openaiChat(chatReq(OPENAI_PROVIDER));
    expect(res).toEqual({
      text: 'Sure',
      toolCalls: [{ id: 'x', name: 'finish', args: { summary: 'done' } }],
      stopReason: 'tool_calls',
    });
  });

  it('maps HTTP errors to friendly LlmError messages', async () => {
    stubFetch(() => new Response(JSON.stringify({ error: { message: 'Incorrect API key' } }), { status: 401 }));
    await expect(openaiChat(chatReq(OPENAI_PROVIDER))).rejects.toMatchObject({
      name: 'LlmError',
      status: 401,
      message: expect.stringContaining('rejected the API key'),
    });
  });

  it('maps stream error payloads to LlmError', async () => {
    stubFetch(() =>
      sseResponse(['data: {"error":{"message":"Provider overloaded"}}\n\n']),
    );
    await expect(openaiChat(chatReq(OPENAI_PROVIDER))).rejects.toThrow('Provider overloaded');
  });

  it('reports unreachable providers clearly (and rethrows aborts)', async () => {
    stubFetch(() => {
      throw new TypeError('fetch failed');
    });
    await expect(openaiChat(chatReq(OPENAI_PROVIDER))).rejects.toBeInstanceOf(LlmError);
    await expect(openaiChat(chatReq(OPENAI_PROVIDER))).rejects.toThrow(/Could not reach OpenRouter/);

    stubFetch(() => {
      const e = new Error('aborted');
      e.name = 'AbortError';
      throw e;
    });
    await expect(openaiChat(chatReq(OPENAI_PROVIDER))).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('openaiListModels', () => {
  it('normalizes and sorts models from /models', async () => {
    const fetchMock = stubFetch(() =>
      jsonResponse({
        data: [{ id: 'models/gpt-4o' }, { id: 'claude-3' }, { id: 'gpt-4o' }, { id: 'claude-3' }, { name: 'weird' }, {}],
      }),
    );
    const models = await openaiListModels({ label: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '' });
    expect(models).toEqual(['claude-3', 'gpt-4o', 'weird']);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:11434/v1/models');
    expect((init!.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it('throws LlmError on HTTP errors', async () => {
    stubFetch(() => new Response('unauthorized', { status: 401 }));
    await expect(openaiListModels({ label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', apiKey: 'bad' })).rejects.toThrow(
      /OpenAI rejected the API key/,
    );
  });
});

describe('anthropicChat', () => {
  it('streams text and tool_use blocks', async () => {
    const fetchMock = stubFetch(() =>
      sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1"}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Chec"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"king"}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"look","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"includeUi\\":"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"true}"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
    );
    const deltas: string[] = [];
    const res = await anthropicChat(chatReq(ANTHROPIC_PROVIDER, { onText: (d) => deltas.push(d) }));
    expect(res.text).toBe('Checking');
    expect(res.toolCalls).toEqual([{ id: 'toolu_1', name: 'look', args: { includeUi: true } }]);
    expect(res.stopReason).toBe('tool_use');
    expect(deltas).toEqual(['Chec', 'king']);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    const headers = init!.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('sk-ant-test');
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(headers.Authorization).toBeUndefined();
    const body = JSON.parse(String(init!.body));
    expect(body).toMatchObject({ model: 'test-model', max_tokens: 4096, stream: true });
    // A test-model is not a known non-reasoning family, so it asks for low effort and a forced tool.
    expect(body.output_config).toEqual({ effort: 'low' });
    expect(body.tool_choice).toEqual({ type: 'any' });
    expect(body.system).toEqual([{ type: 'text', text: 'SYSTEM', cache_control: { type: 'ephemeral' } }]);
    // The end of the conversation is a cache breakpoint too, so the next turn reuses the prefix.
    expect(body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Hello', cache_control: { type: 'ephemeral' } }] },
    ]);
    expect(body.tools[0]).toMatchObject({ name: 'look', input_schema: { type: 'object' } });
  });

  it('requests low effort for Claude 4.5+ and falls back once when rejected, remembering it', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let rejectEffort = true;
    const fetchMock = stubFetch((_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      bodies.push(body);
      if (rejectEffort && body.output_config) {
        return jsonResponse({ type: 'error', error: { message: 'output_config: Extra inputs are not permitted' } }, 400);
      }
      return sseResponse([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]);
    });
    const res = await anthropicChat(chatReq(ANTHROPIC_PROVIDER, { model: 'claude-opus-5.6' }));
    expect(res.text).toBe('ok');
    expect(bodies).toHaveLength(2);
    expect(bodies[0].output_config).toEqual({ effort: 'low' });
    expect(bodies[1].output_config).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Later turns omit effort straight away.
    rejectEffort = false;
    await anthropicChat(chatReq(ANTHROPIC_PROVIDER, { model: 'claude-opus-5.6' }));
    expect(bodies).toHaveLength(3);
    expect(bodies[2].output_config).toBeUndefined();
  });

  it('puts a cache breakpoint on the last block of the latest message', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    stubFetch((_url, init) => {
      bodies.push(JSON.parse(String(init?.body || '{}')));
      return sseResponse(['data: {"type":"message_stop"}\n\n']);
    });
    await anthropicChat(
      chatReq(ANTHROPIC_PROVIDER, {
        messages: [
          { role: 'user', content: 'first' },
          { role: 'assistant', content: 'done', toolCalls: [] },
          { role: 'user', content: 'second' },
        ],
      }),
    );
    const msgs = bodies[0].messages as Array<{ role: string; content: any[] }>;
    expect(msgs).toHaveLength(3);
    expect(msgs[0].content[0].cache_control).toBeUndefined();
    expect(msgs[1].content[0].cache_control).toBeUndefined();
    expect(msgs[2].content[0].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('handles JSON responses and stream error events', async () => {
    stubFetch(() =>
      jsonResponse({
        type: 'message',
        stop_reason: 'tool_use',
        content: [
          { type: 'text', text: 'Hi' },
          { type: 'tool_use', id: 'toolu_9', name: 'finish', input: { summary: 'ok' } },
        ],
      }),
    );
    const res = await anthropicChat(chatReq(ANTHROPIC_PROVIDER));
    expect(res).toEqual({
      text: 'Hi',
      toolCalls: [{ id: 'toolu_9', name: 'finish', args: { summary: 'ok' } }],
      stopReason: 'tool_use',
    });

    stubFetch(() => sseResponse(['event: error\ndata: {"type":"error","error":{"message":"Overloaded"}}\n\n']));
    await expect(anthropicChat(chatReq(ANTHROPIC_PROVIDER))).rejects.toThrow('Anthropic: Overloaded');

    stubFetch(() => new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 }));
    await expect(anthropicChat(chatReq(ANTHROPIC_PROVIDER))).rejects.toMatchObject({ status: 401 });
  });
});

describe('anthropicListModels', () => {
  it('requests /models with Anthropic headers and sorts ids', async () => {
    const fetchMock = stubFetch(() =>
      jsonResponse({ data: [{ id: 'claude-b' }, { id: 'claude-a' }, { id: 'claude-a' }, {}] }),
    );
    const models = await anthropicListModels({ label: 'Anthropic', baseUrl: 'https://api.anthropic.com/v1', apiKey: 'k' });
    expect(models).toEqual(['claude-a', 'claude-b']);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/models?limit=100');
    const headers = init!.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('k');
    expect(headers['anthropic-version']).toBe('2023-06-01');
  });
});

function okJson(content = 'ok'): Response {
  return jsonResponse({ choices: [{ finish_reason: 'stop', message: { content } }] });
}

describe('forced tool choice with rejection fallback', () => {
  it('falls back to tool_choice "auto" when an OpenAI-compatible provider rejects "required"', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = stubFetch((_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      bodies.push(body);
      if (body.tool_choice === 'required') {
        return jsonResponse({ error: { message: 'tool_choice is not supported with this model' } }, 400);
      }
      return okJson();
    });
    const res = await openaiChat(chatReq(DIRECT_OPENAI_PROVIDER, { model: 'o3' }));
    expect(res.text).toBe('ok');
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ tool_choice: 'required', reasoning_effort: 'low' });
    expect(bodies[1]).toMatchObject({ tool_choice: 'auto', reasoning_effort: 'low' });
    expect(toolChoiceRejected(DIRECT_OPENAI_PROVIDER, 'o3')).toBe(true);
    // Later turns remember the rejection and skip the failed request.
    await openaiChat(chatReq(DIRECT_OPENAI_PROVIDER, { model: 'o3' }));
    expect(bodies).toHaveLength(3);
    expect(bodies[2]).toMatchObject({ tool_choice: 'auto', reasoning_effort: 'low' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('recovers from an effort rejection followed by a tool-choice rejection', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    stubFetch((_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      bodies.push(body);
      if (body.reasoning_effort) {
        return jsonResponse(
          { error: { message: "Unsupported parameter: 'reasoning_effort' is not supported for this model." } },
          400,
        );
      }
      if (body.tool_choice === 'required') {
        return jsonResponse({ error: { message: 'tool_choice is not supported with this model' } }, 400);
      }
      return okJson();
    });
    const res = await openaiChat(chatReq(DIRECT_OPENAI_PROVIDER, { model: 'o3' }));
    expect(res.text).toBe('ok');
    expect(bodies).toHaveLength(3);
    expect(bodies[0]).toMatchObject({ reasoning_effort: 'low', tool_choice: 'required' });
    expect(bodies[1].reasoning_effort).toBeUndefined();
    expect(bodies[1].tool_choice).toBe('required');
    expect(bodies[2].reasoning_effort).toBeUndefined();
    expect(bodies[2].tool_choice).toBe('auto');
    // Both lessons stick for later turns.
    await openaiChat(chatReq(DIRECT_OPENAI_PROVIDER, { model: 'o3' }));
    expect(bodies).toHaveLength(4);
    expect(bodies[3].reasoning_effort).toBeUndefined();
    expect(bodies[3].tool_choice).toBe('auto');
  });

  it('probes unknown models with low effort and remembers the lowest accepted level', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    stubFetch((_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      bodies.push(body);
      if (body.reasoning_effort && body.reasoning_effort !== 'low') {
        return jsonResponse({ error: { message: "Invalid value for 'reasoning.effort': unsupported level" } }, 400);
      }
      return okJson();
    });
    expect(lowLatencyEffort(DIRECT_OPENAI_PROVIDER, 'gpt-5.1')).toBe('none');
    const res = await openaiChat(chatReq(DIRECT_OPENAI_PROVIDER, { model: 'gpt-5.1' }));
    expect(res.text).toBe('ok');
    expect(bodies.map((b) => b.reasoning_effort)).toEqual(['none', 'minimal', 'low']);
    await openaiChat(chatReq(DIRECT_OPENAI_PROVIDER, { model: 'gpt-5.1' }));
    expect(bodies).toHaveLength(4);
    expect(bodies[3].reasoning_effort).toBe('low');
  });

  it('sends low effort for unknown models and drops it when the provider does not know the parameter', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    stubFetch((_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      bodies.push(body);
      if (body.reasoning_effort) {
        return jsonResponse({ error: { message: "Unknown parameter: 'reasoning_effort'." } }, 400);
      }
      return okJson();
    });
    expect(lowLatencyEffort(DIRECT_OPENAI_PROVIDER, 'brand-new-model')).toBe('low');
    const res = await openaiChat(chatReq(DIRECT_OPENAI_PROVIDER, { model: 'brand-new-model' }));
    expect(res.text).toBe('ok');
    expect(bodies.map((b) => b.reasoning_effort)).toEqual(['low', undefined]);
    await openaiChat(chatReq(DIRECT_OPENAI_PROVIDER, { model: 'brand-new-model' }));
    expect(bodies).toHaveLength(3);
    expect(bodies[2].reasoning_effort).toBeUndefined();
  });

  it('drops forced tool_choice when Anthropic rejects it and keeps effort', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = stubFetch((_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      bodies.push(body);
      if (body.tool_choice) {
        return jsonResponse({ type: 'error', error: { message: 'tool_choice: Extra inputs are not permitted' } }, 400);
      }
      return jsonResponse({ type: 'message', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] });
    });
    const model = 'claude-opus-5.6';
    const res = await anthropicChat(chatReq(ANTHROPIC_PROVIDER, { model }));
    expect(res.text).toBe('ok');
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ tool_choice: { type: 'any' }, output_config: { effort: 'low' } });
    expect(bodies[1].tool_choice).toBeUndefined();
    expect(bodies[1].output_config).toEqual({ effort: 'low' });
    expect(toolChoiceRejected(ANTHROPIC_PROVIDER, model)).toBe(true);
    await anthropicChat(chatReq(ANTHROPIC_PROVIDER, { model }));
    expect(bodies).toHaveLength(3);
    expect(bodies[2].tool_choice).toBeUndefined();
    expect(bodies[2].output_config).toEqual({ effort: 'low' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('isEffortRejection does not claim tool-choice errors that merely say "not supported"', () => {
    expect(isToolChoiceRejection(400, 'tool_choice is not supported')).toBe(true);
    expect(isEffortRejection(400, '{"error":{"message":"tool_choice is not supported"}}')).toBe(false);
    expect(isEffortRejection(400, '{"error":{"message":"tool_choice: Extra inputs are not permitted"}}')).toBe(false);
    expect(isEffortRejection(400, '{"error":{"message":"reasoning_effort is not supported"}}')).toBe(true);
    expect(isEffortRejection(500, 'reasoning_effort unsupported')).toBe(false);
  });
});

describe('lowLatencyEffort model families', () => {
  it('never sends effort to known non-reasoning families', () => {
    for (const model of [
      'gpt-4-turbo',
      'gpt-4o-mini',
      'gpt-4.1',
      'gpt-3.5-turbo',
      'chatgpt-4o-latest',
      'codex-mini-latest',
      'claude-3-5-sonnet',
      'claude-3-opus',
      'grok-2-1212',
      'grok-3',
      'mistral-large-latest',
      'openai/gpt-4o',
      'meta-llama/llama-3.3-70b-instruct',
      'microsoft/phi-4',
      'google/gemma-3-27b-it',
      'command-r-plus',
      'perplexity/sonar-pro',
      'yi-large',
    ]) {
      expect(lowLatencyEffort(DIRECT_OPENAI_PROVIDER, model), model).toBeUndefined();
    }
  });

  it('still asks reasoning families and unknown models for their lowest effort', () => {
    expect(lowLatencyEffort(DIRECT_OPENAI_PROVIDER, 'openai/o4-mini')).toBe('low');
    expect(lowLatencyEffort(DIRECT_OPENAI_PROVIDER, 'gpt-5')).toBe('minimal');
    expect(lowLatencyEffort(DIRECT_OPENAI_PROVIDER, 'gpt-5.1')).toBe('none');
    expect(lowLatencyEffort(DIRECT_OPENAI_PROVIDER, 'claude-sonnet-4-5')).toBe('low');
    expect(lowLatencyEffort(DIRECT_OPENAI_PROVIDER, 'gemini-2.5-flash')).toBe('none');
    expect(lowLatencyEffort(DIRECT_OPENAI_PROVIDER, 'grok-3-mini')).toBe('low');
    expect(lowLatencyEffort(DIRECT_OPENAI_PROVIDER, 'some-new-model')).toBe('low');
  });
});

describe('prewarmChat', () => {
  async function settle(): Promise<void> {
    await new Promise((r) => setTimeout(r, 5));
  }

  it('sends a best-effort OPTIONS warm-up to OpenAI-compatible providers and drains the body', async () => {
    const res = new Response(null, { status: 204 });
    const drain = vi.spyOn(res, 'arrayBuffer');
    const fetchMock = stubFetch(() => res);
    prewarmChat(OPENAI_PROVIDER);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(init!.method).toBe('OPTIONS');
    expect(init!.headers).toMatchObject({ Authorization: 'Bearer sk-or-test', Accept: 'application/json' });
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer sk-or-test');
    expect(init!.signal).toBeInstanceOf(AbortSignal);
    expect(drain).toHaveBeenCalledTimes(1);
  });

  it('uses Anthropic auth headers for the Messages endpoint', async () => {
    const fetchMock = stubFetch(() => new Response(null, { status: 200 }));
    prewarmChat(ANTHROPIC_PROVIDER);
    await settle();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(init!.method).toBe('OPTIONS');
    const headers = init!.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('sk-ant-test');
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(headers.Authorization).toBeUndefined();
  });

  it('omits auth headers when there is no API key', async () => {
    const fetchMock = stubFetch(() => new Response(null, { status: 204 }));
    prewarmChat({ ...DIRECT_OPENAI_PROVIDER, apiKey: '' });
    await settle();
    const headers = fetchMock.mock.calls[0][1]!.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
  });

  it('is a safe no-op for missing base URL and swallows sync or async fetch failures', async () => {
    const fetchMock = stubFetch(() => new Response(null, { status: 204 }));
    prewarmChat({ ...OPENAI_PROVIDER, baseUrl: '' });
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('sync boom');
      }),
    );
    expect(() => prewarmChat(OPENAI_PROVIDER)).not.toThrow();
    await settle();

    stubFetch(() => Promise.reject(new Error('async boom')));
    expect(() => prewarmChat(ANTHROPIC_PROVIDER)).not.toThrow();
    await settle();
  });
});
