import { describe, expect, it } from 'vitest';
import { executeTool, snapClickToUia } from '../src/main/tools';
import type { ShotInfo } from '../src/shared/types';
import { FakeHelper, FakeRun, TEST_SHOT, TEST_UIA } from './helpers';

const SCALED_SHOT: ShotInfo = {
  ...TEST_SHOT,
  originX: 100,
  originY: 50,
  screenW: 1920,
  screenH: 1080,
  imgW: 1280,
  imgH: 720,
  scale: 0.5,
};

function runWithShot(init: { mode?: 'act' | 'dry' | 'guide'; settings?: Partial<FakeRun['settings']> } = {}) {
  const helper = new FakeHelper();
  const run = new FakeRun(helper, init as never);
  run.setLastShot({ ...SCALED_SHOT });
  return { helper, run };
}

describe('executeTool: look / ask / finish / wait', () => {
  it('look captures a screenshot + UIA tree and returns an image (accepts prefixed names)', async () => {
    const helper = new FakeHelper();
    const run = new FakeRun(helper);
    const res = await executeTool(run, 'mcp__opensee__look', {});
    expect(res.isError).toBeFalsy();
    expect(res.image).toEqual({ data: TEST_SHOT.image, mime: TEST_SHOT.mime });
    expect(res.text).toContain('1280x720');
    expect(res.text).toContain('Foreground window: "Notes" (notepad)');
    expect(res.text).toContain('button "Send"');
    expect(res.text).toContain('@ (x,y) is the CENTER of the element');
    expect(res.text).toContain('button "Send" @ (50,25) [80x30]');
    expect(helper.names()).toContain('shot');
    expect(helper.names()).toContain('uia');
    expect(run.getLastShot()).not.toBeNull();
    expect(run.getLastUia()?.title).toBe('Notes');
    expect(run.steps.some((s) => s.title === 'Looked at the screen' && s.type === 'tool')).toBe(true);
  });

  it('look honours includeUi:false and tolerates a failing UIA snapshot', async () => {
    const helper = new FakeHelper();
    const run = new FakeRun(helper);
    const res = await executeTool(run, 'look', { includeUi: false });
    expect(helper.callsOf('uia')).toHaveLength(0);
    expect(res.text).toContain('UI elements: not available');

    helper.uiaError = new Error('uia crashed');
    const res2 = await executeTool(run, 'look', {});
    expect(res2.isError).toBeFalsy();
    expect(res2.text).toContain('UI elements: not available');
  });

  it('ask forwards the question and options and returns the answer', async () => {
    const run = new FakeRun();
    run.askAnswers.push('Blue');
    const res = await executeTool(run, 'ask', { question: ' Which color? ', options: ['Red', 'Blue', ' ', 42] });
    expect(res.text).toBe('The user answered: Blue');
    expect(run.askShown).toEqual([{ question: 'Which color?', options: ['Red', 'Blue', '42'] }]);
  });

  it('ask without a question is an error', async () => {
    const run = new FakeRun();
    const res = await executeTool(run, 'ask', { question: '   ' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/non-empty question/);
  });

  it('finish records summary + status and defaults sensibly', async () => {
    const run = new FakeRun();
    await executeTool(run, 'finish', { summary: 'Opened Notepad and typed hello', status: 'done' });
    expect(run.finished).toEqual({ summary: 'Opened Notepad and typed hello', status: 'done' });

    const run2 = new FakeRun();
    await executeTool(run2, 'mcp__opensee__finish', {});
    expect(run2.finished).toEqual({ summary: 'Done.', status: 'done' });

    const run3 = new FakeRun();
    await executeTool(run3, 'finish', { summary: 'Could not find it', status: 'blocked' });
    expect(run3.finished?.status).toBe('blocked');
  });

  it('unknown tools return a friendly error naming the available tools', async () => {
    const run = new FakeRun();
    const res = await executeTool(run, 'teleport', {});
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Unknown tool "teleport"');
    expect(res.text).toContain('look');
    expect(res.text).toContain('finish');
  });

  it('wait is skipped in dry and guide modes without touching the helper', async () => {
    const helper = new FakeHelper();
    const dry = new FakeRun(helper, { mode: 'dry' });
    const res = await executeTool(dry, 'wait', { ms: 300 });
    expect(res.text).toContain('Dry run');
    expect(helper.calls).toHaveLength(0);

    const guide = new FakeRun(helper, { mode: 'guide' });
    const res2 = await executeTool(guide, 'wait', { ms: 300 });
    expect(res2.text).toContain('Guide mode');
    expect(helper.calls).toHaveLength(0);
  });
});

describe('executeTool: Dry run and Guide modes never act', () => {
  it('dry run click plans instead of clicking, even on a risky target', async () => {
    const { helper, run } = runWithShot({ mode: 'dry' });
    const res = await executeTool(run, 'click', { x: 100, y: 200, target: 'Delete' });
    expect(res.isError).toBeFalsy();
    expect(res.text).toContain('Dry run — nothing was executed');
    expect(res.text).toContain('Clicked "Delete"');
    expect(helper.callsOf('click')).toHaveLength(0);
    expect(run.riskShown).toHaveLength(0);
    expect(run.ownInputs).toBe(0);
    const plan = run.steps.find((s) => s.type === 'plan');
    expect(plan?.status).toBe('planned');
    expect(plan?.title).toBe('Clicked "Delete"');
  });

  it('dry run keeps every mutation type untouched', async () => {
    const { helper, run } = runWithShot({ mode: 'dry' });
    await executeTool(run, 'type', { text: 'hello', x: 20, y: 20 });
    await executeTool(run, 'key', { combo: 'ctrl+a' });
    await executeTool(run, 'scroll', { direction: 'down', amount: 3, x: 50, y: 50 });
    await executeTool(run, 'drag', { fromX: 1, fromY: 2, toX: 3, toY: 4 });
    await executeTool(run, 'open', { target: 'notepad' });
    expect(helper.calls.filter((c) => !['shot', 'info'].includes(c.name))).toHaveLength(0);
    expect(run.steps.filter((s) => s.type === 'plan')).toHaveLength(5);
  });

  it('guide mode highlights the mapped physical point and does not click', async () => {
    const { helper, run } = runWithShot({ mode: 'guide' });
    // image (100, 200) with scale 0.5 and origin (100, 50) → physical (300, 450)
    const res = await executeTool(run, 'click', { x: 100, y: 200, target: 'Settings gear' });
    expect(res.isError).toBeFalsy();
    expect(res.text).toContain('Guide mode — nothing was executed');
    expect(res.text).toContain('"Settings gear"');
    expect(helper.callsOf('click')).toHaveLength(0);
    expect(run.highlights).toEqual([{ x: 300, y: 450, label: 'Settings gear' }]);
    expect(run.steps.some((s) => s.type === 'guide' && s.title === 'Highlighted Settings gear')).toBe(true);
  });

  it('guide mode falls back to the focused control for key presses, then the cursor', async () => {
    const helper = new FakeHelper();
    const run = new FakeRun(helper, { mode: 'guide' });
    run.setLastShot({ ...SCALED_SHOT });
    run.setLastUia({
      hwnd: 1,
      title: 'Form',
      text: '',
      elements: [],
      count: 1,
      truncated: false,
      focused: { role: 'edit', name: 'Search', x: 100, y: 100, w: 40, h: 20, focused: true },
    });
    await executeTool(run, 'key', { combo: 'ctrl+f' });
    // center (120,110) → phys (100 + 240, 50 + 220)
    expect(run.highlights[0]).toEqual({ x: 340, y: 270, label: 'Ctrl+F' });

    run.setLastUia(null);
    helper.infoData = { ...helper.infoData, cursor: { x: 640, y: 360 } };
    await executeTool(run, 'scroll', { direction: 'down', amount: 3 });
    expect(run.highlights[1]).toEqual({ x: 640, y: 360, label: 'scroll down here' });
  });

  it('guide mode open highlights the top-center of the primary monitor', async () => {
    const helper = new FakeHelper();
    const run = new FakeRun(helper, { mode: 'guide' });
    const res = await executeTool(run, 'open', { target: 'notepad' });
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('open')).toHaveLength(0);
    expect(run.highlights).toEqual([
      { x: 640, y: Math.max(70, Math.round(720 * 0.09)), label: 'Open "notepad"' },
    ]);
  });
});

