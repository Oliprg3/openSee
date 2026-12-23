import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, ChatResponse, LlmMessage, ResolvedProvider } from '../src/main/providers';

const { chatMock } = vi.hoisted(() => ({ chatMock: vi.fn() }));

vi.mock('../src/main/providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/providers')>();
  return { ...actual, chat: chatMock };
});

import {
  pruneImages,
  runDirectEngine,
  sanitizeHistory,
  stripHistoryImages,
  type DirectEngineCtx,
} from '../src/main/engine/direct';
import { LlmError } from '../src/main/providers';
import { TOOL_DEFS } from '../src/shared/tools';
import type { ToolCall } from '../src/shared/types';
import { FakeHelper, FakeRun } from './helpers';

const PROVIDER: ResolvedProvider = {
  id: 'p1',
  label: 'TestProvider',
  kind: 'openai',
  baseUrl: 'https://example.invalid/v1',
  apiKey: 'sk-test',
};

function reply(text: string, toolCalls: ToolCall[] = []): ChatResponse {
  return { text, toolCalls, stopReason: toolCalls.length ? 'tool_calls' : 'stop' };
}

/** Snapshot of a request as it was sent (the engine keeps mutating its messages array afterwards). */
function snap(req: ChatRequest): ChatRequest {
  return { ...req, messages: structuredClone(req.messages) };
}

function onceSent(sent: ChatRequest[], resp: ChatResponse): void {
  chatMock.mockImplementationOnce(async (req: ChatRequest) => {
    sent.push(snap(req));
    return resp;
  });
}

function makeCtx(run = new FakeRun()) {
  const ctx: DirectEngineCtx & {
    run: FakeRun;
    stopped: boolean;
    streamed: string[];
    endStreams: number;
    assistants: string[];
    stopCbs: Array<() => void>;
  } = {
    run,
    stopped: false,
    streamed: [],
    endStreams: 0,
    assistants: [],
    stopCbs: [],
    async checkpoint() {
      await run.checkpoint();
    },
    isStopped() {
      return ctx.stopped || run.stopped;
    },
    isFinished() {
      return run.finished !== null;
    },
    onStop(cb) {
      ctx.stopCbs.push(cb);
    },
    setActivity(text) {
      run.setActivity(text);
    },
    streamDelta(delta) {
      ctx.streamed.push(delta);
    },
    endStream() {
      ctx.endStreams++;
    },
    addAssistantText(text) {
      ctx.assistants.push(text);
    },
  };
  return ctx;
}

function opts(ctx: ReturnType<typeof makeCtx>, over: Partial<Parameters<typeof runDirectEngine>[1]> = {}) {
  return {
    provider: PROVIDER,
    model: 'test-model',
    task: 'Open Notepad and type hello',
    mode: 'act' as const,
    systemPrompt: 'SYSTEM PROMPT',
    maxSteps: 10,
    run: ctx.run,
    ...over,
  };
}

beforeEach(() => {
  chatMock.mockReset();
});

describe('pruneImages', () => {
  it('drops screenshots from all but the newest N tool results', () => {
    const messages: LlmMessage[] = [
      { role: 'user', content: 'task' },
      { role: 'assistant', content: 'thinking', toolCalls: [] },
    ];
    for (let i = 0; i < 5; i++) {
      messages.push({
        role: 'tool',
        toolCallId: `c${i}`,
        name: 'look',
        text: `shot ${i}`,
        image: { data: `img${i}`, mime: 'image/jpeg' },
      });
    }
    expect(pruneImages(messages, 3)).toBe(2);
    const tools = messages.filter((m): m is Extract<LlmMessage, { role: 'tool' }> => m.role === 'tool');
    expect(tools[0].image).toBeUndefined();
    expect(tools[1].image).toBeUndefined();
    expect(tools[2].image?.data).toBe('img2');
    expect(tools[3].image?.data).toBe('img3');
    expect(tools[4].image?.data).toBe('img4');
    expect(tools[0].text).toContain('older screenshot omitted');
    expect(tools[1].text).toContain('older screenshot omitted');
    expect(tools[2].text).not.toContain('older screenshot omitted');
    // Idempotent on a second pass.
    expect(pruneImages(messages, 3)).toBe(0);
    expect((tools[0].text.match(/older screenshot omitted/g) || []).length).toBe(1);
  });
});

