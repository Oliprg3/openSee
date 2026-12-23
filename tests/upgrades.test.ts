import { describe, expect, it } from 'vitest';
import { describeCombo, parseKeyCombo, splitKeySequence } from '../src/shared/keys';
import { assessActionRisk, assessKeyRisk } from '../src/shared/risk';
import { buildDrawOps, executeTool, type DrawOp } from '../src/main/tools';
import type { ShotInfo } from '../src/shared/types';
import { FakeHelper, FakeRun, TEST_SHOT } from './helpers';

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

describe('splitKeySequence', () => {
  it('splits sequences on commas, semicolons and the word "then"', () => {
    expect(splitKeySequence('ctrl+a, delete')).toEqual(['ctrl+a', 'delete']);
    expect(splitKeySequence('down; down; enter')).toEqual(['down', 'down', 'enter']);
    expect(splitKeySequence('ctrl+k then esc')).toEqual(['ctrl+k', 'esc']);
    expect(splitKeySequence('ctrl+a, ctrl+c; ctrl+v then enter')).toEqual(['ctrl+a', 'ctrl+c', 'ctrl+v', 'enter']);
  });

  it('keeps commas that belong to a key name and ignores empty pieces', () => {
    expect(splitKeySequence('ctrl+,')).toEqual(['ctrl+,']);
    expect(splitKeySequence('ctrl+a,, ; ,ctrl+b')).toEqual(['ctrl+a', 'ctrl+b']);
    expect(splitKeySequence('')).toEqual([]);
    expect(splitKeySequence('   ;  ')).toEqual([]);
    expect(splitKeySequence('alt+f4, enter')).toEqual(['alt+f4', 'enter']);
    expect(describeCombo('ctrl+a')).toBe('Ctrl+A');
  });
});

describe('assessKeyRisk: sequences', () => {
  it('gates a risky combo hidden later in a sequence', () => {
    const r = assessKeyRisk({ combo: 'ctrl+a, alt+f4' });
    expect(r).toMatchObject({ risky: true, key: 'key:alt+f4' });
    expect(r.reason).toContain('closes the active window');
    expect(assessActionRisk('key', { combo: 'down; shift+delete' })).toMatchObject({
      risky: true,
      key: 'key:shift+delete',
    });
  });

  it('gates enter/delete in a sequence when the target looks risky', () => {
    const r = assessKeyRisk({ combo: 'ctrl+a, delete', target: 'Delete account' });
    expect(r.risky).toBe(true);
    expect(r.reason).toContain('delete');
    expect(r.key.startsWith('key:')).toBe(true);
    expect(assessKeyRisk({ combo: 'down; enter', target: 'Place order' }).risky).toBe(true);
    expect(assessKeyRisk({ combo: 'enter', target: 'Place order' }).label).toBe('Place order');
  });

  it('treats ordinary sequences as safe and parses punctuation combos', () => {
    expect(assessKeyRisk({ combo: 'down; down; enter' }).risky).toBe(false);
    expect(assessKeyRisk({ combo: 'ctrl+a, ctrl+c' }).risky).toBe(false);
    expect(parseKeyCombo('ctrl+,').vks).toEqual([0x11, 0xbc]);
  });
});

