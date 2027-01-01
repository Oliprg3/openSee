import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, ChatResponse, LlmMessage, ResolvedProvider } from '../src/main/providers';

const { chatMock } = vi.hoisted(() => ({ chatMock: vi.fn() }));

vi.mock('../src/main/providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/providers')>();
  return { ...actual, chat: chatMock };
});

import {
  resolveDirectProvider,
  Runner,
  sessionRecap,
  type RunnerHost,
} from '../src/main/runner';
import { MAX_INK_SHAPES, parseInkRequest, type InkBatch, type InkScene } from '../src/shared/ink';
import type { Store } from '../src/main/store';
import {
  DEFAULT_SETTINGS,
  type GuideShow,
  type HistoryRecord,
  type RingState,
  type Settings,
  type ShotInfo,
  type ToolCall,
} from '../src/shared/types';
import { FakeHelper, flush, TEST_INFO, TEST_SHOT } from './helpers';

function reply(text: string, toolCalls: ToolCall[] = []): ChatResponse {
  return { text, toolCalls, stopReason: toolCalls.length ? 'tool_calls' : 'stop' };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function waitFor(cond: () => boolean, timeout = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() - start > timeout) return reject(new Error('waitFor timed out'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function makeHarness(
  settings: Partial<Settings> = {},
  opts: { observe?: (helper: FakeHelper) => void; host?: Partial<RunnerHost> } = {},
) {
  const helper = new FakeHelper();
  opts.observe?.(helper);
  const guides: GuideShow[] = [];
  let guideHidden = 0;
  const inkScenes: InkScene[] = [];
  const rings: RingState[] = [];
  let changedCount = 0;
  const history: HistoryRecord[] = [];
  const store = {
    settings: {
      ...DEFAULT_SETTINGS,
      engine: 'direct',
      providerId: 'p1',
      model: 'test-model',
      confirmRisky: true,
      handsOff: false,
      ...settings,
    } as Settings,
    providers: [
      { id: 'p1', label: 'TestProvider', kind: 'openai' as const, baseUrl: 'https://example.invalid/v1', addedAt: 1 },
      { id: 'p2', label: 'OtherProvider', kind: 'openai' as const, baseUrl: 'https://other.invalid/v1', addedAt: 2 },
    ],
    history,
    getApiKey: (id: string) => (id === 'p1' ? 'sk-test' : id === 'p2' ? 'sk-two' : ''),
    pushHistory(h: HistoryRecord) {
      history.unshift(h);
      if (history.length > 100) history.pop();
    },
  };
  const host: RunnerHost = {
    store: store as unknown as Store,
    helper,
    toDip: (x, y) => ({ x: x / 2, y: y / 2 }),
    showGuide: (g) => guides.push(g),
    hideGuide: () => {
      guideHidden++;
    },
    showInk: (scene) => inkScenes.push(scene),
    changed: () => {
      changedCount++;
    },
    ring: (s) => rings.push(s),
    opencodeEnv: () => ({
      workspaceDir: 'C:\\tmp\\ws',
      mcpServerPath: 'C:\\tmp\\mcp.cjs',
      electronExe: 'C:\\tmp\\openSee.exe',
      bridgeUrl: 'http://127.0.0.1:1',
      bridgeToken: 't',
    }),
    ...(opts.host || {}),
  };
  const runner = new Runner(host);
  return {
    runner,
    store,
    helper,
    guides,
    rings,
    inkScenes,
    history,
    changed: () => changedCount,
    guideHidden: () => guideHidden,
  };
}

let runners: Runner[] = [];
function newRunner(settings: Partial<Settings> = {}) {
  const h = makeHarness(settings);
  runners.push(h.runner);
  return h;
}

beforeEach(() => {
  chatMock.mockReset();
});

afterEach(() => {
  for (const r of runners) r.destroy();
  runners = [];
});

describe('resolveDirectProvider & start validation', () => {
  it('resolves the active provider with its decrypted key', () => {
    const h = makeHarness();
    const r = resolveDirectProvider(h.store as unknown as Store, h.store.settings);
    expect(r.model).toBe('test-model');
    expect(r.provider).toMatchObject({ id: 'p1', label: 'TestProvider', kind: 'openai', apiKey: 'sk-test' });
  });

  it('throws friendly errors for missing configuration', () => {
    const a = makeHarness({ providerId: 'missing' });
    expect(() => resolveDirectProvider(a.store as unknown as Store, a.store.settings)).toThrow(/No API provider is configured/);
    const b = makeHarness({ model: '' });
    expect(() => resolveDirectProvider(b.store as unknown as Store, b.store.settings)).toThrow(/No model selected/);
  });

  it('start rejects empty tasks synchronously', () => {
    const { runner } = newRunner();
    expect(() => runner.start('   ')).toThrow('Type a task first.');
    expect(runner.isActive()).toBe(false);
  });

  it('start rejects a second task while one is running', async () => {
    const { runner } = newRunner();
    const d = deferred<ChatResponse>();
    chatMock.mockReturnValueOnce(d.promise);
    runner.start('First task', 'act');
    expect(runner.isActive()).toBe(true);
    expect(runner.run.status).toBe('running');
    expect(runner.run.task).toBe('First task');
    expect(runner.run.engine).toBe('direct');
    expect(runner.run.model).toBe('test-model');
    expect(runner.run.steps[0]).toMatchObject({ type: 'task', title: 'First task' });
    expect(() => runner.start('Second task', 'act')).toThrow(/already running/);
    runner.stop();
    d.resolve(reply('never used'));
    await waitFor(() => !runner.isActive());
    expect(runner.run.status).toBe('stopped');
  });
});

describe('Runner: ask the user', () => {
  it('pauses in awaiting state, delivers the answer to the engine, and records history', async () => {
    const { runner, history, rings } = newRunner();
    chatMock.mockResolvedValueOnce(reply('', [{ id: 'a1', name: 'ask', args: { question: 'Which folder?', options: ['Desktop', 'Documents'] } }]));
    chatMock.mockResolvedValueOnce(reply('', [{ id: 'f1', name: 'finish', args: { summary: 'Saved to Desktop.', status: 'done' } }]));

    runner.start('Save the file', 'act');
    await waitFor(() => runner.run.status === 'awaiting');

    expect(runner.run.ask).toMatchObject({ kind: 'question', question: 'Which folder?', options: ['Desktop', 'Documents'] });
    expect(runner.run.ask?.id).toBeTruthy();
    expect(runner.isActive()).toBe(true);
    // Wrong pending kind is rejected.
    expect(runner.decideRisk('allow')).toBe(false);
    expect(runner.answerAsk('   ')).toBe(false);

    expect(runner.answerAsk('Desktop')).toBe(true);
    expect(runner.answerAsk('again')).toBe(false);
    await waitFor(() => !runner.isActive());

    expect(runner.run.status).toBe('done');
    expect(runner.run.outcome).toBe('done');
    expect(runner.run.summary).toBe('Saved to Desktop.');
    expect(runner.run.ask).toBeNull();

    const secondReq = chatMock.mock.calls[1][0] as ChatRequest;
    const toolMsg = secondReq.messages.find((m) => m.role === 'tool') as Extract<LlmMessage, { role: 'tool' }>;
    expect(toolMsg.text).toBe('The user answered: Desktop');

    const askStep = runner.run.steps.find((s) => s.type === 'ask');
    expect(askStep?.status).toBe('ok');
    expect(askStep?.detail).toContain('You answered: Desktop');
    expect(runner.run.steps.some((s) => s.type === 'result' && s.title === 'Finished')).toBe(true);

    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      id: runner.run.id,
      task: 'Save the file',
      mode: 'act',
      engine: 'direct',
      model: 'test-model',
      status: 'done',
      summary: 'Saved to Desktop.',
    });
    expect(history[0].steps).toBeGreaterThanOrEqual(1);
    expect(rings[0]).toBe('running');
    expect(rings).toContain('paused');
    expect(rings[rings.length - 1]).toBe('done');
  });

  it('stop() while awaiting a question ends the run as stopped', async () => {
    const { runner, history, rings } = newRunner();
    chatMock.mockResolvedValueOnce(reply('', [{ id: 'a1', name: 'ask', args: { question: 'Continue?' } }]));
    runner.start('Do something', 'act');
    await waitFor(() => runner.run.status === 'awaiting');
    runner.stop();
    await waitFor(() => !runner.isActive());

    expect(runner.run.status).toBe('stopped');
    expect(runner.run.outcome).toBe('stopped');
    expect(runner.run.ask).toBeNull();
    expect(runner.run.steps.some((s) => s.type === 'info' && s.title === 'Stopped by the user')).toBe(true);
    expect(runner.run.steps.find((s) => s.type === 'ask')?.status).toBe('denied');
    expect(history[0].status).toBe('stopped');
    expect(rings[rings.length - 1]).toBe('idle');
  });
});

describe('Runner: risk approval', () => {
  it('asks before a risky click; denying skips the click and lets the agent wrap up', async () => {
    const { runner, helper, history } = newRunner({ confirmRisky: true });
    chatMock.mockResolvedValueOnce(reply('', [{ id: 'c1', name: 'click', args: { x: 10, y: 10, target: 'Delete project' } }]));
    chatMock.mockResolvedValueOnce(reply('', [{ id: 'f1', name: 'finish', args: { summary: 'Stopped before deleting.', status: 'blocked' } }]));

    runner.start('Clean up my projects', 'act');
    await waitFor(() => runner.run.status === 'awaiting');

    expect(runner.run.ask).toMatchObject({ kind: 'risk' });
    expect(runner.run.ask?.question).toContain('Delete project');
    expect(runner.answerAsk('nope')).toBe(false);
    expect(runner.decideRisk('deny')).toBe(true);
    expect(runner.decideRisk('allow')).toBe(false);
    await waitFor(() => !runner.isActive());

    expect(helper.callsOf('click')).toHaveLength(0);
    const riskStep = runner.run.steps.find((s) => s.type === 'risk');
    expect(riskStep?.status).toBe('denied');
    expect(riskStep?.title).toBe('Approve: Delete project');

    const secondReq = chatMock.mock.calls[1][0] as ChatRequest;
    const toolMsg = secondReq.messages.find((m) => m.role === 'tool') as Extract<LlmMessage, { role: 'tool' }>;
    expect(toolMsg.text).toContain('The user denied this action');
    expect(runner.run.status).toBe('done');
    expect(runner.run.outcome).toBe('blocked');
    expect(runner.run.summary).toBe('Stopped before deleting.');
    expect(history[0].status).toBe('blocked');
  });

  it('allowing the risk performs the click once and finishes', async () => {
    const { runner, helper } = newRunner({ confirmRisky: true });
    chatMock.mockResolvedValueOnce(reply('', [{ id: 'c1', name: 'click', args: { x: 10, y: 10, target: 'Send' } }]));
    chatMock.mockResolvedValueOnce(reply('', [{ id: 'f1', name: 'finish', args: { summary: 'Sent.', status: 'done' } }]));

    runner.start('Send the message', 'act');
    await waitFor(() => runner.run.status === 'awaiting');
    expect(runner.decideRisk('allow')).toBe(true);
    await waitFor(() => !runner.isActive());

    expect(helper.callsOf('click')).toHaveLength(1);
    expect(helper.callsOf('click')[0].args).toEqual({ x: 10, y: 10, button: 'left', clicks: 1 });
    expect(runner.run.steps.find((s) => s.type === 'risk')?.status).toBe('ok');
    expect(runner.run.status).toBe('done');
    expect(runner.run.outcome).toBe('done');
  });
});

describe('Runner: pause, resume and stop', () => {
  it('pause holds the engine at the next checkpoint until resume', async () => {
    const { runner, rings } = newRunner();
    const d = deferred<ChatResponse>();
    chatMock.mockReturnValueOnce(d.promise);
    chatMock.mockResolvedValueOnce(reply('', [{ id: 'f1', name: 'finish', args: { summary: 'Resumed fine.', status: 'done' } }]));

    runner.start('Pause test', 'act');
    await waitFor(() => chatMock.mock.calls.length === 1);
    runner.pause();
    expect(runner.run.status).toBe('paused');
    expect(runner.run.pauseReason).toBe('user');
    expect(rings[rings.length - 1]).toBe('paused');

    d.resolve(reply('', [{ id: 'f1', name: 'finish', args: { summary: 'Resumed fine.', status: 'done' } }]));
    await flush(60);
    expect(runner.run.status).toBe('paused');
    expect(runner.isActive()).toBe(true);

    runner.resume();
    expect(runner.run.status).toBe('running');
    expect(runner.run.pauseReason).toBeNull();
    await waitFor(() => !runner.isActive());
    expect(runner.run.status).toBe('done');
    expect(runner.run.summary).toBe('Resumed fine.');
    expect(rings[rings.length - 1]).toBe('done');
  });

  it('stop aborts the in-flight request and finalizes as stopped', async () => {
    const { runner, history } = newRunner();
    let sawAbort = false;
    chatMock.mockImplementationOnce(
      (req: ChatRequest) =>
        new Promise<ChatResponse>((_resolve, reject) => {
          req.signal.addEventListener('abort', () => {
            sawAbort = true;
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          });
        }),
    );
    runner.start('Long task', 'act');
    await waitFor(() => chatMock.mock.calls.length === 1);
    runner.stop();
    await waitFor(() => !runner.isActive());
    expect(sawAbort).toBe(true);
    expect(runner.run.status).toBe('stopped');
    expect(runner.run.outcome).toBe('stopped');
    expect(runner.run.error).toBe('');
    expect(history[0].status).toBe('stopped');
  });

  it('reports engine errors as a failed run', async () => {
    const { runner, history, rings } = newRunner();
    chatMock.mockRejectedValueOnce(new Error('TestProvider rejected the API key'));
    runner.start('Will fail', 'act');
    await waitFor(() => !runner.isActive());
    expect(runner.run.status).toBe('error');
    expect(runner.run.outcome).toBe('failed');
    expect(runner.run.error).toContain('rejected the API key');
    expect(runner.run.steps.some((s) => s.type === 'error' && s.detail?.includes('rejected the API key'))).toBe(true);
    expect(history[0].status).toBe('error');
    expect(rings[rings.length - 1]).toBe('error');
  });
});

describe('Runner: hands-off protection', () => {
  it('auto-pauses when the user starts using the computer mid-run', async () => {
    const { runner, helper, rings } = newRunner({ handsOff: true });
    chatMock.mockImplementationOnce(
      (req: ChatRequest) =>
        new Promise<ChatResponse>((_resolve, reject) => {
          req.signal.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          });
        }),
    );
    helper.infoData = { ...TEST_INFO, idleMs: 5, foreground: { hwnd: 2, title: 'Browser', process: 'chrome' } };
    runner.start('Work in the background', 'act');
    await waitFor(() => runner.run.status === 'paused', 4000);
    expect(runner.run.pauseReason).toBe('hands-off');
    expect(runner.run.status).toBe('paused');
    expect(rings[rings.length - 1]).toBe('paused');
    runner.stop();
    await waitFor(() => !runner.isActive());
    expect(runner.run.status).toBe('stopped');
  });

  it('ignores activity when hands-off protection is disabled', async () => {
    const { runner, helper } = newRunner({ handsOff: false });
    const d = deferred<ChatResponse>();
    chatMock.mockReturnValueOnce(d.promise);
    helper.infoData = { ...TEST_INFO, idleMs: 0 };
    runner.start('Quiet task', 'act');
    await flush(1900);
    expect(runner.run.status).toBe('running');
    runner.stop();
    d.resolve(reply('late'));
    await waitFor(() => !runner.isActive());
  });
});