describe('executeTool: Act mode coordinates', () => {
  it('maps screenshot coordinates to physical pixels and takes a follow-up shot', async () => {
    const { helper, run } = runWithShot();
    const res = await executeTool(run, 'click', { x: 100, y: 200, button: 'right', clicks: 2, target: 'File' });
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('click')).toHaveLength(1);
    expect(helper.callsOf('click')[0].args).toEqual({ x: 300, y: 450, button: 'right', clicks: 2 });
    expect(res.image?.data).toBe(TEST_SHOT.image);
    expect(res.text).toContain('Clicked "File"');
    expect(res.text).toContain('Screenshot: 1280x720');
    expect(run.ownInputs).toBeGreaterThanOrEqual(2);
    expect(run.steps.some((s) => s.type === 'tool' && s.title === 'Clicked "File"' && s.status === 'ok')).toBe(true);
  });

  it('clamps coordinates to the screenshot bounds and defaults button/clicks', async () => {
    const { helper, run } = runWithShot();
    await executeTool(run, 'click', { x: 99999, y: -50 });
    // x clamps to 1279 → 100 + 1279/0.5 = 2658; y clamps to 0 → 50
    expect(helper.callsOf('click')[0].args).toEqual({ x: 2658, y: 50, button: 'left', clicks: 1 });
  });

  it('takes a screenshot automatically when the model clicks before looking', async () => {
    const helper = new FakeHelper();
    const run = new FakeRun(helper);
    const res = await executeTool(run, 'click', { x: 10, y: 20 });
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('shot').length).toBeGreaterThanOrEqual(1);
    expect(helper.callsOf('click')).toHaveLength(1);
    expect(helper.callsOf('click')[0].args).toEqual({ x: 10, y: 20, button: 'left', clicks: 1 });
  });

  it('type clicks the given point first, then types', async () => {
    const { helper, run } = runWithShot();
    const res = await executeTool(run, 'type', { text: 'hello world', x: 40, y: 60, target: 'Name field' });
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('click')[0].args).toEqual({ x: 180, y: 170, button: 'left', clicks: 1 });
    expect(helper.callsOf('type')[0].args).toEqual({ text: 'hello world' });
    expect(res.text).toContain('Typed "hello world"');
  });

  it('key sends parsed virtual-key codes', async () => {
    const { helper, run } = runWithShot();
    const res = await executeTool(run, 'key', { combo: 'ctrl+shift+s' });
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('key')[0].args).toEqual({ vks: [0x11, 0x10, 0x53] });
    expect(res.text).toContain('Pressed Ctrl+Shift+S');
  });

  it('reports invalid arguments as errors without touching the desktop', async () => {
    const { helper, run } = runWithShot();
    const bad = await executeTool(run, 'click', { x: 'nope', y: 10 });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('click requires numeric x and y');

    const badKey = await executeTool(run, 'key', { combo: 'hyper+banana' });
    expect(badKey.isError).toBe(true);
    expect(badKey.text).toContain('Unknown key');

    const badScroll = await executeTool(run, 'scroll', { direction: 'sideways' });
    expect(badScroll.isError).toBe(true);
    expect(helper.calls.filter((c) => !['shot', 'info'].includes(c.name))).toHaveLength(0);
  });

  it('click without any screenshot reports a clear error', async () => {
    const helper = new FakeHelper();
    const shot = helper.shot.bind(helper);
    helper.shot = async () => {
      throw new Error('no display');
    };
    void shot;
    const run = new FakeRun(helper);
    const res = await executeTool(run, 'click', { x: 1, y: 2 });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('No screenshot yet');
  });
});