describe('runDirectEngine', () => {
  it('streams text, executes tool calls, feeds screenshots back, and finishes', async () => {
    const ctx = makeCtx();
    const helper = ctx.run.helper as FakeHelper;

    const snapshots: ChatRequest[] = [];
    chatMock.mockImplementationOnce(async (req: ChatRequest) => {
      snapshots.push({ ...req, messages: structuredClone(req.messages) });
      req.onText?.('Let me ');
      req.onText?.('take a look.');
      return reply('Let me take a look.', [{ id: 'c1', name: 'look', args: { includeUi: true } }]);
    });
    chatMock.mockImplementationOnce(async (req: ChatRequest) => {
      snapshots.push({ ...req, messages: structuredClone(req.messages) });
      return reply('All done.', [{ id: 'c2', name: 'finish', args: { summary: 'Looked at the screen.', status: 'done' } }]);
    });

    const res = await runDirectEngine(ctx, opts(ctx));
    expect(res.finalText).toBe('All done.');
    expect(chatMock).toHaveBeenCalledTimes(2);

    const firstReq = snapshots[0];
    expect(firstReq.provider).toBe(PROVIDER);
    expect(firstReq.model).toBe('test-model');
    expect(firstReq.system).toBe('SYSTEM PROMPT');
    expect(firstReq.tools).toBe(TOOL_DEFS);
    expect(firstReq.messages).toHaveLength(1);
    const first = firstReq.messages[0];
    expect(first.role).toBe('user');
    // The first message carries the task text plus the pre-captured screen.
    const firstParts = first.role === 'user' && Array.isArray(first.content) ? first.content : [];
    const firstText = firstParts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('');
    expect(firstText).toContain('Open Notepad and type hello');
    expect(firstParts.some((p) => p.type === 'image')).toBe(true);

    const secondReq = snapshots[1];
    const msgs = secondReq.messages;
    expect(msgs).toHaveLength(3);
    expect(msgs[1]).toMatchObject({
      role: 'assistant',
      content: 'Let me take a look.',
      toolCalls: [{ id: 'c1', name: 'look', args: { includeUi: true } }],
    });
    expect(msgs[2]).toMatchObject({ role: 'tool', toolCallId: 'c1', name: 'look' });
    const toolMsg = msgs[2] as Extract<LlmMessage, { role: 'tool' }>;
    expect(toolMsg.text).toContain('Screenshot: 1280x720');
    expect(toolMsg.image?.data).toBe(helper.shotData.image);

    expect(ctx.streamed).toEqual(['Let me ', 'take a look.']);
    expect(ctx.endStreams).toBe(2);
    expect(ctx.assistants).toEqual(['Let me take a look.', 'All done.']);
    expect(ctx.run.finished).toEqual({ summary: 'Looked at the screen.', status: 'done' });
    expect(ctx.run.ownInputs).toBe(0);
    // One pre-look shot before the first turn, plus the explicit look tool call.
    expect(helper.callsOf('shot').length).toBe(2);
  });

  it('skips follow-up screenshots for actions in the same reply as finish', async () => {
    const ctx = makeCtx();
    const helper = ctx.run.helper as FakeHelper;
    const sent: ChatRequest[] = [];
    onceSent(
      sent,
      reply('Done.', [
        { id: 'c1', name: 'type', args: { text: 'hello', submit: true } },
        { id: 'c2', name: 'finish', args: { summary: 'Typed hello.', status: 'done' } },
      ]),
    );
    const res = await runDirectEngine(ctx, opts(ctx));
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(ctx.run.finished).toEqual({ summary: 'Typed hello.', status: 'done' });
    expect(helper.callsOf('type')).toHaveLength(1);
    // Only the initial pre-task look took a screenshot; the final action skipped its follow-up.
    expect(helper.callsOf('shot')).toHaveLength(1);
    expect(res.finalText).toBe('Done.');
  });

  it('still takes the follow-up screenshot when an action is not followed by finish', async () => {
    const ctx = makeCtx();
    const helper = ctx.run.helper as FakeHelper;
    chatMock.mockResolvedValueOnce(reply('', [{ id: 'c1', name: 'type', args: { text: 'hello' } }]));
    chatMock.mockResolvedValueOnce(reply('Typed hello.'));
    await runDirectEngine(ctx, opts(ctx));
    // Pre-task look + the type action's follow-up screenshot.
    expect(helper.callsOf('shot')).toHaveLength(2);
  });

  it('treats a plain-text answer without tool calls as the final answer', async () => {
    const ctx = makeCtx();
    chatMock.mockResolvedValueOnce(reply('  Notepad is open with a blank document.  '));
    const res = await runDirectEngine(ctx, opts(ctx));
    expect(res.finalText).toBe('Notepad is open with a blank document.');
    expect(ctx.run.finished).toEqual({ summary: 'Notepad is open with a blank document.', status: 'done' });
    expect(chatMock).toHaveBeenCalledTimes(1);
  });

  it('marks an empty plain-text answer as failed', async () => {
    const ctx = makeCtx();
    chatMock.mockResolvedValueOnce(reply('   ', []));
    const res = await runDirectEngine(ctx, opts(ctx));
    expect(res.finalText).toBe('');
    expect(ctx.run.finished).toEqual({ summary: 'The model returned an empty response.', status: 'failed' });
  });

  it('stops with blocked when the step budget runs out', async () => {
    const ctx = makeCtx();
    chatMock.mockResolvedValue(reply('', [{ id: 'c', name: 'look', args: { includeUi: false } }]));
    await runDirectEngine(ctx, opts(ctx, { maxSteps: 3 }));
    expect(chatMock).toHaveBeenCalledTimes(3);
    expect(ctx.run.finished).toEqual({
      summary: 'Reached the step limit (3) before the task was finished.',
      status: 'blocked',
    });
    // The screenshot from the third look is still in the conversation (pruned to 3 keeps).
    const lastReq = chatMock.mock.calls[2][0] as ChatRequest;
    expect(lastReq.messages.length).toBe(1 + 2 * 3);
  });

  it('feeds tool argument errors back to the model instead of aborting', async () => {
    const ctx = makeCtx();
    chatMock.mockResolvedValueOnce(reply('', [{ id: 'c1', name: 'click', args: { x: 'oops', y: 5 } }]));
    chatMock.mockResolvedValueOnce(reply('', [{ id: 'c2', name: 'finish', args: { summary: 'Gave up cleanly.', status: 'blocked' } }]));
    await runDirectEngine(ctx, opts(ctx));
    const secondReq = chatMock.mock.calls[1][0] as ChatRequest;
    const toolMsg = secondReq.messages[2] as Extract<LlmMessage, { role: 'tool' }>;
    expect(toolMsg.text).toContain('click requires numeric x and y');
    expect(ctx.run.finished).toEqual({ summary: 'Gave up cleanly.', status: 'blocked' });
  });

  it('does nothing when already stopped before the first step', async () => {
    const ctx = makeCtx();
    ctx.stopped = true;
    const res = await runDirectEngine(ctx, opts(ctx));
    expect(res.finalText).toBe('');
    expect(chatMock).not.toHaveBeenCalled();
    expect(ctx.run.finished).toBeNull();
  });

  it('aborts quietly when the run is stopped mid-request', async () => {
    const ctx = makeCtx();
    chatMock.mockImplementationOnce(async () => {
      ctx.stopped = true;
      for (const cb of ctx.stopCbs) cb();
      return reply('late text', [{ id: 'c1', name: 'look', args: {} }]);
    });
    const res = await runDirectEngine(ctx, opts(ctx));
    expect(res.finalText).toBe('');
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(ctx.run.finished).toBeNull();
    expect(ctx.endStreams).toBe(1);
  });

  it('propagates provider errors so the Runner can report them', async () => {
    const ctx = makeCtx();
    chatMock.mockRejectedValueOnce(new LlmError('TestProvider rejected the API key', 401));
    await expect(runDirectEngine(ctx, opts(ctx))).rejects.toThrow('TestProvider rejected the API key');
    expect(ctx.endStreams).toBe(1);
  });

  it('returns quietly when the request is aborted without a stop (e.g. timeout cleanup)', async () => {
    const ctx = makeCtx();
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    chatMock.mockRejectedValueOnce(abortErr);
    const res = await runDirectEngine(ctx, opts(ctx));
    expect(res.finalText).toBe('');
    expect(ctx.run.finished).toBeNull();
  });

  it('runs a full action loop with dry mode taking no desktop actions', async () => {
    const ctx = makeCtx();
    ctx.run.mode = 'dry';
    const helper = ctx.run.helper as FakeHelper;
    chatMock.mockResolvedValueOnce(reply('', [{ id: 'c1', name: 'click', args: { x: 10, y: 20, target: 'Start' } }]));
    chatMock.mockResolvedValueOnce(reply('', [{ id: 'c2', name: 'finish', args: { summary: 'Plan: click Start.', status: 'done' } }]));
    await runDirectEngine(ctx, opts(ctx, { mode: 'dry' }));
    // Read-only calls (pre-look screenshot + UI tree) are fine; no desktop input is sent.
    expect(helper.calls.filter((c) => !['shot', 'info', 'uia'].includes(c.name))).toHaveLength(0);
    expect(ctx.run.steps.some((s) => s.type === 'plan' && s.title === 'Clicked "Start"')).toBe(true);
    expect(ctx.run.finished).toEqual({ summary: 'Plan: click Start.', status: 'done' });
  });
});