describe('Runner: helpers', () => {
  it('highlight converts physical pixels to DIP through the host', () => {
    const { runner, guides, guideHidden } = newRunner();
    runner.highlight(400, 300, 'Click here');
    expect(guides).toEqual([{ x: 200, y: 150, label: 'Click here' }]);
    void guideHidden;
  });

  it('helper proxy restores focus from our own process before physical input', async () => {
    const { runner, helper } = newRunner();
    helper.infoData = { ...TEST_INFO, foreground: { hwnd: 3, title: 'openSee', process: 'node' } };
    await runner.helper.click({ x: 5, y: 6 });
    const names = helper.names();
    expect(names.indexOf('restore')).toBeGreaterThanOrEqual(0);
    expect(names.indexOf('restore')).toBeLessThan(names.indexOf('click'));
    // info → restore → click
    expect(names.filter((n) => n === 'info').length).toBeGreaterThanOrEqual(1);

    helper.calls = [];
    helper.infoData = { ...TEST_INFO, foreground: { hwnd: 4, title: 'Notes', process: 'notepad' } };
    await runner.helper.click({ x: 7, y: 8 });
    expect(helper.callsOf('restore')).toHaveLength(0);
    expect(helper.callsOf('click')).toHaveLength(1);
  });

  it('helper proxy exposes observe only when the underlying helper supports it, hiding windows around it', async () => {
    const plain = newRunner();
    expect(typeof plain.runner.helper.observe).toBe('undefined');

    const events: string[] = [];
    const h = makeHarness(
      {},
      {
        observe: (helper) => {
          helper.observe = async (o) => {
            helper.calls.push({ name: 'observe', ...(o !== undefined ? { args: o } : {}) });
            // Simulate real helper work so the accounted metric is deterministic even on fast machines.
            await new Promise((resolve) => setTimeout(resolve, 12));
            return { shot: { ...helper.shotData }, info: { ...helper.infoData }, uia: { ...helper.uiaData } };
          };
        },
        host: {
          hideForCapture: () => events.push('hide'),
          showAfterCapture: () => events.push('show'),
        },
      },
    );
    runners.push(h.runner);
    expect(typeof h.runner.helper.observe).toBe('function');
    const obs = await h.runner.helper.observe!({ includeUi: true, maxElements: 40 });
    expect(events).toEqual(['hide', 'show']);
    expect(obs.shot).toEqual(TEST_SHOT);
    expect(h.helper.callsOf('observe')).toHaveLength(1);
    expect(h.helper.callsOf('observe')[0].args).toEqual({ includeUi: true, maxElements: 40 });
    const metrics = (h.runner as unknown as { metrics: { observeMs: number } }).metrics;
    expect(metrics.observeMs).toBeGreaterThanOrEqual(8);
  });

  it('helper proxy shows openSee windows again even when observe fails', async () => {
    const events: string[] = [];
    const h = makeHarness(
      {},
      {
        observe: (helper) => {
          helper.observe = async () => {
            throw new Error('observe boom');
          };
        },
        host: {
          hideForCapture: () => events.push('hide'),
          showAfterCapture: () => events.push('show'),
        },
      },
    );
    runners.push(h.runner);
    await expect(h.runner.helper.observe!({})).rejects.toThrow('observe boom');
    expect(events).toEqual(['hide', 'show']);
  });

  it('helper proxy forwards the background screen watch methods as passive calls', async () => {
    const plain = newRunner();
    expect(typeof plain.runner.helper.watchStart).toBe('undefined');
    expect(typeof plain.runner.helper.watchStop).toBe('undefined');
    expect(typeof plain.runner.helper.watchState).toBe('undefined');

    const events: string[] = [];
    const watchState = {
      running: true,
      version: 2,
      lastChangeAt: 1_000,
      lastChangeAgeMs: 50,
      score: 3,
      samples: 4,
      cols: 80,
      rows: 45,
    };
    const receivers: unknown[] = [];
    const h = makeHarness(
      {},
      {
        observe: (helper) => {
          helper.watchStart = async function (this: FakeHelper, opts) {
            receivers.push(this);
            this.calls.push({ name: 'watchStart', args: opts });
            return { running: true };
          };
          helper.watchStop = async function (this: FakeHelper) {
            receivers.push(this);
            this.calls.push({ name: 'watchStop' });
            return { running: false };
          };
          helper.watchState = async function (this: FakeHelper) {
            receivers.push(this);
            this.calls.push({ name: 'watchState' });
            return watchState;
          };
        },
        host: {
          hideForCapture: () => events.push('hide'),
          showAfterCapture: () => events.push('show'),
        },
      },
    );
    runners.push(h.runner);
    expect(typeof h.runner.helper.watchStart).toBe('function');
    expect(typeof h.runner.helper.watchStop).toBe('function');
    expect(typeof h.runner.helper.watchState).toBe('function');

    await expect(
      h.runner.helper.watchStart!({ intervalMs: 120, cols: 64, rows: 36, threshold: 2 }),
    ).resolves.toEqual({ running: true });
    await expect(h.runner.helper.watchState!()).resolves.toEqual(watchState);
    await expect(h.runner.helper.watchStop!()).resolves.toEqual({ running: false });

    // Watch calls are passive: no focus restore, no window hiding, no extra info queries.
    expect(receivers).toEqual([h.helper, h.helper, h.helper]);
    expect(h.helper.names()).toEqual(['watchStart', 'watchState', 'watchStop']);
    expect(h.helper.callsOf('watchStart')[0].args).toEqual({ intervalMs: 120, cols: 64, rows: 36, threshold: 2 });
    expect(events).toEqual([]);
  });

  it('warms the provider connection before the direct engine calls the model', async () => {
    const order: string[] = [];
    const prewarmed: ResolvedProvider[] = [];
    const h = makeHarness(
      {},
      {
        host: {
          prewarmChat: (p) => {
            prewarmed.push(p);
            order.push('prewarm');
          },
        },
      },
    );
    runners.push(h.runner);
    chatMock.mockImplementationOnce(async () => {
      order.push('chat');
      return finishCall('f1', 'Screen explained.');
    });
    h.runner.start('Explain this screen', 'act');
    await waitFor(() => !h.runner.isActive());
    expect(h.runner.run.status).toBe('done');
    expect(order).toEqual(['prewarm', 'chat']);
    expect(prewarmed).toHaveLength(1);
    expect(prewarmed[0]).toMatchObject({
      id: 'p1',
      label: 'TestProvider',
      kind: 'openai',
      baseUrl: 'https://example.invalid/v1',
      apiKey: 'sk-test',
    });
  });

  it('keeps running when the prewarm hook throws', async () => {
    const h = makeHarness(
      {},
      {
        host: {
          prewarmChat: () => {
            throw new Error('warm-up failed');
          },
        },
      },
    );
    runners.push(h.runner);
    chatMock.mockResolvedValueOnce(finishCall('f1', 'Still done.'));
    h.runner.start('Explain this screen', 'act');
    await waitFor(() => !h.runner.isActive());
    expect(h.runner.run.status).toBe('done');
    expect(h.runner.run.summary).toBe('Still done.');
  });

  it('emits throttled state changes when steps are added', async () => {
    const { runner, changed } = newRunner();
    const before = changed();
    runner.addStep({ type: 'info', title: 'hello' });
    runner.addStep({ type: 'info', title: 'world' });
    expect(changed()).toBe(before);
    await flush(80);
    expect(changed()).toBe(before + 1);
    expect(runner.run.steps.map((s) => s.title)).toEqual(['hello', 'world']);
  });
});

