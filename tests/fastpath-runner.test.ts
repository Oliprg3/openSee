import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { chatMock } = vi.hoisted(() => ({ chatMock: vi.fn() }));

vi.mock('../src/main/providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/providers')>();
  return { ...actual, chat: chatMock };
});

import { Runner, type RunnerHost } from '../src/main/runner';
import type { Store } from '../src/main/store';
import { DEFAULT_SETTINGS, type Settings } from '../src/shared/types';
import { FakeHelper } from './helpers';

function makeRunner(settings: Partial<Settings> = {}) {
  const helper = new FakeHelper();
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
    providers: [{ id: 'p1', label: 'TestProvider', kind: 'openai' as const, baseUrl: 'https://example.invalid/v1', addedAt: 1 }],
    history: [],
    getApiKey: () => 'sk-test',
    pushHistory() {},
  };
  const host: RunnerHost = {
    store: store as unknown as Store,
    helper,
    toDip: (x, y) => ({ x, y }),
    showGuide: () => {},
    hideGuide: () => {},
    showInk: () => {},
    changed: () => {},
    ring: () => {},
    opencodeEnv: () => ({ workspaceDir: '', mcpServerPath: '', electronExe: '', bridgeUrl: '', bridgeToken: '' }),
  };
  return { runner: new Runner(host), helper };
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

let runners: Runner[] = [];
beforeEach(() => chatMock.mockReset());
afterEach(() => {
  for (const r of runners) r.destroy();
  runners = [];
});

describe('Runner fast path and model routing', () => {
  it('runs "Open the Calculator" locally with zero model calls', async () => {
    const { runner, helper } = makeRunner();
    runners.push(runner);
    runner.start('Open the Calculator', 'act');
    await waitFor(() => runner.run.status === 'done');
    expect(chatMock).not.toHaveBeenCalled();
    expect(helper.callsOf('open').length).toBe(1);
    expect(helper.callsOf('open')[0].args).toEqual({ target: 'Calculator' });
    expect(runner.run.summary).toBe('Opened Calculator.');
    expect(runner.run.metrics?.modelCalls).toBe(0);
  });

  it('routes simple tasks to the fast model and hard tasks to the main model', async () => {
    chatMock.mockResolvedValue({ text: 'Done.', toolCalls: [], stopReason: 'stop' });
    const { runner } = makeRunner({ fastModel: 'fast-model', smartRouting: true });
    runners.push(runner);
    runner.start('Close Firefox', 'act');
    await waitFor(() => runner.run.status === 'done');
    expect((chatMock.mock.calls[0][0] as { model: string }).model).toBe('fast-model');

    chatMock.mockClear();
    runner.start('Explain this screen and summarize the text', 'act');
    await waitFor(() => runner.run.status === 'done');
    expect((chatMock.mock.calls[0][0] as { model: string }).model).toBe('test-model');
  });
});
