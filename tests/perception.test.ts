import { describe, expect, it } from 'vitest';
import {
  decideSettle,
  parseScreenChange,
  parseWatchState,
  ScreenPerception,
  type ScreenWatchState,
} from '../src/main/perception';
import { executeTool } from '../src/main/tools';
import { FakeHelper, FakeRun } from './helpers';

const WATCH_STATE: ScreenWatchState = {
  running: true,
  version: 3,
  lastChangeAt: 1_700_000_000_000,
  lastChangeAgeMs: 120,
  score: 4,
  samples: 10,
  cols: 80,
  rows: 45,
};

describe('watch state / event parsing', () => {
  it('sanitizes a watchState reply and clamps impossible values', () => {
    expect(parseWatchState(WATCH_STATE)).toEqual(WATCH_STATE);
    const dirty = parseWatchState({
      running: true,
      version: -4,
      lastChangeAt: 'x',
      lastChangeAgeMs: Number.NaN,
      score: 9999,
      samples: 2.6,
      cols: 80,
      rows: 45,
    });
    expect(dirty).toEqual({
      running: true,
      version: 0,
      lastChangeAt: 0,
      lastChangeAgeMs: -1,
      score: 1000,
      samples: 3,
      cols: 80,
      rows: 45,
    });
    expect(parseWatchState(null)).toBeNull();
    expect(parseWatchState('nope')).toBeNull();
    expect(parseWatchState([])).toBeNull();
    expect(parseWatchState({ unrelated: true })).toBeNull();
  });

  it('parses only well-formed screenChange events', () => {
    expect(parseScreenChange({ event: 'screenChange', version: 7, score: 12, at: 1234 })).toEqual({
      version: 7,
      score: 12,
      at: 1234,
    });
    expect(parseScreenChange({ event: 'cursor', version: 7, at: 1234 })).toBeNull();
    expect(parseScreenChange({ event: 'screenChange', version: 0, at: 1234 })).toBeNull();
    expect(parseScreenChange(null)).toBeNull();
    expect(parseScreenChange({ event: 'screenChange', version: 2 })).toEqual({ version: 2, score: 0, at: 0 });
  });
});

describe('decideSettle', () => {
  const base = { elapsedMs: 0, timeoutMs: 800, changed: false, sinceLastChangeMs: 9999, quietMs: 160, minWaitMs: 120 };

  it('keeps waiting for a change until the timeout when nothing changed', () => {
    expect(decideSettle(base)).toBe('wait');
    expect(decideSettle({ ...base, elapsedMs: 400, changed: false })).toBe('wait');
    expect(decideSettle({ ...base, elapsedMs: 800, changed: false })).toBe('timeout');
    expect(decideSettle({ ...base, elapsedMs: 900, changed: true, sinceLastChangeMs: 900 })).toBe('timeout');
  });

  it('settles once a change happened and the screen stayed quiet long enough', () => {
    expect(decideSettle({ ...base, elapsedMs: 50, changed: true, sinceLastChangeMs: 300 })).toBe('wait');
    expect(decideSettle({ ...base, elapsedMs: 140, changed: true, sinceLastChangeMs: 80 })).toBe('wait');
    expect(decideSettle({ ...base, elapsedMs: 140, changed: true, sinceLastChangeMs: 160 })).toBe('settled');
    expect(decideSettle({ ...base, elapsedMs: 300, changed: true, sinceLastChangeMs: 400 })).toBe('settled');
  });
});

describe('ScreenPerception tracker', () => {
  it('records increasing versions and reports changes since the last observation', () => {
    const p = new ScreenPerception();
    expect(p.noteChange({ version: 2, score: 5, at: 1000 })).toBe(true);
    expect(p.noteChange({ version: 2, score: 9, at: 1100 })).toBe(false);
    expect(p.noteChange({ version: 1, score: 5, at: 900 })).toBe(false);
    expect(p.hasChangedSinceObserved()).toBe(true);
    p.markObserved(1500);
    expect(p.hasChangedSinceObserved()).toBe(false);
    expect(p.noteChange({ version: 3, score: 7, at: 1600 })).toBe(true);
    expect(p.snapshot()).toEqual({
      version: 3,
      lastChangeAt: 1600,
      observedVersion: 2,
      observedAt: 1500,
      changedSinceObserved: true,
    });
  });
});

describe('smart wait tool', () => {
  it('finishes early once the screen changed and settled, instead of sleeping the full time', async () => {
    const helper = new FakeHelper();
    let calls = 0;
    helper.watchState = async () => {
      calls++;
      if (calls === 1) return { ...WATCH_STATE, version: 3, lastChangeAt: 0 };
      return { ...WATCH_STATE, version: 4, lastChangeAt: Date.now() - 500 };
    };
    const run = new FakeRun(helper);
    const t0 = Date.now();
    const res = await executeTool(run, 'wait', { ms: 2000 });
    const elapsed = Date.now() - t0;
    expect(res.isError).toBeFalsy();
    expect(elapsed).toBeLessThan(1200);
    expect(res.text).toContain('settled');
    expect(helper.callsOf('shot').length).toBe(1);
    expect(res.image).toBeTruthy();
  });

  it('waits the full time when the screen keeps changing or no monitor is running', async () => {
    const busy = new FakeHelper();
    let versionSeq = 10;
    busy.watchState = async () => ({ ...WATCH_STATE, version: ++versionSeq, lastChangeAt: Date.now() });
    const runBusy = new FakeRun(busy);
    const t0 = Date.now();
    const resBusy = await executeTool(runBusy, 'wait', { ms: 240 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(200);
    expect(resBusy.text).toContain('Waited 240 ms.');
    expect(resBusy.text).not.toContain('settled');

    const idle = new FakeHelper();
    let idleCalls = 0;
    idle.watchState = async () => {
      idleCalls++;
      return { ...WATCH_STATE, running: false };
    };
    const runIdle = new FakeRun(idle);
    const resIdle = await executeTool(runIdle, 'wait', { ms: 200 });
    expect(resIdle.text).toContain('Waited 200 ms.');
    expect(idleCalls).toBe(1);
  });

  it('skips the follow-up screenshot inside a batch step', async () => {
    const helper = new FakeHelper();
    let n = 0;
    helper.watchState = async () => {
      n++;
      if (n === 1) return { ...WATCH_STATE, version: 1, lastChangeAt: 0 };
      return { ...WATCH_STATE, version: 2, lastChangeAt: Date.now() - 400 };
    };
    const run = new FakeRun(helper);
    const res = await executeTool(run, 'wait', { ms: 1500 }, { skipShot: true });
    expect(res.text).toContain('No screenshot here');
    expect(res.text).toContain('settled');
    expect(helper.callsOf('shot').length).toBe(0);
  });
});
