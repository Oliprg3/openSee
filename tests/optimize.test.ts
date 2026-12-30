import { afterEach, describe, expect, it, vi } from 'vitest';
import { compactOldToolText } from '../src/main/engine/direct';
import { planFastTask, taskComplexity } from '../src/main/engine/fastpath';
import { buildSystemPrompt } from '../src/main/prompt';
import { lowLatencyEffort, openaiChat, resetEffortCache } from '../src/main/providers/openai';
import type { LlmMessage, ResolvedProvider } from '../src/main/providers';
import { TOOL_DEFS } from '../src/shared/tools';
import { executeTool } from '../src/main/tools';
import { FakeHelper, FakeRun } from './helpers';

describe('finish in the same reply', () => {
  it('prompt and finish tool steer the model to batch finish with its last action', () => {
    const prompt = buildSystemPrompt('');
    expect(prompt).toContain('FINISH IN THE SAME REPLY');
    expect(prompt).toContain('ends the run with your summary');
    const finish = TOOL_DEFS.find((t) => t.name === 'finish')!;
    expect(finish.description).toContain('same reply');
  });
});

describe('planFastTask', () => {
  it('plans simple open / type / key tasks locally', () => {
    expect(planFastTask('Open the Calculator')).toEqual([{ name: 'open', args: { target: 'Calculator' } }]);
    expect(planFastTask('Go to github.com')).toEqual([{ name: 'open', args: { target: 'https://github.com' } }]);
    expect(planFastTask('Open Notepad and type hello world')).toEqual([
      { name: 'open', args: { target: 'Notepad' } },
      { name: 'type', args: { text: 'hello world' } },
    ]);
    expect(planFastTask('Type "hello"')).toEqual([{ name: 'type', args: { text: 'hello' } }]);
    expect(planFastTask('press ctrl+s')).toEqual([{ name: 'key', args: { combo: 'ctrl+s' } }]);
  });

  it('returns null when the task needs the AI agent', () => {
    expect(planFastTask('Open Microsoft Paint and draw a circle.')).toBeNull();
    expect(planFastTask("What's on my screen?")).toBeNull();
    expect(planFastTask('start a new document')).toBeNull();
    expect(planFastTask('open the file in notepad')).toBeNull();
    expect(planFastTask('send an email to Bob and say hello')).toBeNull();
  });

  it('plans an email to an explicit address as a mailto link', () => {
    expect(planFastTask('email bob@example.com about Lunch saying See you at noon')).toEqual([
      {
        name: 'open',
        args: { target: 'mailto:bob@example.com?subject=Lunch&body=See%20you%20at%20noon' },
      },
    ]);
  });

  it('plans web searches locally with a safe encoded Google URL', () => {
    expect(planFastTask('Search the web for cheap flights')).toEqual([
      { name: 'open', args: { target: 'https://www.google.com/search?q=cheap%20flights' } },
    ]);
    expect(planFastTask('search google for openSee latency')).toEqual([
      { name: 'open', args: { target: 'https://www.google.com/search?q=openSee%20latency' } },
    ]);
    expect(planFastTask('search for "weather in Paris"')).toEqual([
      { name: 'open', args: { target: 'https://www.google.com/search?q=weather%20in%20Paris' } },
    ]);
    expect(planFastTask('Look up Ada Lovelace')).toEqual([
      { name: 'open', args: { target: 'https://www.google.com/search?q=Ada%20Lovelace' } },
    ]);
    expect(planFastTask('google cheap flights to Rome.')).toEqual([
      { name: 'open', args: { target: 'https://www.google.com/search?q=cheap%20flights%20to%20Rome' } },
    ]);
    // Commas and "and" inside the query stay part of one search.
    expect(planFastTask('Search for cheap flights, hotels and cars')).toEqual([
      { name: 'open', args: { target: 'https://www.google.com/search?q=cheap%20flights%2C%20hotels%20and%20cars' } },
    ]);
  });

  it('rejects messy or multi-step search requests', () => {
    expect(planFastTask('google')).toBeNull();
    expect(planFastTask('google x')).toBeNull();
    expect(planFastTask('search for x')).toBeNull();
    expect(planFastTask('search for a/b')).toBeNull();
    expect(planFastTask('search for https://example.com')).toBeNull();
    expect(planFastTask('search for www.example.com')).toBeNull();
    expect(planFastTask('search for <script>alert(1)</script>')).toBeNull();
    expect(planFastTask('Search the web for cheap flights and summarize them')).toBeNull();
    expect(planFastTask('search for cheap flights and then click the first link')).toBeNull();
  });
});