describe('executeTool: type upgrades', () => {
  it('passes clear and submit flags and describes them', async () => {
    const { helper, run } = runWithShot();
    const res = await executeTool(run, 'type', { text: 'new value', clear: true, submit: true });
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('type')[0].args).toEqual({ text: 'new value', clear: true, submit: true });
    expect(res.text).toContain('Typed "new value"');
    expect(res.text).toContain('(clear first, then submit)');
  });

  it('omits false flags from the payload', async () => {
    const { helper, run } = runWithShot();
    await executeTool(run, 'type', { text: 'plain', clear: false, submit: false });
    expect(helper.callsOf('type')[0].args).toEqual({ text: 'plain' });
  });

  it('pastes long text and emoji instead of typing them key by key', async () => {
    const { helper, run } = runWithShot();
    const long = 'x'.repeat(161);
    await executeTool(run, 'type', { text: long, target: 'Notes' });
    expect(helper.callsOf('type')[0].args).toEqual({ text: long, paste: true });
    expect(run.steps.find((s) => s.title.startsWith('Typed'))?.detail).toContain('pasted');

    helper.calls = [];
    const emoji = 'hello 😀';
    await executeTool(run, 'type', { text: emoji });
    expect(helper.callsOf('type')[0].args).toEqual({ text: emoji, paste: true });

    // Exactly 160 plain characters still go through direct typing.
    helper.calls = [];
    const edge = 'x'.repeat(160);
    await executeTool(run, 'type', { text: edge });
    expect(helper.callsOf('type')[0].args).toEqual({ text: edge });
  });

  it('clicks the target point before typing and combines flags', async () => {
    const { helper, run } = runWithShot();
    await executeTool(run, 'type', { text: 'hello', x: 40, y: 60, clear: true, submit: true });
    const names = helper.names();
    expect(names.indexOf('click')).toBeLessThan(names.indexOf('type'));
    expect(helper.callsOf('click')[0].args).toEqual({ x: 180, y: 170, button: 'left', clicks: 1 });
    expect(helper.callsOf('type')[0].args).toEqual({ text: 'hello', clear: true, submit: true });
  });

  it('does not ask for a screenshot when typing into the focused field', async () => {
    const helper = new FakeHelper();
    helper.shot = async () => {
      throw new Error('shot should not be needed');
    };
    const run = new FakeRun(helper, { settings: { confirmRisky: true } });
    const res = await executeTool(run, 'type', { text: 'focused' });
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('type')).toHaveLength(1);
    expect(res.text).toContain('Follow-up screenshot failed');
  });
});

describe('executeTool: key upgrades', () => {
  it('repeats a single key with a gap, without needing a screenshot', async () => {
    const helper = new FakeHelper();
    helper.shot = async () => {
      throw new Error('shot should not be needed');
    };
    const run = new FakeRun(helper);
    const res = await executeTool(run, 'key', { combo: 'down', repeat: 5 });
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('key')).toHaveLength(1);
    expect(helper.callsOf('key')[0].args).toEqual({ vks: [0x28], repeat: 5, gapMs: 30 });
    expect(res.text).toContain('Pressed down ×5');
    expect(res.text).toContain('Follow-up screenshot failed');
    expect(run.steps.find((s) => s.type === 'tool')?.detail).toBe('shortcut down');
  });

  it('clamps repeats and omits the repeat fields when it is 1', async () => {
    const helper = new FakeHelper();
    const run = new FakeRun(helper);
    await executeTool(run, 'key', { combo: 'tab', repeat: 999 });
    expect(helper.callsOf('key')[0].args).toEqual({ vks: [0x09], repeat: 25, gapMs: 30 });
    helper.calls = [];
    await executeTool(run, 'key', { combo: 'tab', repeat: 1 });
    expect(helper.callsOf('key')[0].args).toEqual({ vks: [0x09] });
  });

  it('runs a key sequence in order with one press per combo', async () => {
    const helper = new FakeHelper();
    const run = new FakeRun(helper);
    const res = await executeTool(run, 'key', { combo: 'ctrl+a, delete', repeat: 9 });
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('key').map((c) => c.args)).toEqual([{ vks: [0x11, 0x41] }, { vks: [0x2e] }]);
    expect(res.text).toContain('Pressed Ctrl+A, delete');
    expect(run.steps.find((s) => s.type === 'tool')?.detail).toBe('sequence: Ctrl+A, delete');
  });

  it('groups repeated combos in a sequence and keeps the target in the guide label', async () => {
    const { helper, run } = runWithShot({ mode: 'guide' });
    const res = await executeTool(run, 'key', { combo: 'down; down; down; enter', target: 'Menu' });
    expect(res.isError).toBeFalsy();
    expect(res.text).toContain('Guide mode');
    expect(helper.callsOf('key')).toHaveLength(0);
    expect(run.highlights[0]).toEqual({ x: 100, y: 100, label: 'down ×3, Enter — Menu' });
  });
});