function textOf(m: LlmMessage): string {
  if (m.role === 'tool') return m.text;
  if (typeof m.content === 'string') return m.content;
  return m.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
}

function finishCall(id: string, summary: string): ChatResponse {
  return reply('', [{ id, name: 'finish', args: { summary, status: 'done' } }]);
}

/** Queue one engine turn and snapshot the request as it was sent (the engine keeps mutating messages). */
function onceSent(sent: ChatRequest[], resp: ChatResponse | Error): void {
  chatMock.mockImplementationOnce(async (req: ChatRequest) => {
    sent.push({ ...req, messages: structuredClone(req.messages) });
    if (resp instanceof Error) throw resp;
    return resp;
  });
}

describe('Runner: follow-up sessions', () => {
  it('reuses the previous conversation for a follow-up and starts fresh for a new task', async () => {
    const { runner } = newRunner();
    const sent: ChatRequest[] = [];
    onceSent(sent, finishCall('f1', 'First done.'));
    runner.start('First task', 'act');
    await waitFor(() => !runner.isActive());
    expect(runner.run.status).toBe('done');
    expect(runner.run.summary).toBe('First done.');

    onceSent(sent, reply('Followed up.'));
    runner.start('Now click Save', 'act', { followUp: true });
    await waitFor(() => !runner.isActive());
    expect(sent).toHaveLength(2);

    const msgs = sent[1].messages;
    // Stored turn: user task, assistant finish call, tool result, closing summary + new follow-up user turn.
    expect(msgs).toHaveLength(5);
    expect(msgs[0].role).toBe('user');
    expect(textOf(msgs[0])).toContain('First task');
    expect(textOf(msgs[0])).not.toContain('attached below');
    expect(msgs[1]).toMatchObject({
      role: 'assistant',
      toolCalls: [{ id: 'f1', name: 'finish', args: { summary: 'First done.', status: 'done' } }],
    });
    expect(msgs[2]).toMatchObject({ role: 'tool', toolCallId: 'f1', name: 'finish' });
    expect((msgs[2] as Extract<LlmMessage, { role: 'tool' }>).image).toBeUndefined();
    expect(msgs[3]).toEqual({ role: 'assistant', content: 'First done.', toolCalls: [] });
    const last = msgs[4];
    expect(last.role).toBe('user');
    expect(textOf(last)).toContain('Now click Save');
    expect(textOf(last)).toContain('This is a follow-up to the earlier conversation above');
    expect(last.role === 'user' && Array.isArray(last.content) && last.content.some((p) => p.type === 'image')).toBe(true);
    expect(runner.run.summary).toBe('Followed up.');

    // A fresh task (no followUp flag) gets no earlier conversation.
    onceSent(sent, reply('Fresh answer.'));
    runner.start('Unrelated task', 'act');
    await waitFor(() => !runner.isActive());
    expect(sent).toHaveLength(3);
    const freshReq = sent[2];
    expect(freshReq.messages).toHaveLength(1);
    expect(textOf(freshReq.messages[0])).toContain('Unrelated task');
    expect(textOf(freshReq.messages[0])).not.toContain('This is a follow-up');
    expect(textOf(freshReq.messages[0])).not.toContain('First task');
  });

  it('starts fresh when the model changed since the last run', async () => {
    const { runner, store } = newRunner();
    const sent: ChatRequest[] = [];
    onceSent(sent, finishCall('f1', 'Done one.'));
    runner.start('First task', 'act');
    await waitFor(() => !runner.isActive());

    store.settings.model = 'other-model';
    onceSent(sent, reply('Other model answer.'));
    runner.start('Continue', 'act', { followUp: true });
    await waitFor(() => !runner.isActive());
    expect(sent).toHaveLength(2);
    const req = sent[1];
    expect(req.model).toBe('other-model');
    expect(req.messages).toHaveLength(1);
    expect(textOf(req.messages[0])).not.toContain('This is a follow-up');
  });

  it('starts fresh when the provider changed since the last run', async () => {
    const { runner, store } = newRunner();
    const sent: ChatRequest[] = [];
    onceSent(sent, finishCall('f1', 'Done one.'));
    runner.start('First task', 'act');
    await waitFor(() => !runner.isActive());

    store.settings.providerId = 'p2';
    onceSent(sent, reply('Other provider answer.'));
    runner.start('Continue', 'act', { followUp: true });
    await waitFor(() => !runner.isActive());
    expect(sent).toHaveLength(2);
    const req = sent[1];
    expect(req.provider.id).toBe('p2');
    expect(req.messages).toHaveLength(1);
    expect(textOf(req.messages[0])).not.toContain('This is a follow-up');
  });

  it('resetSession forgets the conversation for the next follow-up', async () => {
    const { runner } = newRunner();
    const sent: ChatRequest[] = [];
    onceSent(sent, finishCall('f1', 'Done one.'));
    runner.start('First task', 'act');
    await waitFor(() => !runner.isActive());
    runner.resetSession();
    onceSent(sent, reply('Fresh.'));
    runner.start('Later', 'act', { followUp: true });
    await waitFor(() => !runner.isActive());
    expect(sent).toHaveLength(2);
    expect(sent[1].messages).toHaveLength(1);
  });

  it('stopping a run discards the stored conversation', async () => {
    const { runner } = newRunner();
    const sent: ChatRequest[] = [];
    onceSent(sent, finishCall('f1', 'Done one.'));
    runner.start('First task', 'act');
    await waitFor(() => !runner.isActive());

    // A follow-up that gets stopped mid-request.
    const abortable = (req: ChatRequest) =>
      new Promise<ChatResponse>((_resolve, reject) => {
        sent.push({ ...req, messages: structuredClone(req.messages) });
        req.signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      });
    chatMock.mockImplementationOnce(abortable);
    runner.start('Long follow-up', 'act', { followUp: true });
    await waitFor(() => sent.length === 2);
    // The stopped follow-up did see the earlier conversation while it was running.
    expect(sent[1].messages).toHaveLength(5);
    runner.stop();
    await waitFor(() => !runner.isActive());
    expect(runner.run.status).toBe('stopped');

    onceSent(sent, reply('Fresh start.'));
    runner.start('After stop', 'act', { followUp: true });
    await waitFor(() => !runner.isActive());
    expect(sent).toHaveLength(3);
    expect(sent[2].messages).toHaveLength(1);
  });

  it('keeps the previous conversation when a follow-up fails', async () => {
    const { runner } = newRunner();
    const sent: ChatRequest[] = [];
    onceSent(sent, finishCall('f1', 'Done one.'));
    runner.start('First task', 'act');
    await waitFor(() => !runner.isActive());

    onceSent(sent, new Error('Temporary outage'));
    runner.start('Failing follow-up', 'act', { followUp: true });
    await waitFor(() => !runner.isActive());
    expect(runner.run.status).toBe('error');

    onceSent(sent, reply('Recovered.'));
    runner.start('Try again', 'act', { followUp: true });
    await waitFor(() => !runner.isActive());
    expect(sent).toHaveLength(3);
    const req = sent[2];
    expect(req.messages).toHaveLength(5);
    expect(req.messages[3]).toEqual({ role: 'assistant', content: 'Done one.', toolCalls: [] });
    expect(textOf(req.messages[4])).toContain('Try again');
  });

  it('plans web searches on the local fast path without calling a model', async () => {
    const { runner, helper } = newRunner();
    runner.start('search for openSee latency', 'act');
    await waitFor(() => !runner.isActive());
    expect(runner.run.status).toBe('done');
    expect(chatMock).not.toHaveBeenCalled();
    expect(helper.callsOf('open')).toHaveLength(1);
    expect(helper.callsOf('open')[0].args).toEqual({
      target: 'https://www.google.com/search?q=openSee%20latency',
    });
  });

  it('paints a known scene in Paint on the local fast path without calling a model', async () => {
    const { runner, helper } = makeHarness({}, {
      observe: (h) => {
        h.canvas = async () => ({ found: true, x: 120, y: 160, w: 800, h: 600 });
      },
    });
    runners.push(runner);
    runner.start('open paint and draw a house', 'act');
    await waitFor(() => !runner.isActive());
    expect(runner.run.status).toBe('done');
    expect(runner.run.summary).toBe('Opened Paint and painted a house.');
    expect(chatMock).not.toHaveBeenCalled();
    expect(helper.callsOf('open')[0].args).toEqual({ target: 'Paint' });
    const draws = helper.callsOf('draw');
    expect(draws).toHaveLength(1);
    const shapes = (draws[0].args as { shapes: unknown[] }).shapes;
    expect(shapes.length).toBeGreaterThan(10);
  });

  it('pastes a full-color picture into Paint through the clipboard on the fast path', async () => {
    let pastedHeader = '';
    let pastedPath = '';
    let fileExisted = false;
    const { runner, helper } = makeHarness({}, {
      observe: (h) => {
        h.canvas = async () => ({ found: true, x: 120, y: 160, w: 800, h: 600 });
        h.clipboardImage = async (args) => {
          pastedPath = args.path;
          fileExisted = existsSync(args.path);
          pastedHeader = readFileSync(args.path).toString('ascii', 0, 2);
          return { ok: true };
        };
      },
    });
    runners.push(runner);
    runner.start('open paint and draw a house', 'act');
    await waitFor(() => !runner.isActive());
    expect(runner.run.status).toBe('done');
    expect(runner.run.summary).toBe('Opened Paint and painted a house.');
    expect(chatMock).not.toHaveBeenCalled();
    expect(fileExisted).toBe(true);
    expect(pastedHeader).toBe('BM');
    expect(helper.callsOf('draw')).toHaveLength(0);
    expect(helper.callsOf('key').map((c) => (c.args as { vks: number[] }).vks)).toEqual([
      [0x11, 0x56],
      [0x0d],
      [0x11, 0x44],
    ]);
    // The temporary BMP file is removed after the paste.
    expect(pastedPath).toContain('opensee-paint-');
    expect(existsSync(pastedPath)).toBe(false);
  });

  it('falls back to the AI engine when Paint has no detectable canvas', async () => {
    const { runner, helper } = makeHarness({}, {
      observe: (h) => {
        h.canvas = async () => ({ found: false, x: 0, y: 0, w: 0, h: 0 });
      },
    });
    runners.push(runner);
    const sent: ChatRequest[] = [];
    onceSent(sent, finishCall('f1', 'Painted with the model.'));
    runner.start('draw a house in Paint', 'act');
    await waitFor(() => !runner.isActive());
    expect(sent).toHaveLength(1);
    expect(helper.callsOf('draw')).toHaveLength(0);
  });

  it('stores an empty conversation after a fast-path run so the next task starts clean', async () => {
    const { runner, helper } = newRunner();
    const sent: ChatRequest[] = [];
    runner.start('press ctrl+s', 'act');
    await waitFor(() => !runner.isActive());
    expect(runner.run.status).toBe('done');
    expect(runner.run.summary).toBe('Pressed ctrl+s.');
    expect(chatMock).not.toHaveBeenCalled();
    expect(helper.callsOf('key')).toHaveLength(1);
    expect(helper.callsOf('key')[0].args).toEqual({ vks: [0x11, 0x53] });

    onceSent(sent, reply('Fresh AI answer.'));
    runner.start('Now explain this screen', 'act', { followUp: true });
    await waitFor(() => !runner.isActive());
    expect(sent).toHaveLength(1);
    const req = sent[0];
    expect(req.messages).toHaveLength(1);
    expect(textOf(req.messages[0])).toContain('Now explain this screen');
  });

  it('matches the session against the configured model, not the smart-routed model', async () => {
    const { runner } = newRunner({ fastPath: false, smartRouting: true, fastModel: 'fast-model' });
    const sent: ChatRequest[] = [];
    onceSent(sent, finishCall('f1', 'Routed done.'));
    runner.start('Open the Calculator', 'act');
    await waitFor(() => !runner.isActive());
    expect(sent).toHaveLength(1);
    expect(sent[0].model).toBe('fast-model');
    expect(runner.run.model).toBe('fast-model');

    onceSent(sent, reply('Second answer.'));
    runner.start('Open the Calculator', 'act', { followUp: true });
    await waitFor(() => !runner.isActive());
    expect(sent).toHaveLength(2);
    expect(sent[1].model).toBe('fast-model');
    expect(sent[1].messages).toHaveLength(5);
  });
});