describe('executeTool: accurate clicks (UIA center snapping)', () => {
  it('snapClickToUia snaps only points near the center of interactive controls', () => {
    // Send button: (10,10) 80x30 → center (50,25).
    expect(snapClickToUia(50, 25, TEST_UIA)).toMatchObject({ x: 50, y: 25, element: { name: 'Send' } });
    expect(snapClickToUia(57, 31, TEST_UIA)).toMatchObject({ x: 50, y: 25, element: { name: 'Send' } });
    // Too far from the center (near a corner, though still inside the bounds).
    expect(snapClickToUia(12, 12, TEST_UIA)).toBeNull();
    // Outside every control.
    expect(snapClickToUia(60, 60, TEST_UIA)).toBeNull();
    expect(snapClickToUia(105, 25, TEST_UIA)).toBeNull();
    // Non-interactive containers are never snap targets, even at their exact center.
    const withPane = {
      ...TEST_UIA,
      elements: [{ role: 'pane', name: 'Panel', x: 0, y: 0, w: 400, h: 100 }],
      count: 1,
    };
    expect(snapClickToUia(200, 50, withPane)).toBeNull();
    // Null / empty trees are safe.
    expect(snapClickToUia(50, 25, null)).toBeNull();
    expect(snapClickToUia(50, 25, { ...TEST_UIA, elements: [], count: 0 })).toBeNull();
    // The smallest interactive control wins, and odd sizes round to the nearest pixel.
    const nested = {
      ...TEST_UIA,
      elements: [
        { role: 'listitem', name: 'Row', x: 0, y: 0, w: 200, h: 60 },
        { role: 'button', name: 'Play', x: 0, y: 0, w: 21, h: 11 },
      ],
      count: 2,
    };
    expect(snapClickToUia(10, 5, nested)).toMatchObject({ x: 11, y: 6, element: { name: 'Play' } });
  });

  it('click near a control center snaps to the exact center before mapping to the screen', async () => {
    const { helper, run } = runWithShot({ settings: { confirmRisky: false } });
    run.setLastUia({ ...TEST_UIA });
    // (53,28) is 5 px from the Send center (50,25) → snaps to (50,25) → phys (200,100).
    const res = await executeTool(run, 'click', { x: 53, y: 28, target: 'Send' });
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('click')[0].args).toEqual({ x: 200, y: 100, button: 'left', clicks: 1 });
    expect(run.steps.some((s) => s.title === 'Clicked "Send"' && s.detail === 'left at (50, 25)')).toBe(true);
    // The follow-up screenshot carries the UI list with center coordinates.
    expect(res.text).toContain('button "Save" @ (240,25) [80x30]');
  });

  it('click far from the center keeps the raw coordinates', async () => {
    const { helper, run } = runWithShot({ settings: { confirmRisky: false } });
    run.setLastUia({ ...TEST_UIA });
    // (35,38) is inside the Send bounds but ~19.8 px from its center → no snap → phys (170,126).
    const res = await executeTool(run, 'click', { x: 35, y: 38, target: 'corner' });
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('click')[0].args).toEqual({ x: 170, y: 126, button: 'left', clicks: 1 });
    expect(run.steps.some((s) => s.title === 'Clicked "corner"' && s.detail === 'left at (35, 38)')).toBe(true);
  });

  it('type with x,y snaps the click to the field center before typing', async () => {
    const { helper, run } = runWithShot({ settings: { confirmRisky: false } });
    run.setLastUia({ ...TEST_UIA });
    // (135,28) is ~5.8 px from the Delete center (140,25) → snaps → phys (380,100).
    const res = await executeTool(run, 'type', { text: 'hello', x: 135, y: 28, target: 'Delete note' });
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('click')[0].args).toEqual({ x: 380, y: 100, button: 'left', clicks: 1 });
    expect(helper.callsOf('type')[0].args).toEqual({ text: 'hello' });
    // Without a nearby control, raw coordinates are used: (40,60) → phys (180,170).
    helper.calls = [];
    run.setLastShot({ ...SCALED_SHOT });
    run.setLastUia({ ...TEST_UIA });
    await executeTool(run, 'type', { text: 'plain', x: 40, y: 60 });
    expect(helper.callsOf('click')[0].args).toEqual({ x: 180, y: 170, button: 'left', clicks: 1 });
  });
});