describe('executeTool: zoom', () => {
  it('reports clear errors for missing args or when there is no screenshot yet', async () => {
    const helper = new FakeHelper();
    const run = new FakeRun(helper);
    const a = await executeTool(run, 'zoom', { x: 1, y: 2, w: 3 });
    expect(a.isError).toBe(true);
    expect(a.text).toContain('zoom requires numeric x, y, w and h');
    const b = await executeTool(run, 'zoom', { x: 1, y: 2, w: 3, h: 4 });
    expect(b.isError).toBe(true);
    expect(b.text).toContain('No screenshot yet');
    const c = await executeTool(run, 'zoom', { x: 1, y: 2, w: 0, h: 4 });
    expect(c.isError).toBe(true);
    expect(c.text).toContain('positive w and h');
    expect(helper.callsOf('shot')).toHaveLength(0);
  });

  it('crops the requested region of the previous screenshot and maps it to physical pixels', async () => {
    const { helper, run } = runWithShot();
    const zoomed: ShotInfo = {
      image: 'Wk9PTQ==',
      mime: 'image/jpeg',
      originX: 300,
      originY: 450,
      screenW: 1920,
      screenH: 1080,
      imgW: 800,
      imgH: 400,
      scale: 1,
    };
    helper.shotData = zoomed;
    const res = await executeTool(run, 'zoom', { x: 100, y: 200, w: 400, h: 200 });
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('shot')).toHaveLength(1);
    // Image region (100,200,400,200), scale 0.5, origin (100,50) → screen (300,450,800,400).
    expect(helper.callsOf('shot')[0].args).toEqual({ x: 300, y: 450, w: 800, h: 400, maxWidth: 1280, quality: 85 });
    expect(run.getLastShot()).toEqual(zoomed);
    expect(res.image).toEqual({ data: 'Wk9PTQ==', mime: 'image/jpeg' });
    expect(res.text).toContain('Zoomed in on the region (100, 200) size 400×200 of the previous screenshot');
    expect(res.text).toContain('New screenshot: 800×400 px');
    expect(res.text).toContain('Screenshot: 800x400 px');
    expect(run.steps.find((s) => s.type === 'tool')?.detail).toBe('100,200 · 400×200 → 800×400');
    // The UIA snapshot is refreshed for the zoomed screenshot.
    expect(helper.callsOf('uia')[0].args).toEqual({ maxElements: 50, maxDepth: 12, budgetMs: 300 });
    expect(run.getLastUia()?.title).toBe('Notes');
  });

  it('uses pixel coordinates of the zoomed image for the next action', async () => {
    const { helper, run } = runWithShot();
    helper.shotData = {
      ...TEST_SHOT,
      image: 'Wk9PTQ==',
      originX: 300,
      originY: 450,
      imgW: 800,
      imgH: 400,
      scale: 1,
    };
    await executeTool(run, 'zoom', { x: 100, y: 200, w: 400, h: 200 });
    helper.calls = [];
    await executeTool(run, 'click', { x: 50, y: 60, target: 'OK' });
    // Zoomed shot origin (300,450), scale 1 → physical (350, 510).
    expect(helper.callsOf('click')[0].args).toEqual({ x: 350, y: 510, button: 'left', clicks: 1 });
    expect(run.steps.some((s) => s.title === 'Clicked "OK"' && s.detail === 'left at (50, 60)')).toBe(true);
  });

  it('clamps the crop to the previous screenshot', async () => {
    const { helper, run } = runWithShot();
    helper.shotData = { ...TEST_SHOT, image: 'Wg==', imgW: 1280, imgH: 20 };
    const res = await executeTool(run, 'zoom', { x: -20, y: 700, w: 2000, h: 2000 });
    expect(res.isError).toBeFalsy();
    // Clamped to (0,700) with size 1280×20, then mapped through scale 0.5 → physical 2560×40 at (100,1450).
    expect(helper.callsOf('shot')[0].args).toEqual({ x: 100, y: 1450, w: 2560, h: 40, maxWidth: 1280, quality: 85 });
    expect(res.text).toContain('Zoomed in on the region (0, 700) size 1280×20');
    expect(run.steps.find((s) => s.title === 'Zoomed in')?.detail).toBe('0,700 · 1280×20 → 1280×20');
  });

  it('tolerates a failing UI snapshot and keeps going with the screenshot only', async () => {
    const { helper, run } = runWithShot();
    helper.uiaError = new Error('uia down');
    const res = await executeTool(run, 'zoom', { x: 0, y: 0, w: 10, h: 10 });
    expect(res.isError).toBeFalsy();
    expect(run.getLastUia()).toBeNull();
    expect(res.text).not.toContain('UI elements of the foreground window');
  });
});