describe('sessionRecap', () => {
  it('returns an empty string when there is nothing to recap', () => {
    expect(sessionRecap({ lastTask: '   ', lastSummary: '' })).toBe('');
    expect(sessionRecap({ lastTask: '', lastSummary: '  \n ' })).toBe('');
  });

  it('includes the previous task and summary and clips long text', () => {
    const recap = sessionRecap({
      lastTask: `  Open\nNotepad  ${'a'.repeat(400)}`,
      lastSummary: `Typed text ${'b'.repeat(600)}`,
    });
    expect(recap.startsWith('This is a follow-up to an earlier task in this app (its session is not available here).')).toBe(true);
    // Whitespace collapsed to single spaces; 413 chars clipped to 299 + ellipsis.
    expect(recap).toContain(`Previous task: Open Notepad ${'a'.repeat(286)}…`);
    // 611 chars clipped to 499 + ellipsis.
    expect(recap).toContain(`What was done: Typed text ${'b'.repeat(488)}…`);
    expect(recap.endsWith('Continue from the current screen state and do not redo steps that are already finished.')).toBe(true);
  });

  it('omits missing parts and prints short text verbatim', () => {
    expect(sessionRecap({ lastTask: 'Only task', lastSummary: '' })).toBe(
      'This is a follow-up to an earlier task in this app (its session is not available here).\n' +
        'Previous task: Only task\n' +
        'Continue from the current screen state and do not redo steps that are already finished.',
    );
    expect(sessionRecap({ lastTask: '', lastSummary: 'Only summary' })).toBe(
      'This is a follow-up to an earlier task in this app (its session is not available here).\n' +
        'What was done: Only summary\n' +
        'Continue from the current screen state and do not redo steps that are already finished.',
    );
  });
});

