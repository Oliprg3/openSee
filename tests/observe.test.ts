import { describe, expect, it } from 'vitest';
import type { ObserveOptions, ObserveResult } from '../src/main/helper';
import { captureInitialScreen, executeTool } from '../src/main/tools';
import { FakeHelper, FakeRun, TEST_SHOT, TEST_UIA } from './helpers';

/** Fake helper with the overlapped `observe` command, recording every call. */
class ObserveHelper extends FakeHelper {
  observes: ObserveOptions[] = [];
  observeResult: ((opts?: ObserveOptions) => Promise<ObserveResult>) | null = null;

  async observe(opts?: ObserveOptions): Promise<ObserveResult> {
    this.observes.push(opts ?? {});
    this.calls.push({ name: 'observe', ...(opts !== undefined ? { args: opts } : {}) });
    if (this.observeResult) return this.observeResult(opts);
    return { shot: { ...this.shotData }, info: { ...this.infoData }, uia: { ...this.uiaData } };
  }
}

describe('observe: overlapped screenshot + UI tree', () => {
  it('look uses one observe call with look budgets and no separate shot/uia/info', async () => {
    const helper = new ObserveHelper();
    const run = new FakeRun(helper);
    const res = await executeTool(run, 'look', {});
    expect(res.isError).toBeFalsy();
    expect(helper.observes).toEqual([
      { maxWidth: 1024, quality: 64, includeUi: true, maxElements: 60, maxDepth: 12, budgetMs: 160 },
    ]);
    expect(helper.names()).toEqual(['observe']);
    expect(run.getLastShot()).toEqual(TEST_SHOT);
    expect(run.getLastUia()).toEqual(TEST_UIA);
    expect(res.image).toEqual({ data: TEST_SHOT.image, mime: TEST_SHOT.mime });
    expect(res.text).toContain('button "Send"');
  });

  it('look with includeUi:false skips the UI tree even when the helper returns one', async () => {
    const helper = new ObserveHelper();
    const run = new FakeRun(helper);
    const res = await executeTool(run, 'look', { includeUi: false });
    expect(helper.observes).toEqual([
      { maxWidth: 1024, quality: 64, includeUi: false, maxElements: 60, maxDepth: 12, budgetMs: 160 },
    ]);
    expect(helper.names()).toEqual(['observe']);
    expect(run.getLastUia()).toBeNull();
    expect(res.text).toContain('UI elements: not available');
    expect(res.text).not.toContain('button "Send"');
  });

  it('captureInitialScreen uses the same single observe call with look budgets', async () => {
    const helper = new ObserveHelper();
    const run = new FakeRun(helper);
    const res = await captureInitialScreen(run);
    expect(helper.observes).toEqual([
      { maxWidth: 1024, quality: 64, includeUi: true, maxElements: 60, maxDepth: 12, budgetMs: 160 },
    ]);
    expect(helper.names()).toEqual(['observe']);
    expect(res.text).toContain('Foreground window: "Notes"');
    expect(res.text).toContain('button "Send"');
  });

  it('action follow-up screenshots use observe with action budgets', async () => {
    const helper = new ObserveHelper();
    const run = new FakeRun(helper);
    run.setLastShot(TEST_SHOT);
    const res = await executeTool(run, 'click', { x: 400, y: 400 });
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('click')).toHaveLength(1);
    expect(helper.observes).toEqual([
      { maxWidth: 1024, quality: 64, includeUi: true, maxElements: 40, maxDepth: 10, budgetMs: 120 },
    ]);
    expect(helper.callsOf('shot')).toHaveLength(0);
    expect(helper.callsOf('uia')).toHaveLength(0);
    expect(helper.callsOf('info')).toHaveLength(0);
    expect(res.image).toBeTruthy();
    expect(res.text).toContain('UI elements of the foreground window');
    expect(run.getLastUia()).toEqual(TEST_UIA);
  });

  it('falls back to sequential shot/info/uia when observe fails', async () => {
    const helper = new ObserveHelper();
    helper.observeResult = async () => {
      throw new Error('observe unavailable');
    };
    const run = new FakeRun(helper);
    const res = await executeTool(run, 'look', {});
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('observe')).toHaveLength(1);
    expect(helper.callsOf('shot')).toHaveLength(1);
    expect(helper.callsOf('shot')[0].args).toEqual({ maxWidth: 1024, quality: 64 });
    expect(helper.callsOf('info')).toHaveLength(1);
    expect(helper.callsOf('uia')).toHaveLength(1);
    expect(helper.callsOf('uia')[0].args).toEqual({ maxElements: 60, maxDepth: 12, budgetMs: 160 });
    expect(run.getLastShot()).toEqual(TEST_SHOT);
    expect(run.getLastUia()).toEqual(TEST_UIA);
    expect(res.text).toContain('button "Send"');
  });

  it('fills in missing info and tolerates a missing UI tree without extra uia calls', async () => {
    const helper = new ObserveHelper();
    helper.observeResult = async () => ({ shot: { ...TEST_SHOT } });
    const run = new FakeRun(helper);
    const res = await executeTool(run, 'look', {});
    expect(helper.callsOf('info')).toHaveLength(1);
    expect(helper.callsOf('uia')).toHaveLength(0);
    expect(helper.callsOf('shot')).toHaveLength(0);
    expect(run.getLastUia()).toBeNull();
    expect(res.text).toContain('UI elements: not available');
    expect(res.text).toContain('Foreground window: "Notes"');
  });

  it('clears a stale UI tree when the new observe result has none', async () => {
    const helper = new ObserveHelper();
    helper.observeResult = async () => ({ shot: { ...TEST_SHOT }, info: { ...helper.infoData } });
    const run = new FakeRun(helper);
    run.setLastUia({ ...TEST_UIA, title: 'stale' });
    await executeTool(run, 'look', {});
    expect(run.getLastUia()).toBeNull();
  });

  it('helpers without observe keep the sequential shot → info → uia path', async () => {
    const helper = new FakeHelper();
    const run = new FakeRun(helper);
    const res = await executeTool(run, 'look', { includeUi: true });
    expect(res.isError).toBeFalsy();
    expect(helper.names()).toEqual(['shot', 'info', 'uia']);
    expect(helper.callsOf('shot')[0].args).toEqual({ maxWidth: 1024, quality: 64 });
    expect(helper.callsOf('uia')[0].args).toEqual({ maxElements: 60, maxDepth: 12, budgetMs: 160 });
  });
});