describe('executeTool: open waits for the launched app', () => {
  it('records the launcher method and returns a screenshot with the new foreground window', async () => {
    const { helper, run } = runWithShot();
    const res = await executeTool(run, 'open', { target: 'Calculator' });
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('open')[0].args).toEqual({ target: 'Calculator' });
    expect(res.text).toContain('Opened Calculator — Calculator → mock.');
    expect(res.text).toContain('Foreground window: "Calculator" (calculator)');
    expect(run.steps.some((s) => s.title === 'Opened Calculator' && s.detail === 'Calculator → mock')).toBe(true);
    expect(res.image).toBeTruthy();
  });

  it('keeps polling until the foreground window changes, then reads it', async () => {
    const { helper, run } = runWithShot();
    let infos = 0;
    helper.infoImpl = async () => {
      infos++;
      // 1st: before launch. 2nd: still the old window (just launched). 3rd+: the new app window.
      if (infos <= 2) return { ...helper.infoData, foreground: { hwnd: 10, title: 'Notes', process: 'notepad' } };
      return { ...helper.infoData, foreground: { hwnd: 77, title: 'Paint', process: 'mspaint' } };
    };
    helper.open = async (args: { target: string }) => {
      helper.calls.push({ name: 'open', args });
      return { opened: args.target, method: 'alias', resolved: 'mspaint.exe' };
    };
    const res = await executeTool(run, 'open', { target: 'Paint' });
    expect(res.isError).toBeFalsy();
    expect(infos).toBeGreaterThanOrEqual(4);
    expect(res.text).toContain('Opened Paint — Paint → alias.');
    expect(res.text).toContain('Foreground window: "Paint" (mspaint)');
  });

  it('open still returns a screenshot when no foreground change is reported', async () => {
    const { helper, run } = runWithShot();
    helper.open = async (args: { target: string }) => {
      helper.calls.push({ name: 'open', args });
      return { opened: args.target };
    };
    // No foreground change at all: the wait times out (2 s) and the tool settles for 80 ms instead of failing.
    const res = await executeTool(run, 'open', { target: 'https://example.com' });
    expect(res.isError).toBeFalsy();
    expect(res.text).toContain('Opened https://example.com — https://example.com.');
    expect(res.text).toContain('Foreground window: "Notes" (notepad)');
    expect(res.image).toBeTruthy();
  }, 15_000);
});