describe('runDirectEngine: follow-up history', () => {
  const HISTORY: LlmMessage[] = [
    { role: 'user', content: 'First task' },
    {
      role: 'assistant',
      content: 'Opened it.',
      toolCalls: [{ id: 'h1', name: 'open', args: { target: 'notepad' } }],
    },
    { role: 'tool', toolCallId: 'h1', name: 'open', text: 'Opened notepad.' },
    { role: 'assistant', content: 'Notepad is open.', toolCalls: [] },
  ];

  it('reuses sanitized history, prepends the recap and appends the follow-up note', async () => {
    const ctx = makeCtx();
    const sent: ChatRequest[] = [];
    onceSent(sent, reply('Followed up.'));
    const res = await runDirectEngine(
      ctx,
      opts(ctx, { recap: 'RECAP: earlier task', history: structuredClone(HISTORY) }),
    );
    expect(sent).toHaveLength(1);
    const req = sent[0];
    expect(req.messages).toHaveLength(HISTORY.length + 1);
    HISTORY.forEach((m, i) => expect(req.messages[i]).toEqual(m));

    const last = req.messages[req.messages.length - 1];
    expect(last.role).toBe('user');
    const parts = last.role === 'user' && Array.isArray(last.content) ? last.content : [];
    const text = parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
    expect(text).toContain('RECAP: earlier task');
    expect(text.indexOf('RECAP: earlier task')).toBeLessThan(text.indexOf('Open Notepad and type hello'));
    expect(text).toContain('This is a follow-up to the earlier conversation above');
    expect(parts.some((p) => p.type === 'image')).toBe(true);

    expect(res.finalText).toBe('Followed up.');
    expect(res.messages).toHaveLength(HISTORY.length + 2);
    expect(res.messages[res.messages.length - 1]).toMatchObject({
      role: 'assistant',
      content: 'Followed up.',
      toolCalls: [],
    });
  });

  it('sanitizes stored history before sending it to the model', async () => {
    const ctx = makeCtx();
    const sent: ChatRequest[] = [];
    onceSent(sent, reply('Fresh answer.'));
    const dirty: LlmMessage[] = [
      { role: 'user', content: 'Old task' },
      { role: 'assistant', content: 'answered', toolCalls: [] },
      {
        role: 'assistant',
        content: 'dangling call',
        toolCalls: [{ id: 'lost', name: 'click', args: {} }],
      },
    ];
    await runDirectEngine(ctx, opts(ctx, { history: dirty }));
    expect(sent).toHaveLength(1);
    const req = sent[0];
    // Only the valid prefix (old user + answered assistant) is reused; the dangling call is dropped.
    expect(req.messages).toHaveLength(3);
    expect(req.messages[0]).toEqual({ role: 'user', content: 'Old task' });
    expect(req.messages[1]).toEqual({ role: 'assistant', content: 'answered', toolCalls: [] });
    const followUser = req.messages[2];
    const parts = followUser.role === 'user' && Array.isArray(followUser.content) ? followUser.content : [];
    const text = parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
    expect(text).toContain('This is a follow-up to the earlier conversation above');
    expect(text).not.toContain('dangling call');
  });

  it('includes tool results and screenshots in the returned conversation', async () => {
    const ctx = makeCtx();
    chatMock.mockResolvedValueOnce(reply('Let me look.', [{ id: 'c1', name: 'look', args: {} }]));
    chatMock.mockResolvedValueOnce(reply('Done looking.'));
    const res = await runDirectEngine(ctx, opts(ctx));
    expect(res.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    const toolMsg = res.messages[2] as Extract<LlmMessage, { role: 'tool' }>;
    expect(toolMsg).toMatchObject({ role: 'tool', toolCallId: 'c1', name: 'look' });
    expect(toolMsg.image).toBeTruthy();
    expect(res.messages[3]).toMatchObject({ role: 'assistant', content: 'Done looking.', toolCalls: [] });
  });
});

describe('runDirectEngine: narration nudge', () => {
  it('nudges a narrated next action once, in memory only, and then lets it act', async () => {
    const ctx = makeCtx();
    const sent: ChatRequest[] = [];
    onceSent(sent, reply('', [{ id: 'c1', name: 'look', args: {} }]));
    onceSent(sent, reply('Let me click the button.'));
    onceSent(sent, reply('', [{ id: 'c2', name: 'click', args: { x: 10, y: 20 } }]));
    chatMock.mockResolvedValueOnce(reply('Clicked it.'));

    const res = await runDirectEngine(ctx, opts(ctx, { maxSteps: 6 }));
    expect(sent).toHaveLength(3);

    const third = sent[2];
    const n = third.messages.length;
    // The narration + nudge are appended as in-memory messages before the retry.
    expect(third.messages[n - 2]).toMatchObject({
      role: 'assistant',
      content: 'Let me click the button.',
      toolCalls: [],
    });
    expect(third.messages[n - 1]).toMatchObject({ role: 'user' });
    expect(String((third.messages[n - 1] as { content: unknown }).content)).toContain('did not call any tool');

    // The narration is never shown as the answer; only the real final text is.
    expect(ctx.assistants).toEqual(['Clicked it.']);
    expect(ctx.run.finished).toEqual({ summary: 'Clicked it.', status: 'done' });
    expect(res.finalText).toBe('Clicked it.');
  });

  it('does not nudge before any tool ran', async () => {
    const ctx = makeCtx();
    chatMock.mockResolvedValueOnce(reply('Let me click the button.'));
    const res = await runDirectEngine(ctx, opts(ctx));
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(res.finalText).toBe('Let me click the button.');
    expect(ctx.assistants).toEqual(['Let me click the button.']);
    expect(ctx.run.finished).toEqual({ summary: 'Let me click the button.', status: 'done' });
  });

  it('nudges at most once per run', async () => {
    const ctx = makeCtx();
    chatMock.mockResolvedValueOnce(reply('', [{ id: 'c1', name: 'look', args: {} }]));
    chatMock.mockResolvedValueOnce(reply('Let me click the button.'));
    chatMock.mockResolvedValueOnce(reply('I will click it now.'));
    const res = await runDirectEngine(ctx, opts(ctx, { maxSteps: 6 }));
    expect(chatMock).toHaveBeenCalledTimes(3);
    expect(res.finalText).toBe('I will click it now.');
    expect(ctx.run.finished).toEqual({ summary: 'I will click it now.', status: 'done' });
  });

  it('does not nudge when only one step is left', async () => {
    const ctx = makeCtx();
    chatMock.mockResolvedValueOnce(reply('', [{ id: 'c1', name: 'look', args: {} }]));
    chatMock.mockResolvedValueOnce(reply('Let me click the button.'));
    const res = await runDirectEngine(ctx, opts(ctx, { maxSteps: 2 }));
    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(res.finalText).toBe('Let me click the button.');
  });

  it('treats an ordinary closing remark as the final answer without nudging', async () => {
    const ctx = makeCtx();
    chatMock.mockResolvedValueOnce(reply('', [{ id: 'c1', name: 'look', args: {} }]));
    chatMock.mockResolvedValueOnce(reply('All done.'));
    const res = await runDirectEngine(ctx, opts(ctx));
    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(res.finalText).toBe('All done.');
  });
});

describe('sanitizeHistory', () => {
  it('keeps user turns and complete assistant/tool groups', () => {
    const raw: LlmMessage[] = [
      { role: 'tool', toolCallId: 'stray', name: 'look', text: 'stray' },
      { role: 'user', content: 'do it' },
      { role: 'assistant', content: 'looking', toolCalls: [{ id: 'a1', name: 'look', args: {} }] },
      { role: 'tool', toolCallId: 'a1', name: 'look', text: 'shot' },
      { role: 'assistant', content: 'planning', toolCalls: [{ id: 'a2', name: 'click', args: {} }] },
      { role: 'assistant', content: 'done', toolCalls: [] },
    ];
    expect(sanitizeHistory(raw)).toEqual([
      { role: 'user', content: 'do it' },
      { role: 'assistant', content: 'looking', toolCalls: [{ id: 'a1', name: 'look', args: {} }] },
      { role: 'tool', toolCallId: 'a1', name: 'look', text: 'shot' },
      { role: 'assistant', content: 'done', toolCalls: [] },
    ]);
  });

  it('drops incomplete tool groups and trailing unfinished turns', () => {
    // An incomplete group at the end leaves no complete assistant message, so nothing is reused.
    const partial: LlmMessage[] = [
      { role: 'user', content: 'task' },
      {
        role: 'assistant',
        content: 'two calls',
        toolCalls: [
          { id: 'a1', name: 'look', args: {} },
          { id: 'a2', name: 'click', args: {} },
        ],
      },
      { role: 'tool', toolCallId: 'a1', name: 'look', text: 'shot' },
    ];
    expect(sanitizeHistory(partial)).toEqual([]);

    // In the middle, the incomplete group is skipped and the surrounding conversation is kept.
    const middle: LlmMessage[] = [
      { role: 'user', content: 'first' },
      {
        role: 'assistant',
        content: 'two calls',
        toolCalls: [
          { id: 'a1', name: 'look', args: {} },
          { id: 'a2', name: 'click', args: {} },
        ],
      },
      { role: 'tool', toolCallId: 'a1', name: 'look', text: 'shot' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: 'answered', toolCalls: [] },
    ];
    expect(sanitizeHistory(middle)).toEqual([
      { role: 'user', content: 'first' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: 'answered', toolCalls: [] },
    ]);

    const trailing: LlmMessage[] = [
      { role: 'user', content: 'task' },
      { role: 'assistant', content: 'answered', toolCalls: [] },
      { role: 'assistant', content: 'acting', toolCalls: [{ id: 'b1', name: 'click', args: {} }] },
      { role: 'tool', toolCallId: 'b1', name: 'click', text: 'clicked' },
    ];
    expect(sanitizeHistory(trailing)).toEqual([
      { role: 'user', content: 'task' },
      { role: 'assistant', content: 'answered', toolCalls: [] },
    ]);
  });

  it('trims long histories to the newest messages starting at a user turn', () => {
    const long: LlmMessage[] = [];
    for (let i = 0; i < 10; i++) {
      long.push({ role: 'user', content: `u${i}` });
      long.push({ role: 'assistant', content: `a${i}`, toolCalls: [] });
    }
    const trimmed = sanitizeHistory(long, 5);
    // 20 messages, start at index 15 (assistant) → skip forward to the next user turn (index 16).
    expect(trimmed[0]).toEqual({ role: 'user', content: 'u8' });
    expect(trimmed.map((m) => (m as { content: unknown }).content)).toEqual(['u8', 'a8', 'u9', 'a9']);
    expect(sanitizeHistory([])).toEqual([]);
    expect(sanitizeHistory(long.slice(0, 4))).toHaveLength(4);
    // A trailing user turn with no answer is dropped too.
    expect(sanitizeHistory([null as never, 42 as never, { role: 'user', content: 'ok' }])).toEqual([]);
    expect(
      sanitizeHistory([
        null as never,
        42 as never,
        { role: 'user', content: 'ok' },
        { role: 'assistant', content: 'fine', toolCalls: [] },
      ]),
    ).toEqual([
      { role: 'user', content: 'ok' },
      { role: 'assistant', content: 'fine', toolCalls: [] },
    ]);
  });
});

describe('stripHistoryImages', () => {
  it('drops screenshots with a note, flattens the initial screen message and is idempotent', () => {
    const msgs: LlmMessage[] = [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text:
              'Do it.\n\nThe current screen is attached below (fresh screenshot + UI elements). ' +
              'You can act right now; call look only if you need a newer view.',
          },
          { type: 'image', data: 'IMG', mime: 'image/jpeg' },
        ],
      },
      { role: 'assistant', content: 'ok', toolCalls: [{ id: 'c1', name: 'look', args: {} }] },
      {
        role: 'tool',
        toolCallId: 'c1',
        name: 'look',
        text: 'Screenshot stuff',
        image: { data: 'IMG2', mime: 'image/jpeg' },
      },
      { role: 'tool', toolCallId: 'c2', name: 'click', text: 'Clicked.' },
      { role: 'assistant', content: 'final', toolCalls: [] },
    ];
    const out = stripHistoryImages(msgs);
    expect(out[0]).toEqual({ role: 'user', content: 'Do it.' });
    const toolMsg = out[2] as Extract<LlmMessage, { role: 'tool' }>;
    expect(toolMsg.image).toBeUndefined();
    expect(toolMsg.text).toContain('Screenshot stuff');
    expect(toolMsg.text).toContain('screenshot omitted');
    expect(toolMsg.text).not.toContain('older screenshot omitted');
    // Tool results without images are untouched.
    expect(out[3]).toBe(msgs[3]);
    // Idempotent: a second pass does not duplicate the note.
    const again = stripHistoryImages(out);
    expect(again).toEqual(out);
    // The original message was not mutated.
    expect((msgs[2] as Extract<LlmMessage, { role: 'tool' }>).image).toBeTruthy();

    // A whole-run round trip: flatten → strip → sanitize drops the stray tool result and keeps the turn.
    const cleaned = sanitizeHistory(out);
    expect(cleaned.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(cleaned[0]).toEqual({ role: 'user', content: 'Do it.' });
  });
});