describe('taskComplexity', () => {
  it('routes short direct tasks low and multi-step tasks high', () => {
    expect(taskComplexity('Open Notepad')).toBe('low');
    expect(taskComplexity('Open GitHub')).toBe('low');
    expect(taskComplexity('Search the web for cheap flights and summarize them')).toBe('high');
    expect(taskComplexity('click the Send button')).toBe('low');
    expect(taskComplexity('Send a message to Ana on WhatsApp saying I am late')).toBe('low');
    expect(taskComplexity('Write an email to my boss about the report')).toBe('low');
  });

  it('treats short single direct commands as low and multi-step or exploratory tasks as high', () => {
    expect(taskComplexity('Close Firefox')).toBe('low');
    expect(taskComplexity('Open the Calculator')).toBe('low');
    expect(taskComplexity('Click the Save button')).toBe('low');
    expect(taskComplexity('Scroll down')).toBe('low');
    expect(taskComplexity('Click Save and close the dialog')).toBe('high');
    expect(taskComplexity('Find the cheapest flight to Rome')).toBe('high');
    expect(taskComplexity("What's on my screen?")).toBe('high');
    expect(taskComplexity('Explain this screen')).toBe('high');
  });

  it('adds a quick messaging and email mode to the system prompt', () => {
    const quick = buildSystemPrompt('', { quickComms: true });
    expect(quick).toContain('QUICK MESSAGING AND EMAIL MODE');
    expect(quick).toContain('Telegram, WhatsApp, Instagram');
    expect(quick).toContain('Compose');
    expect(buildSystemPrompt('')).not.toContain('QUICK MESSAGING AND EMAIL MODE');
  });
});

describe('batch tool', () => {
  it('runs structured steps in order and returns one final screenshot', async () => {
    const helper = new FakeHelper();
    const run = new FakeRun(helper);
    run.setLastShot(helper.shotData);
    const res = await executeTool(run, 'batch', {
      steps: [
        { tool: 'click', args: { x: 20, y: 25, target: 'Search box' } },
        { tool: 'type', args: { text: 'openSee' } },
        { tool: 'key', args: { combo: 'enter', target: 'Search box' } },
      ],
    });
    expect(res.isError).toBeUndefined();
    expect(helper.names().filter((n) => n === 'click')).toHaveLength(1);
    expect(helper.names().filter((n) => n === 'type')).toHaveLength(1);
    expect(helper.names().filter((n) => n === 'key')).toHaveLength(1);
    // Intermediate actions skip screenshots; the batch takes one at the end.
    expect(helper.names().filter((n) => n === 'shot')).toHaveLength(1);
    expect(res.image).toBeTruthy();
    expect(res.text).toContain('1.');
    expect(res.text).toContain('3.');
  });

  it('rejects tools that cannot run inside a batch', async () => {
    const run = new FakeRun(new FakeHelper());
    const res = await executeTool(run, 'batch', { steps: [{ tool: 'look', args: {} }] });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('cannot be used inside batch');
  });
});

describe('compactOldToolText', () => {
  it('keeps recent tool results and trims old long ones', () => {
    const messages: LlmMessage[] = [
      { role: 'tool', toolCallId: 'a', name: 'look', text: 'A'.repeat(1000) },
      { role: 'tool', toolCallId: 'b', name: 'look', text: 'B'.repeat(1000) },
      { role: 'tool', toolCallId: 'c', name: 'look', text: 'C'.repeat(1000) },
    ];
    expect(compactOldToolText(messages, 1, 200)).toBe(2);
    const tools = messages as Array<Extract<LlmMessage, { role: 'tool' }>>;
    expect(tools[0].text.length).toBe(200);
    expect(tools[2].text.length).toBe(1000);
    // Idempotent.
    expect(compactOldToolText(messages, 1, 200)).toBe(0);
  });
});