describe('executeTool: risk gate', () => {
  it('asks before risky clicks and denies without acting', async () => {
    const { helper, run } = runWithShot({ settings: { confirmRisky: true } });
    run.riskDecisions.push('deny');
    const res = await executeTool(run, 'click', { x: 100, y: 200, target: 'Delete account' });
    expect(run.riskShown).toHaveLength(1);
    expect(run.riskShown[0]).toMatchObject({ risky: true, label: 'Delete account', key: 'click:delete' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('The user denied this action');
    expect(res.text).toContain('Clicked "Delete account"');
    expect(helper.callsOf('click')).toHaveLength(0);
    expect(run.ownInputs).toBe(0);
  });

  it('does not ask when confirmRisky is off', async () => {
    const { helper, run } = runWithShot({ settings: { confirmRisky: false } });
    const res = await executeTool(run, 'click', { x: 100, y: 200, target: 'Delete account' });
    expect(res.isError).toBeFalsy();
    expect(run.riskShown).toHaveLength(0);
    expect(helper.callsOf('click')).toHaveLength(1);
  });

  it('uses the accessibility element under the cursor for risk assessment', async () => {
    const helper = new FakeHelper();
    const run = new FakeRun(helper, { settings: { confirmRisky: true } });
    run.setLastShot({ ...TEST_SHOT });
    run.setLastUia({
      hwnd: 10,
      title: 'Composer',
      text: '',
      elements: [
        { role: 'button', name: 'Discard draft', x: 0, y: 0, w: 120, h: 40 },
        { role: 'button', name: 'Send', x: 10, y: 10, w: 60, h: 24 },
      ],
      count: 2,
      truncated: false,
    });
    run.riskDecisions.push('deny');
    const res = await executeTool(run, 'click', { x: 30, y: 20 });
    expect(run.riskShown).toHaveLength(1);
    expect(run.riskShown[0].label).toBe('Send');
    expect(res.isError).toBe(true);
    expect(helper.callsOf('click')).toHaveLength(0);
  });

  it('allow_run remembers the risky action key for the rest of the run', async () => {
    const { helper, run } = runWithShot({ settings: { confirmRisky: true } });
    run.riskDecisions.push('allow_run');
    const a = await executeTool(run, 'click', { x: 10, y: 10, target: 'Delete' });
    const b = await executeTool(run, 'click', { x: 20, y: 20, target: 'Delete' });
    expect(a.isError).toBeFalsy();
    expect(b.isError).toBeFalsy();
    expect(run.riskShown).toHaveLength(1);
    expect(helper.callsOf('click')).toHaveLength(2);
  });

  it('allow once asks again next time', async () => {
    const { helper, run } = runWithShot({ settings: { confirmRisky: true } });
    run.riskDecisions.push('allow', 'allow');
    const a = await executeTool(run, 'click', { x: 10, y: 10, target: 'Delete' });
    const b = await executeTool(run, 'click', { x: 20, y: 20, target: 'Delete' });
    expect(a.isError).toBeFalsy();
    expect(b.isError).toBeFalsy();
    expect(run.riskShown).toHaveLength(2);
  });

  it('risky shortcuts like Alt+F4 are gated', async () => {
    const { helper, run } = runWithShot({ settings: { confirmRisky: true } });
    run.riskDecisions.push('deny');
    const res = await executeTool(run, 'key', { combo: 'alt+f4' });
    expect(run.riskShown[0]).toMatchObject({ risky: true, key: 'key:alt+f4' });
    expect(run.riskShown[0].reason).toContain('closes the active window');
    expect(res.isError).toBe(true);
    expect(helper.callsOf('key')).toHaveLength(0);
  });

  it('Enter while focused on a risky control is gated, but Ctrl+S is not', async () => {
    const helper = new FakeHelper();
    helper.uiaData = {
      ...helper.uiaData,
      focused: { role: 'button', name: 'Place order', x: 0, y: 0, w: 50, h: 20, focused: true },
    };
    const run = new FakeRun(helper, { settings: { confirmRisky: true } });
    run.setLastShot({ ...TEST_SHOT });
    run.setLastUia({
      hwnd: 1,
      title: 'Dialog',
      text: '',
      elements: [],
      count: 1,
      truncated: false,
      focused: { role: 'button', name: 'Place order', x: 0, y: 0, w: 50, h: 20, focused: true },
    });
    const ok = await executeTool(run, 'key', { combo: 'ctrl+s' });
    expect(ok.isError).toBeFalsy();
    expect(run.riskShown).toHaveLength(0);
    // A follow-up look refreshes the accessibility snapshot including the focused control.
    const looked = await executeTool(run, 'look', {});
    expect(looked.isError).toBeFalsy();

    run.riskDecisions.push('deny');
    const denied = await executeTool(run, 'key', { combo: 'enter' });
    expect(run.riskShown).toHaveLength(1);
    expect(run.riskShown[0].reason).toContain('enter');
    expect(denied.isError).toBe(true);
  });

  it('confirmAll asks before every action, even harmless ones', async () => {
    const { helper, run } = runWithShot({ settings: { confirmRisky: false, confirmAll: true } });
    run.riskDecisions.push('allow');
    const res = await executeTool(run, 'click', { x: 10, y: 10, target: 'Save' });
    expect(res.isError).toBeFalsy();
    expect(run.riskShown).toHaveLength(1);
    expect(run.riskShown[0].key).toBe('click:save');
    expect(run.riskShown[0].reason).toContain('approve every action');
    expect(helper.callsOf('click')).toHaveLength(1);
  });
});