describe('buildDrawOps', () => {
  it('maps a rect given by x/y/w/h to physical pixels in the latest screenshot', () => {
    // Scaled shot: origin (100,50), scale 0.5. Image rect (100,200,100,50) → phys (300,450)-(500,550).
    const ops = buildDrawOps([{ type: 'rect', x: 100, y: 200, w: 100, h: 50 }], SCALED_SHOT);
    expect(ops).toHaveLength(1);
    const op = ops[0] as Extract<DrawOp, { kind: 'path' }>;
    expect(op.kind).toBe('path');
    expect(op.closed).toBe(true);
    expect(op.points[0]).toEqual({ x: 300, y: 450 });
    expect(op.points).toContainEqual({ x: 500, y: 450 });
    expect(op.points).toContainEqual({ x: 500, y: 550 });
    expect(op.points).toContainEqual({ x: 300, y: 550 });
    // Perimeter 200+100+200+100 = 600 px → 600 * 0.8 = 480 ms.
    expect(op.durationMs).toBe(480);
    // Points are densified so the helper can draw smooth motion.
    for (let i = 1; i < op.points.length; i++) {
      expect(Math.hypot(op.points[i].x - op.points[i - 1].x, op.points[i].y - op.points[i - 1].y)).toBeLessThanOrEqual(11);
    }
  });

  it('accepts rect corners in any order, negative sizes and kind aliases', () => {
    const fromCorners = buildDrawOps(
      [{ kind: 'rect', points: [{ x: 200, y: 250 }, { x: 100, y: 200 }] }],
      SCALED_SHOT,
    );
    expect(fromCorners).toHaveLength(1);
    expect((fromCorners[0] as Extract<DrawOp, { kind: 'path' }>).points[0]).toEqual({ x: 300, y: 450 });

    const negative = buildDrawOps([{ type: 'rect', x: 200, y: 250, w: -100, h: -50 }], SCALED_SHOT);
    expect(negative).toHaveLength(1);
    expect((negative[0] as Extract<DrawOp, { kind: 'path' }>).points).toContainEqual({ x: 500, y: 450 });

    // Degenerate boxes are skipped.
    expect(buildDrawOps([{ type: 'rect', x: 0, y: 0, w: 0, h: 10 }], TEST_SHOT)).toEqual([]);
    expect(buildDrawOps([{ type: 'rect', x: 10, y: 10, w: 0.5, h: 10 }], TEST_SHOT)).toEqual([]);
  });

  it('approximates an ellipse with a closed smooth ring', () => {
    const ops = buildDrawOps([{ type: 'ellipse', x: 0, y: 0, w: 100, h: 100 }], TEST_SHOT);
    expect(ops).toHaveLength(1);
    const op = ops[0] as Extract<DrawOp, { kind: 'path' }>;
    expect(op.kind).toBe('path');
    expect(op.closed).toBe(true);
    expect(op.points.length).toBeGreaterThanOrEqual(48);
    // First sample is at angle 0 → (100, 50) on the circle centred at (50, 50).
    expect(op.points[0]).toEqual({ x: 100, y: 50 });
    for (const p of op.points) {
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.x).toBeLessThanOrEqual(100);
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeLessThanOrEqual(100);
    }
    // Circumference ≈ π*100 ≈ 314 px → ~251 ms, clamped inside the normal range.
    expect(op.durationMs).toBeGreaterThan(220);
    expect(op.durationMs).toBeLessThan(280);
  });

  it('draws lines without smoothing and densifies them to ~10 px steps', () => {
    const ops = buildDrawOps([{ type: 'line', points: [{ x: 10, y: 20 }, { x: 110, y: 20 }] }], TEST_SHOT);
    expect(ops).toHaveLength(1);
    const op = ops[0] as Extract<DrawOp, { kind: 'path' }>;
    expect(op.closed).toBe(false);
    expect(op.points).toHaveLength(11);
    expect(op.points[0]).toEqual({ x: 10, y: 20 });
    expect(op.points[10]).toEqual({ x: 110, y: 20 });
    // 100 px length * 0.8 = 80 → clamped to the 120 ms minimum.
    expect(op.durationMs).toBe(120);
  });

  it('smooths freehand strokes with a Catmull-Rom curve unless smooth is false', () => {
    const points = [
      { x: 0, y: 0 },
      { x: 50, y: 0 },
      { x: 50, y: 50 },
    ];
    const smoothed = buildDrawOps([{ type: 'stroke', points }], TEST_SHOT);
    const straight = buildDrawOps([{ type: 'stroke', points, smooth: false }], TEST_SHOT);
    expect(smoothed).toHaveLength(1);
    expect(straight).toHaveLength(1);
    const smoothOp = smoothed[0] as Extract<DrawOp, { kind: 'path' }>;
    const straightOp = straight[0] as Extract<DrawOp, { kind: 'path' }>;
    expect(smoothOp.points.length).toBeGreaterThan(straightOp.points.length);
    // The original vertices are still on the curve.
    expect(smoothOp.points[0]).toEqual({ x: 0, y: 0 });
    expect(smoothOp.points).toContainEqual({ x: 50, y: 0 });
    expect(smoothOp.points).toContainEqual({ x: 50, y: 50 });
    expect(straightOp.points).toHaveLength(11);
    expect(straightOp.durationMs).toBe(120);
    // A closed stroke reports closed and needs at least 3 points to be smoothed.
    const tri = buildDrawOps(
      [{ type: 'stroke', closed: true, points: [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 20, y: 40 }] }],
      TEST_SHOT,
    );
    expect((tri[0] as Extract<DrawOp, { kind: 'path' }>).closed).toBe(true);
  });

  it('clamps stroke coordinates to the screenshot, caps points and skips short strokes', () => {
    const line = buildDrawOps([{ type: 'line', points: [{ x: -50, y: -50 }, { x: 5000, y: 5000 }] }], TEST_SHOT);
    const op = line[0] as Extract<DrawOp, { kind: 'path' }>;
    expect(op.points[0]).toEqual({ x: 0, y: 0 });
    expect(op.points[op.points.length - 1]).toEqual({ x: 1279, y: 719 });

    // A long stroke has its input capped at 400 points and output capped at 1600 points.
    const many = Array.from({ length: 500 }, (_, i) => ({ x: (i * 37) % 1200, y: (i * 91) % 700 }));
    const big = buildDrawOps([{ type: 'stroke', points: many }], TEST_SHOT);
    const bigOp = big[0] as Extract<DrawOp, { kind: 'path' }>;
    expect(bigOp.points.length).toBeLessThanOrEqual(1600);
    expect(bigOp.durationMs).toBeLessThanOrEqual(2400);

    // Strokes with fewer than 2 points are ignored.
    expect(buildDrawOps([{ type: 'stroke', points: [{ x: 1, y: 2 }] }], TEST_SHOT)).toEqual([]);
    expect(buildDrawOps([{ type: 'line', points: [{ x: 1, y: 2 }] }], TEST_SHOT)).toEqual([]);
    expect(buildDrawOps([{ type: 'stroke' }, { type: 'rect' }, { type: 'unknown' }], TEST_SHOT)).toEqual([]);
    expect(buildDrawOps('nope', TEST_SHOT)).toEqual([]);
  });

  it('creates text labels with natural durations and clamping', () => {
    const ops = buildDrawOps(
      [
        { type: 'text', text: '  Hello   world  ', x: 100, y: 200 },
        { type: 'text', text: 'From points', points: [{ x: 10, y: 20 }] },
        { type: 'text', text: 'Quick', x: 5, y: 6, durationMs: 1 },
        { type: 'text', text: 'Long', x: 5, y: 6, durationMs: 99999 },
        { type: 'text', text: '   ', x: 5, y: 6 },
        { type: 'text', text: 'No position' },
      ],
      TEST_SHOT,
    );
    // "Hello world" = 11 chars → 1600 + round(11 * 1.25) = 1600 + 14 = 1614 ms.
    expect(ops[0]).toEqual({ kind: 'label', x: 100, y: 200, text: 'Hello world', durationMs: 1614 });
    expect(ops[1]).toEqual({
      kind: 'label',
      x: 10,
      y: 20,
      text: 'From points',
      durationMs: 1600 + Math.round('From points'.length * 1.25),
    });
    expect(ops[2]).toMatchObject({ kind: 'label', text: 'Quick', durationMs: 300 });
    expect(ops[3]).toMatchObject({ kind: 'label', text: 'Long', durationMs: 4000 });
    expect(ops).toHaveLength(4);

    // Labels on a scaled screenshot map to physical pixels.
    const scaled = buildDrawOps([{ type: 'text', text: 'Hi', x: 100, y: 200 }], SCALED_SHOT);
    expect(scaled[0]).toMatchObject({ kind: 'label', x: 300, y: 450, text: 'Hi' });
    // Very long labels are cut at 80 characters and capped at the max duration.
    const long = buildDrawOps([{ type: 'text', text: 'z'.repeat(200), x: 1, y: 2 }], TEST_SHOT);
    expect((long[0] as Extract<DrawOp, { kind: 'label' }>).text).toHaveLength(80);
    expect((long[0] as Extract<DrawOp, { kind: 'label' }>).durationMs).toBe(1700);
  });

  it('caps the number of shapes per call at 40', () => {
    const many = Array.from({ length: 45 }, (_, i) => ({ type: 'line', points: [{ x: i, y: 0 }, { x: i, y: 20 }] }));
    expect(buildDrawOps(many, TEST_SHOT)).toHaveLength(40);
  });
});