describe('Runner: ink annotations', () => {
  function ink(raw: unknown): InkBatch {
    const res = parseInkRequest(raw);
    if (!res.ok) throw new Error(res.error);
    return res.batch;
  }

  it('maps screenshot pixels to global DIP and keeps kinds, colors and labels', () => {
    const { runner, inkScenes } = newRunner();
    const result = runner.annotate(
      ink({
        shapes: [
          { type: 'circle', x: 100, y: 100, w: 80, h: 40, color: 'aqua', label: 'Click here' },
          { type: 'arrow', fromX: 200, fromY: 200, toX: 300, toY: 200 },
          { type: 'rect', x: 20, y: 30, w: 100, h: 50 },
          { type: 'path', points: [{ x: 10, y: 10 }, { x: 20, y: 40 }, { x: 30, y: 10 }], closed: true },
          { type: 'text', x: 400, y: 300, text: 'Note' },
          { type: 'marker', x: 500, y: 400 },
        ],
      }),
      TEST_SHOT,
    );
    expect(result).toEqual({ added: 6, removed: 0, cleared: false, total: 6, changed: true });
    expect(inkScenes).toHaveLength(1);
    const scene = inkScenes[0];
    expect(scene.rev).toBe(1);
    expect(scene.shapes).toEqual([
      { id: 'ink_1', kind: 'circle', cx: 70, cy: 60, rx: 20, ry: 10, color: 'aqua', label: 'Click here' },
      { id: 'ink_2', kind: 'arrow', x1: 100, y1: 100, x2: 150, y2: 100, color: 'coral' },
      { id: 'ink_3', kind: 'rect', x: 10, y: 15, w: 50, h: 25, radius: 6, color: 'coral' },
      {
        id: 'ink_4',
        kind: 'path',
        points: [{ x: 5, y: 5 }, { x: 10, y: 20 }, { x: 15, y: 5 }],
        closed: true,
        color: 'coral',
      },
      { id: 'ink_5', kind: 'text', x: 200, y: 150, text: 'Note', color: 'coral' },
      { id: 'ink_6', kind: 'marker', x: 250, y: 200, n: 1, color: 'coral' },
    ]);
  });

  it('honours downscaled screenshots and offset origins for points and lengths', () => {
    const { runner, inkScenes } = newRunner();
    const scaled: ShotInfo = {
      ...TEST_SHOT,
      originX: 100,
      originY: 50,
      screenW: 1920,
      screenH: 1080,
      imgW: 1280,
      imgH: 720,
      scale: 0.5,
    };
    const circle = runner.annotate(
      ink({ shapes: [{ type: 'circle', x: 100, y: 200, w: 40, h: 20 }] }),
      scaled,
    );
    expect(circle.added).toBe(1);
    // Screenshot center (120, 210) → physical (340, 470) → DIP (170, 235); radius 20/10 px at 0.5 scale = 40/20 physical = 20/10 DIP.
    expect(inkScenes[0].shapes[0]).toEqual({
      id: 'ink_1',
      kind: 'circle',
      cx: 170,
      cy: 235,
      rx: 20,
      ry: 10,
      color: 'coral',
    });

    runner.annotate(ink({ shapes: [{ type: 'rect', x: 100, y: 200, w: 40, h: 20 }] }), scaled);
    // Corner-to-corner DIP box 40×20, with the default 5-pixel corner radius staying 5 DIP at 0.5 screenshot scale.
    expect(inkScenes[1].shapes[1]).toEqual({
      id: 'ink_2',
      kind: 'rect',
      x: 150,
      y: 225,
      w: 40,
      h: 20,
      radius: 5,
      color: 'coral',
    });
  });

  it('appends, auto-numbers markers, replaces and clears with monotonically increasing revisions', () => {
    const { runner, inkScenes } = newRunner();
    const m = (x: number) => ink({ shapes: [{ type: 'marker', x, y: 10 }] });

    expect(runner.annotate(m(10), TEST_SHOT)).toMatchObject({ added: 1, removed: 0, total: 1, changed: true });
    expect(runner.annotate(m(20), TEST_SHOT)).toMatchObject({ added: 1, removed: 0, total: 2, changed: true });
    expect(inkScenes.map((s) => s.rev)).toEqual([1, 2]);
    expect(inkScenes[1].shapes.map((s) => (s.kind === 'marker' ? s.n : 0))).toEqual([1, 2]);

    // Replace wipes the existing scene and restarts auto-numbering, with fresh ids.
    const replaced = runner.annotate(
      ink({
        replace: true,
        shapes: [
          { type: 'circle', cx: 50, cy: 50, r: 10 },
          { type: 'marker', x: 30, y: 30 },
        ],
      }),
      TEST_SHOT,
    );
    expect(replaced).toEqual({ added: 2, removed: 2, cleared: true, total: 2, changed: true });
    expect(inkScenes).toHaveLength(3);
    expect(inkScenes[2].rev).toBe(3);
    expect(inkScenes[2].shapes.map((s) => s.id)).toEqual(['ink_3', 'ink_4']);
    expect(inkScenes[2].shapes[1]).toMatchObject({ kind: 'marker', n: 1, x: 15, y: 15 });

    // Clear-only erases everything; clearing an empty scene changes nothing and sends nothing.
    const cleared = runner.annotate(ink({ clear: true }), null);
    expect(cleared).toEqual({ added: 0, removed: 2, cleared: true, total: 0, changed: true });
    expect(inkScenes).toHaveLength(4);
    expect(inkScenes[3]).toEqual({ rev: 4, shapes: [] });
    const noop = runner.annotate(ink({ clear: true }), null);
    expect(noop).toEqual({ added: 0, removed: 0, cleared: false, total: 0, changed: false });
    expect(inkScenes).toHaveLength(4);
    expect(runner.annotate(ink({ shapes: [] }), null)).toEqual({
      added: 0,
      removed: 0,
      cleared: false,
      total: 0,
      changed: false,
    });
    expect(inkScenes).toHaveLength(4);
  });

  it('caps the scene at MAX_INK_SHAPES by dropping the oldest annotations', () => {
    const { runner, inkScenes } = newRunner();
    const circles = (offset: number) =>
      ink({
        shapes: Array.from({ length: 40 }, (_, i) => ({ type: 'circle', cx: offset + i, cy: 50, r: 5 })),
      });
    expect(runner.annotate(circles(0), TEST_SHOT)).toMatchObject({ added: 40, removed: 0, total: 40 });
    expect(runner.annotate(circles(100), TEST_SHOT)).toMatchObject({ added: 40, removed: 0, total: 80 });
    const overflow = runner.annotate(
      ink({ shapes: [{ type: 'line', fromX: 0, fromY: 0, toX: 20, toY: 20 }] }),
      TEST_SHOT,
    );
    expect(overflow).toEqual({ added: 1, removed: 1, cleared: false, total: MAX_INK_SHAPES, changed: true });
    const scene = inkScenes[inkScenes.length - 1];
    expect(scene.rev).toBe(3);
    expect(scene.shapes).toHaveLength(MAX_INK_SHAPES);
    // Only the very first circle (screenshot cx=0 → DIP 0) was dropped; the line is the newest shape.
    expect(scene.shapes[0]).toMatchObject({ kind: 'circle', cx: 0.5, cy: 25 });
    expect(scene.shapes[scene.shapes.length - 1]).toMatchObject({ kind: 'line', x1: 0, y1: 0, x2: 10, y2: 10 });
    expect(new Set(scene.shapes.map((s) => s.id)).size).toBe(MAX_INK_SHAPES);
  });

  it('requires a screenshot for shapes, while clear-only works without one', () => {
    const { runner, inkScenes } = newRunner();
    expect(() => runner.annotate(ink({ shapes: [{ type: 'marker', x: 1, y: 2 }] }), null)).toThrow(
      /screenshot is needed/,
    );
    expect(inkScenes).toHaveLength(0);
    expect(runner.annotate(ink({ clear: true }), null)).toEqual({
      added: 0,
      removed: 0,
      cleared: false,
      total: 0,
      changed: false,
    });
    expect(inkScenes).toHaveLength(0);
    runner.annotate(ink({ shapes: [{ type: 'marker', x: 1, y: 2 }] }), TEST_SHOT);
    expect(runner.annotate(ink({ clear: true }), null)).toMatchObject({ removed: 1, cleared: true, total: 0 });
    expect(inkScenes[inkScenes.length - 1]).toMatchObject({ shapes: [] });
  });

  it('draws ink through the annotate tool in a real run, keeps it after finish, and clears it for the next task', async () => {
    const { runner, helper, inkScenes } = newRunner();
    const sent: ChatRequest[] = [];
    onceSent(
      sent,
      reply('', [
        {
          id: 'a1',
          name: 'annotate',
          args: {
            shapes: [
              { type: 'circle', cx: 640, cy: 360, r: 50, label: 'Look here' },
              { type: 'marker', x: 700, y: 400 },
            ],
          },
        },
      ]),
    );
    onceSent(sent, finishCall('f1', 'Circled the middle of the screen.'));

    runner.start('Circle the middle', 'act');
    await waitFor(() => !runner.isActive());
    expect(runner.run.status).toBe('done');
    expect(sent).toHaveLength(2);

    // The tool result carried text only (no image) and annotate took no extra screenshot.
    const toolMsg = sent[1].messages.find((m) => m.role === 'tool') as Extract<LlmMessage, { role: 'tool' }>;
    expect(toolMsg.name).toBe('annotate');
    expect(toolMsg.text).toContain('Drew 2 annotations over the user\'s screen.');
    expect(toolMsg.text).toContain('No screenshot was taken');
    expect(toolMsg.image).toBeUndefined();
    expect(helper.callsOf('shot')).toHaveLength(1);

    expect(inkScenes).toHaveLength(1);
    expect(inkScenes[0].shapes).toEqual([
      { id: 'ink_1', kind: 'circle', cx: 320, cy: 180, rx: 25, ry: 25, color: 'coral', label: 'Look here' },
      { id: 'ink_2', kind: 'marker', x: 350, y: 200, n: 1, color: 'coral' },
    ]);
    // Finishing leaves the ink on screen.
    expect(inkScenes[inkScenes.length - 1].shapes).toHaveLength(2);

    // Starting a brand-new task wipes the scene before anything else happens.
    onceSent(sent, finishCall('f2', 'Fresh start.'));
    runner.start('Next task', 'act');
    expect(inkScenes).toHaveLength(2);
    expect(inkScenes[1].shapes).toEqual([]);
    expect(inkScenes[1].rev).toBeGreaterThan(inkScenes[0].rev);
    await waitFor(() => !runner.isActive());
    expect(inkScenes).toHaveLength(2);
  });

  it('keeps ink when a run is stopped and clears it on resetSession and destroy', async () => {
    const { runner, inkScenes } = newRunner();
    chatMock.mockImplementationOnce(
      (req: ChatRequest) =>
        new Promise<ChatResponse>((_resolve, reject) => {
          req.signal.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          });
        }),
    );
    runner.start('Long task', 'act');
    await waitFor(() => chatMock.mock.calls.length === 1);
    runner.annotate(ink({ shapes: [{ type: 'arrow', fromX: 10, fromY: 10, toX: 100, toY: 80 }] }), TEST_SHOT);
    expect(inkScenes).toHaveLength(1);
    runner.stop();
    await waitFor(() => !runner.isActive());
    expect(runner.run.status).toBe('stopped');
    expect(inkScenes).toHaveLength(1);
    expect(inkScenes[0].shapes).toHaveLength(1);

    runner.resetSession();
    expect(inkScenes).toHaveLength(2);
    expect(inkScenes[1].shapes).toEqual([]);
    expect(inkScenes[1].rev).toBe(2);

    runner.annotate(ink({ shapes: [{ type: 'marker', x: 5, y: 5 }] }), TEST_SHOT);
    expect(inkScenes).toHaveLength(3);
    expect(inkScenes[2].shapes).toHaveLength(1);
    runner.resetSession();
    expect(inkScenes).toHaveLength(4);
    runner.annotate(ink({ shapes: [{ type: 'marker', x: 5, y: 5 }] }), TEST_SHOT);
    expect(inkScenes).toHaveLength(5);
    runner.destroy();
    expect(inkScenes).toHaveLength(6);
    expect(inkScenes[5].shapes).toEqual([]);
    // Destroying again (or clearing an empty scene) does not broadcast.
    runner.destroy();
    expect(inkScenes).toHaveLength(6);
  });
});