describe('Gemini low-latency effort', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetEffortCache();
  });

  const gemini: ResolvedProvider = {
    id: 'g',
    label: 'Google Gemini',
    kind: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKey: 'k',
  };
  const req = (provider: ResolvedProvider, model: string) => ({
    provider,
    model,
    system: 'sys',
    messages: [{ role: 'user' as const, content: 'hi' }],
    tools: [],
    signal: new AbortController().signal,
  });
  const okStream = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
          );
          controller.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );

  it('uses the lowest thinking level per Gemini model and none for other providers', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body || '{}')));
        return okStream();
      }),
    );
    await openaiChat(req(gemini, 'gemini-2.5-flash'));
    await openaiChat(req(gemini, 'gemini-2.5-flash-lite'));
    await openaiChat(req(gemini, 'gemini-3-flash'));
    await openaiChat(req(gemini, 'gemini-2.5-pro'));
    await openaiChat(req(gemini, 'gemini-3-pro'));
    await openaiChat(req({ ...gemini, kind: 'openai', baseUrl: 'https://api.openai.com/v1', label: 'OpenAI' }, 'gpt-4o'));
    await openaiChat(req(gemini, 'gemini-2.5-flash-image'));
    expect(bodies[0].reasoning_effort).toBe('none');
    expect(bodies[1].reasoning_effort).toBe('none');
    expect(bodies[2].reasoning_effort).toBe('minimal');
    expect(bodies[3].reasoning_effort).toBe('low');
    expect(bodies[4].reasoning_effort).toBe('low');
    expect(bodies[5].reasoning_effort).toBeUndefined();
    expect(bodies[6].reasoning_effort).toBeUndefined();
  });

  it('picks low-latency effort by model family across providers and gateways', () => {
    const p = (kind: 'openai' | 'anthropic', baseUrl: string): ResolvedProvider => ({
      id: 'x',
      label: 'X',
      kind,
      baseUrl,
      apiKey: 'k',
    });
    const openai = p('openai', 'https://api.openai.com/v1');
    const router = p('openai', 'https://openrouter.ai/api/v1');
    const xai = p('openai', 'https://api.x.ai/v1');
    const anthropic = p('anthropic', 'https://api.anthropic.com/v1');

    // OpenAI reasoning models.
    expect(lowLatencyEffort(openai, 'gpt-5')).toBe('minimal');
    expect(lowLatencyEffort(openai, 'gpt-5-mini')).toBe('minimal');
    expect(lowLatencyEffort(openai, 'gpt-5.1')).toBe('none');
    expect(lowLatencyEffort(openai, 'o3-mini')).toBe('low');
    expect(lowLatencyEffort(openai, 'o4-mini')).toBe('low');
    expect(lowLatencyEffort(openai, 'gpt-oss-120b')).toBe('low');
    expect(lowLatencyEffort(openai, 'codex-mini-latest')).toBeUndefined();
    expect(lowLatencyEffort(openai, 'gpt-4o')).toBeUndefined();
    expect(lowLatencyEffort(openai, 'gpt-4.1')).toBeUndefined();

    // OpenRouter-style vendor prefixes.
    expect(lowLatencyEffort(router, 'google/gemini-2.5-flash')).toBe('none');
    expect(lowLatencyEffort(router, 'google/gemini-2.5-flash-image')).toBeUndefined();
    expect(lowLatencyEffort(router, 'google/gemini-3-flash-preview')).toBe('minimal');
    expect(lowLatencyEffort(router, 'openai/gpt-5')).toBe('minimal');
    expect(lowLatencyEffort(router, 'openai/gpt-5.1')).toBe('none');
    expect(lowLatencyEffort(router, 'x-ai/grok-4-fast')).toBe('low');
    expect(lowLatencyEffort(router, 'anthropic/claude-sonnet-4.5')).toBe('low');
    expect(lowLatencyEffort(router, 'deepseek/deepseek-chat')).toBe('none');

    // Gemini aliases and direct gateway.
    expect(lowLatencyEffort(gemini, 'gemini-flash-latest')).toBe('none');
    expect(lowLatencyEffort(gemini, 'gemini-flash-lite-latest')).toBe('none');
    expect(lowLatencyEffort(gemini, 'gemini-2.5-pro')).toBe('low');
    expect(lowLatencyEffort(gemini, 'gemini-3-flash-preview')).toBe('minimal');
    expect(lowLatencyEffort(gemini, 'models/gemini-2.5-flash')).toBe('none');

    // xAI and Anthropic.
    expect(lowLatencyEffort(xai, 'grok-4-fast')).toBe('low');
    expect(lowLatencyEffort(xai, 'grok-3-mini')).toBe('low');
    expect(lowLatencyEffort(xai, 'grok-2-latest')).toBeUndefined();
    expect(lowLatencyEffort(anthropic, 'claude-sonnet-4-5')).toBe('low');
  });

  it('covers strong and newer model families (Claude 5, GPT-6, Gemini 4, DeepSeek, Kimi, GLM, Qwen, MiniMax)', () => {
    const p = (baseUrl = 'https://api.openai.com/v1'): ResolvedProvider => ({
      id: 'x',
      label: 'X',
      kind: 'openai',
      baseUrl,
      apiKey: 'k',
    });
    const router = p('https://openrouter.ai/api/v1');
    // Claude native/gateway.
    expect(lowLatencyEffort(p(), 'claude-opus-5.6')).toBe('low');
    expect(lowLatencyEffort(p(), 'claude-fable-5.2')).toBe('low');
    expect(lowLatencyEffort(p(), 'claude-sonnet-5-6-os')).toBe('low');
    expect(lowLatencyEffort(p(), 'claude-opus-latest')).toBe('low');
    expect(lowLatencyEffort(p(), 'claude-3-5-sonnet')).toBeUndefined();
    expect(lowLatencyEffort(p(), 'claude-opus-4.1')).toBeUndefined();
    // OpenAI.
    expect(lowLatencyEffort(p(), 'gpt-5.6-sol')).toBe('none');
    expect(lowLatencyEffort(p(), 'gpt-5.2')).toBe('none');
    expect(lowLatencyEffort(p(), 'gpt-6.3-astra')).toBe('none');
    expect(lowLatencyEffort(p(), 'gpt-6.2-sol')).toBe('none');
    expect(lowLatencyEffort(router, 'openai/gpt-astra-latest')).toBe('none');
    expect(lowLatencyEffort(p(), 'codex-mini-latest')).toBeUndefined();
    // Gemini 3.5/4.x.
    expect(lowLatencyEffort(p(), 'gemini-3.5-flash')).toBe('minimal');
    expect(lowLatencyEffort(p(), 'gemini-3.1-pro-preview')).toBe('low');
    expect(lowLatencyEffort(p(), 'gemini-4-argon')).toBe('minimal');
    expect(lowLatencyEffort(p(), 'gemini-4-hydrogen')).toBe('minimal');
    expect(lowLatencyEffort(p(), 'gemini-3-pro-image-preview')).toBeUndefined();
    // DeepSeek.
    expect(lowLatencyEffort(p(), 'deepseek/deepseek-v4.1-flash-1214-free')).toBe('none');
    expect(lowLatencyEffort(p(), 'deepseek-v4-pro')).toBe('low');
    expect(lowLatencyEffort(p(), 'deepseek-reasoner')).toBe('low');
    expect(lowLatencyEffort(p(), 'deepseek/deepseek-r1-0528')).toBe('low');
    // Kimi, GLM, Qwen, MiniMax, Grok.
    expect(lowLatencyEffort(router, 'moonshotai/kimi-k3.1-pro')).toBe('low');
    expect(lowLatencyEffort(router, 'moonshotai/kimi-k2.6')).toBe('none');
    expect(lowLatencyEffort(router, '~moonshotai/kimi-pro-latest')).toBe('low');
    expect(lowLatencyEffort(router, 'z-ai/glm-5.4')).toBe('none');
    expect(lowLatencyEffort(router, '~z-ai/glm-latest:free')).toBe('none');
    expect(lowLatencyEffort(router, 'qwen/qwen3.8-max-0902')).toBe('none');
    expect(lowLatencyEffort(router, 'qwen/qwen4-35b-a3b')).toBe('none');
    expect(lowLatencyEffort(router, 'qwen/qwen-2.5-72b-instruct')).toBeUndefined();
    expect(lowLatencyEffort(router, 'qwen/qwen3-30b-a3b-instruct-2507')).toBeUndefined();
    expect(lowLatencyEffort(router, 'minimax/minimax-m4')).toBe('none');
    expect(lowLatencyEffort(router, 'x-ai/grok-4.7')).toBe('low');
    expect(lowLatencyEffort(router, '~x-ai/grok-latest')).toBe('low');
  });

  it('sends OpenRouter the unified reasoning object plus latency routing, and other gateways reasoning_effort', async () => {
    const bodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: RequestInit) => {
        bodies.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
        return okStream();
      }),
    );
    const router: ResolvedProvider = {
      id: 'or',
      label: 'OpenRouter',
      kind: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'k',
    };
    const gateway: ResolvedProvider = { ...router, id: 'tr', label: 'TokenRouter', baseUrl: 'https://api.tokenrouter.com/v1' };
    await openaiChat(req(router, 'anthropic/claude-opus-5.6'));
    await openaiChat(req(gateway, 'anthropic/claude-opus-5.6'));
    expect(bodies[0].body.reasoning).toEqual({ effort: 'low', exclude: true });
    expect(bodies[0].body.reasoning_effort).toBeUndefined();
    expect(bodies[0].body.provider).toEqual({ sort: 'latency' });
    expect(bodies[1].body.reasoning_effort).toBe('low');
    expect(bodies[1].body.reasoning).toBeUndefined();
    expect(bodies[1].body.provider).toBeUndefined();
  });

  it('drops the OpenRouter reasoning object when it is rejected, and keeps latency routing', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}'));
        bodies.push(body);
        if (body.reasoning) {
          return new Response(JSON.stringify({ error: { message: 'reasoning.effort: Invalid value for this model' } }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        return okStream();
      }),
    );
    const router: ResolvedProvider = {
      id: 'or',
      label: 'OpenRouter',
      kind: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'k',
    };
    const res = await openaiChat(req(router, 'google/gemini-3-flash-preview'));
    expect(res.text).toBe('ok');
    // minimal -> low -> omitted (the model rejected both values)
    expect(bodies.map((b) => (b.reasoning as { effort?: string } | undefined)?.effort)).toEqual([
      'minimal',
      'low',
      undefined,
    ]);
    expect(bodies[2].provider).toEqual({ sort: 'latency' });
    // Later turns go straight to no reasoning object.
    await openaiChat(req(router, 'google/gemini-3-flash-preview'));
    expect(bodies).toHaveLength(4);
    expect(bodies[3].reasoning).toBeUndefined();
    expect(bodies[3].provider).toEqual({ sort: 'latency' });
  });

  it('retries once without reasoning_effort when the parameter itself is unsupported, and remembers it', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}'));
        bodies.push(body);
        if (body.reasoning_effort) {
          return new Response(JSON.stringify({ error: { message: 'reasoning_effort is not supported for this model' } }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        return okStream();
      }),
    );
    const res = await openaiChat(req(gemini, 'gemini-2.5-flash'));
    expect(res.text).toBe('ok');
    expect(bodies).toHaveLength(2);
    expect(bodies[0].reasoning_effort).toBe('none');
    expect(bodies[1].reasoning_effort).toBeUndefined();
    // The rejected parameter is not sent again on later turns.
    const res2 = await openaiChat(req(gemini, 'gemini-2.5-flash'));
    expect(res2.text).toBe('ok');
    expect(bodies).toHaveLength(3);
    expect(bodies[2].reasoning_effort).toBeUndefined();
  });

  it('steps down the effort ladder when a value is rejected, then reuses the accepted level', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}'));
        bodies.push(body);
        if (body.reasoning_effort === 'none') {
          return new Response(
            JSON.stringify({ error: { message: 'Invalid value for reasoning_effort: none. Supported values are minimal, low.' } }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }
        return okStream();
      }),
    );
    const res = await openaiChat(req(gemini, 'gemini-2.5-flash'));
    expect(res.text).toBe('ok');
    expect(bodies.map((b) => b.reasoning_effort)).toEqual(['none', 'minimal']);
    // Later turns go straight to the fallback value; the rejected "none" is never tried again.
    await openaiChat(req(gemini, 'gemini-2.5-flash'));
    expect(bodies.map((b) => b.reasoning_effort)).toEqual(['none', 'minimal', 'minimal']);
  });

  it('walks all the way to no reasoning_effort when every level is rejected', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}'));
        bodies.push(body);
        if (body.reasoning_effort) {
          return new Response(
            JSON.stringify({ error: { message: `Invalid value for reasoning_effort: ${String(body.reasoning_effort)}` } }),
            { status: 422, headers: { 'content-type': 'application/json' } },
          );
        }
        return okStream();
      }),
    );
    const res = await openaiChat(req(gemini, 'gemini-3-flash'));
    expect(res.text).toBe('ok');
    // gemini-3-flash starts at "minimal"; rejected values step down to "low", then omit the parameter.
    expect(bodies.map((b) => b.reasoning_effort)).toEqual(['minimal', 'low', undefined]);
    await openaiChat(req(gemini, 'gemini-3-flash'));
    expect(bodies).toHaveLength(4);
    expect(bodies[3].reasoning_effort).toBeUndefined();
  });

  it('turns DeepSeek thinking off on a gateway, and drops the switch if the gateway rejects it', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let rejectThinking = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}'));
        bodies.push(body);
        if (rejectThinking && body.thinking) {
          return new Response(
            JSON.stringify({ error: { message: 'Unsupported parameter: thinking is always on for this model' } }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }
        return okStream();
      }),
    );
    const gateway: ResolvedProvider = {
      id: 'tr',
      label: 'TokenRouter',
      kind: 'openai',
      baseUrl: 'https://api.tokenrouter.com/v1',
      apiKey: 'k',
    };
    await openaiChat(req(gateway, 'deepseek/deepseek-v4.1-flash-1214-free'));
    expect(bodies[0].reasoning_effort).toBe('none');
    expect(bodies[0].thinking).toEqual({ type: 'disabled' });
    // A Pro model keeps low effort and never asks for thinking off.
    await openaiChat(req(gateway, 'deepseek/deepseek-v4-pro'));
    expect(bodies[1].reasoning_effort).toBe('low');
    expect(bodies[1].thinking).toBeUndefined();
    // A gateway that rejects the switch still works, and the switch is not sent again.
    rejectThinking = true;
    const res = await openaiChat(req(gateway, 'deepseek/deepseek-v4.1-flash-1214-free'));
    expect(res.text).toBe('ok');
    expect(bodies[2].thinking).toEqual({ type: 'disabled' });
    expect(bodies[3].thinking).toBeUndefined();
    expect(bodies[3].reasoning_effort).toBe('none');
    await openaiChat(req(gateway, 'deepseek/deepseek-v4.1-flash-1214-free'));
    expect(bodies[4].thinking).toBeUndefined();
    expect(bodies[4].reasoning_effort).toBe('none');
  });

  it('follows a retired-model hint on 404, skipping the old name repeated in the error', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}'));
        bodies.push(body);
        if (body.model === 'gemini-2.5-flash-lite') {
          return new Response(
            JSON.stringify({
              error: { message: 'models/gemini-2.5-flash-lite is not found for this API version, use models/gemini-2.5-flash' },
            }),
            { status: 404, headers: { 'content-type': 'application/json' } },
          );
        }
        return okStream();
      }),
    );
    const res = await openaiChat(req(gemini, 'gemini-2.5-flash-lite'));
    expect(res.text).toBe('ok');
    expect(bodies.map((b) => b.model)).toEqual(['gemini-2.5-flash-lite', 'gemini-2.5-flash']);
    expect(bodies[1].reasoning_effort).toBe('none');
  });
});