describe('executeTool: draw', () => {
  it('executes the normalized draw operations in Act mode and takes a follow-up screenshot', async () => {
    const { helper, run } = runWithShot();
    const res = await executeTool(run, 'draw', {
      shapes: [
        { type: 'rect', x: 100, y: 200, w: 100, h: 50 },
        { type: 'text', text: 'Click here', x: 110, y: 280 },
      ],
      target: 'the button',
    });
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('draw')).toHaveLength(1);
    expect(helper.callsOf('draw')[0].args).toEqual({
      shapes: buildDrawOps(
        [
          { type: 'rect', x: 100, y: 200, w: 100, h: 50 },
          { type: 'text', text: 'Click here', x: 110, y: 280 },
        ],
        SCALED_SHOT,
      ),
    });
    expect(res.image?.data).toBe(TEST_SHOT.image);
    expect(res.text).toContain('Drew the button');
    expect(res.text).toContain('1 stroke + 1 label');
    const step = run.steps.find((s) => s.type === 'tool' && s.title === 'Drew the button');
    expect(step?.detail).toBe('1 stroke + 1 label — the button');
    expect(step?.status).toBe('ok');
    expect(run.ownInputs).toBeGreaterThanOrEqual(2);
  });

  it('describes shapes when no target is given', async () => {
    const { helper, run } = runWithShot();
    const res = await executeTool(run, 'draw', {
      shapes: [
        { type: 'line', points: [{ x: 0, y: 0 }, { x: 100, y: 0 }] },
        { type: 'rect', x: 10, y: 10, w: 20, h: 20 },
        { type: 'text', text: 'A', x: 0, y: 50 },
        { type: 'text', text: 'B', x: 0, y: 70 },
      ],
    });
    expect(res.isError).toBeFalsy();
    expect(res.text).toContain('Drew 2 strokes + 2 labels');
    expect(helper.callsOf('draw')).toHaveLength(1);
  });

  it('rejects draw calls without usable shapes and never calls the helper', async () => {
    const { helper, run } = runWithShot();
    for (const args of [{}, { shapes: [] }, { shapes: [{ type: 'rect', x: 1, y: 1, w: 0, h: 0 }] }]) {
      const res = await executeTool(run, 'draw', args);
      expect(res.isError).toBe(true);
      expect(res.text).toContain('draw requires shapes');
    }
    expect(helper.callsOf('draw')).toHaveLength(0);
  });

  it('plans instead of drawing in Dry run mode', async () => {
    const { helper, run } = runWithShot({ mode: 'dry' });
    const res = await executeTool(run, 'draw', {
      shapes: [{ type: 'rect', x: 100, y: 200, w: 100, h: 50 }],
      target: 'the plot',
    });
    expect(res.isError).toBeFalsy();
    expect(res.text).toContain('Dry run — nothing was executed');
    expect(res.text).toContain('Drew the plot');
    expect(helper.callsOf('draw')).toHaveLength(0);
    expect(run.ownInputs).toBe(0);
    const plan = run.steps.find((s) => s.type === 'plan');
    expect(plan).toMatchObject({ title: 'Drew the plot', detail: '1 stroke — the plot', status: 'planned' });
  });

  it('highlights the anchor point in Guide mode instead of drawing', async () => {
    const { helper, run } = runWithShot({ mode: 'guide' });
    // Rect anchor is its top-left corner: image (100,200) → physical (300,450).
    const res = await executeTool(run, 'draw', {
      shapes: [{ type: 'rect', x: 100, y: 200, w: 100, h: 50 }],
      target: 'the button',
    });
    expect(res.isError).toBeFalsy();
    expect(res.text).toContain('Guide mode — nothing was executed');
    expect(res.text).toContain('"the button"');
    expect(helper.callsOf('draw')).toHaveLength(0);
    expect(run.highlights).toEqual([{ x: 300, y: 450, label: 'the button' }]);

    // A text-only draw anchors on the label position instead.
    await executeTool(run, 'draw', { shapes: [{ type: 'text', text: 'Note', x: 40, y: 20 }] });
    expect(run.highlights[1]).toEqual({ x: 180, y: 90, label: 'draw here' });
  });

  it('can run inside a batch (intermediate steps skip their follow-up screenshot)', async () => {
    const { helper, run } = runWithShot();
    const res = await executeTool(run, 'batch', {
      steps: [
        { tool: 'draw', args: { shapes: [{ type: 'rect', x: 100, y: 200, w: 100, h: 50 }] } },
        { tool: 'click', args: { x: 10, y: 20, target: 'Next' } },
      ],
    });
    expect(res.isError).toBeFalsy();
    expect(helper.callsOf('draw')).toHaveLength(1);
    expect(helper.callsOf('click')).toHaveLength(1);
    expect(res.text).toContain('Drew 1 stroke');
    expect(res.text).toContain('Clicked "Next"');
  });
});
