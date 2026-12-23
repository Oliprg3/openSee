import { describe, expect, it } from 'vitest';
import {
  buildInkShapes,
  DEFAULT_INK_COLOR,
  INK_COLORS,
  INK_COLOR_NAMES,
  MAX_INK_BATCH,
  MAX_INK_LABEL,
  MAX_INK_POINTS,
  MAX_INK_SHAPES,
  MAX_INK_TEXT,
  maxInkMarker,
  mergeInkScene,
  parseInkRequest,
  shotPointToDip,
  type InkBatch,
  type InkDraft,
  type InkMapper,
  type InkScene,
  type InkShape,
} from '../src/shared/ink';
import { executeTool } from '../src/main/tools';
import type { ShotInfo } from '../src/shared/types';
import { FakeHelper, FakeRun, TEST_SHOT } from './helpers';

function parsed(raw: unknown): InkBatch {
  const res = parseInkRequest(raw);
  if (!res.ok) throw new Error(`expected valid ink request: ${res.error}`);
  return res.batch;
}

function parseError(raw: unknown): string {
  const res = parseInkRequest(raw);
  expect(res.ok).toBe(false);
  return res.ok ? '' : res.error;
}

const DOUBLE_MAPPER: InkMapper = {
  point: (p) => ({ x: p.x * 2, y: p.y * 2 }),
  length: (px) => px * 2,
};

function ids() {
  let n = 0;
  return () => `i${++n}`;
}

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

describe('ink palette', () => {
  it('defines every palette color and defaults to coral', () => {
    expect(DEFAULT_INK_COLOR).toBe('coral');
    for (const name of INK_COLOR_NAMES) {
      expect(INK_COLORS[name]).toMatch(/^#[0-9a-f]{6}$/i);
    }
    expect(Object.keys(INK_COLORS).sort()).toEqual([...INK_COLOR_NAMES].sort());
  });
});

describe('parseInkRequest', () => {
  it('accepts an empty request and defaults', () => {
    expect(parseInkRequest({})).toEqual({
      ok: true,
      batch: { shapes: [], color: 'coral', clear: false, replace: false },
    });
    expect(parseInkRequest(null)).toEqual({
      ok: true,
      batch: { shapes: [], color: 'coral', clear: false, replace: false },
    });
    expect(parsed({ clear: true, replace: true, color: 'AQUA' })).toEqual({
      shapes: [],
      color: 'aqua',
      clear: true,
      replace: true,
    });
  });

  it('normalizes circle / ellipse forms into bounding-box drafts', () => {
    expect(parsed({ shapes: [{ type: 'circle', x: 10, y: 20, w: 100, h: 60 }] }).shapes[0]).toEqual({
      kind: 'circle',
      cx: 60,
      cy: 50,
      rx: 50,
      ry: 30,
    });
    expect(parsed({ shapes: [{ type: 'ellipse', cx: 50, cy: 40, rx: 30, ry: 20 }] }).shapes[0]).toEqual({
      kind: 'circle',
      cx: 50,
      cy: 40,
      rx: 30,
      ry: 20,
    });
    expect(parsed({ shapes: [{ type: 'oval', cx: 50, cy: 40, r: 15 }] }).shapes[0]).toEqual({
      kind: 'circle',
      cx: 50,
      cy: 40,
      rx: 15,
      ry: 15,
    });
    // Negative width/height and reversed points normalize to the same box.
    const reversed = parsed({
      shapes: [
        { type: 'circle', x: 100, y: 100, w: -80, h: -40 },
        { type: 'ellipse', points: [{ x: 100, y: 100 }, { x: 20, y: 60 }] },
      ],
    }).shapes;
    expect(reversed[0]).toEqual({ kind: 'circle', cx: 60, cy: 80, rx: 40, ry: 20 });
    expect(reversed[1]).toEqual(reversed[0]);
  });

  it('rejects circles without a usable center and radius', () => {
    expect(parseError({ shapes: [{ type: 'circle', x: 10, y: 20 }] })).toMatch(/circle.*bounding box/);
    expect(parseError({ shapes: [{ type: 'circle', cx: 10, cy: 20, r: 0 }] })).toMatch(/radius/);
    expect(parseError({ shapes: [{ type: 'circle', cx: 10, cy: 20, rx: -4, ry: 0 }] })).toMatch(/radius/);
  });

  it('normalizes rect boxes, points, colors, labels and corner radius', () => {
    expect(parsed({ shapes: [{ type: 'box', x: 20, y: 30, w: 100, h: 50 }] }).shapes[0]).toEqual({
      kind: 'rect',
      x: 20,
      y: 30,
      w: 100,
      h: 50,
      radius: 12,
    });
    expect(
      parsed({
        shapes: [
          { type: 'rect', points: [{ x: 100, y: 80 }, { x: 20, y: 10 }], round: 6, color: 'violet' },
          { type: 'frame', x: 0, y: 0, w: 40, h: 20, radius: -5, label: '  Big   label  ' },
        ],
      }).shapes,
    ).toEqual([
      { kind: 'rect', x: 20, y: 10, w: 80, h: 70, radius: 6, color: 'violet' },
      { kind: 'rect', x: 0, y: 0, w: 40, h: 20, radius: 0, label: 'Big label' },
    ]);
    expect(parseError({ shapes: [{ type: 'rect', x: 1, y: 2, w: 0, h: 10 }] })).toMatch(/rect/);
    expect(parseError({ shapes: [{ type: 'rect', points: [{ x: 1, y: 2 }] }] })).toMatch(/rect/);
  });

  it('normalizes arrows and lines from coordinates, aliases and points', () => {
    expect(parsed({ shapes: [{ type: 'arrow', fromX: 1, fromY: 2, toX: 30, toY: 40 }] }).shapes[0]).toEqual({
      kind: 'arrow',
      x1: 1,
      y1: 2,
      x2: 30,
      y2: 40,
    });
    expect(parsed({ shapes: [{ type: 'pointer', x1: 5, y1: 6, x2: 7, y2: 20, color: 'amber' }] }).shapes[0]).toEqual({
      kind: 'arrow',
      x1: 5,
      y1: 6,
      x2: 7,
      y2: 20,
      color: 'amber',
    });
    expect(
      parsed({ shapes: [{ type: 'arrow', points: [{ x: 1, y: 1 }, { x: 10, y: 10 }], label: 'Look' }] }).shapes[0],
    ).toEqual({ kind: 'arrow', x1: 1, y1: 1, x2: 10, y2: 10, label: 'Look' });
    expect(parsed({ shapes: [{ type: 'line', points: [{ x: 0, y: 0 }, { x: 50, y: 0 }] }] }).shapes[0]).toEqual({
      kind: 'line',
      x1: 0,
      y1: 0,
      x2: 50,
      y2: 0,
    });
    expect(parseError({ shapes: [{ type: 'arrow', fromX: 10, fromY: 10, toX: 11, toY: 11 }] })).toMatch(/on top of each other/);
  });

  it('normalizes freehand paths and caps their points', () => {
    const path = parsed({
      shapes: [{ type: 'squiggle', points: [{ x: 1, y: 2 }, { x: 3, y: 4 }, { x: 5, y: 0 }], closed: true, color: 'white' }],
    }).shapes[0];
    expect(path).toEqual({
      kind: 'path',
      points: [{ x: 1, y: 2 }, { x: 3, y: 4 }, { x: 5, y: 0 }],
      closed: true,
      color: 'white',
    });
    const many = Array.from({ length: 300 }, (_, i) => ({ x: i, y: i * 2 }));
    const capped = parsed({ shapes: [{ type: 'path', points: many }] }).shapes[0];
    expect(capped.kind).toBe('path');
    if (capped.kind === 'path') expect(capped.points).toHaveLength(MAX_INK_POINTS);
    expect(parseError({ shapes: [{ type: 'path', points: [{ x: 1, y: 1 }] }] })).toMatch(/at least 2/);
    expect(parseError({ shapes: [{ type: 'path', points: 'nope' }] })).toMatch(/at least 2/);
  });

  it('normalizes captions, markers and their limits', () => {
    expect(
      parsed({ shapes: [{ type: 'caption', x: 10, y: 20, text: '  Click\n  here  ', color: 'ink' }] }).shapes[0],
    ).toEqual({ kind: 'text', x: 10, y: 20, text: 'Click here', color: 'ink' });
    // Long captions are cleaned and clipped; captions fall back to their point(s) when x/y are absent.
    const long = parsed({ shapes: [{ type: 'text', x: 1, y: 2, text: `  ${'z'.repeat(200)}  ` }] }).shapes[0];
    expect(long.kind).toBe('text');
    if (long.kind === 'text') {
      expect(long.text).toHaveLength(MAX_INK_TEXT);
      expect(long.text).toBe('z'.repeat(MAX_INK_TEXT));
      expect(long.x).toBe(1);
      expect(long.y).toBe(2);
    }
    expect(
      parsed({ shapes: [{ type: 'text', points: [{ x: 9, y: 8 }], text: 'Pointed' }] }).shapes[0],
    ).toMatchObject({ kind: 'text', x: 9, y: 8, text: 'Pointed' });
    // Text accepts its caption through `label`; marker badges are numbered explicitly or left to auto-number.
    expect(parsed({ shapes: [{ type: 'note', x: 1, y: 2, label: 'Note' }] }).shapes[0]).toMatchObject({
      kind: 'text',
      text: 'Note',
    });
    expect(parsed({ shapes: [{ type: 'marker', x: 5, y: 6, n: 4.4 }] }).shapes[0]).toEqual({
      kind: 'marker',
      x: 5,
      y: 6,
      n: 4,
    });
    expect(parsed({ shapes: [{ type: 'pin', x: 5, y: 6, number: 12, color: 'aqua' }] }).shapes[0]).toEqual({
      kind: 'marker',
      x: 5,
      y: 6,
      n: 12,
      color: 'aqua',
    });
    expect(parsed({ shapes: [{ type: 'step', x: 5, y: 6 }] }).shapes[0]).toEqual({ kind: 'marker', x: 5, y: 6 });
    expect(parseError({ shapes: [{ type: 'text', x: 1, y: 2, text: '   ' }] })).toMatch(/non-empty text/);
    expect(parseError({ shapes: [{ type: 'text', text: 'Hi' }] })).toMatch(/x and y/);
    expect(parseError({ shapes: [{ type: 'marker', x: 1, y: 2, n: 0 }] })).toMatch(/between 1 and 999/);
    expect(parseError({ shapes: [{ type: 'marker', y: 2 }] })).toMatch(/x and y/);
  });

  it('cleans and clips per-shape labels and rejects unknown fields', () => {
    const s = parsed({
      shapes: [{ type: 'line', points: [{ x: 0, y: 0 }, { x: 9, y: 9 }], label: `  ${'a\n'.repeat(100)}  ` }],
    }).shapes[0];
    if (!('label' in s) || typeof s.label !== 'string') throw new Error('expected a labeled shape');
    expect(s.label).toHaveLength(MAX_INK_LABEL);
    expect(s.label).not.toContain('\n');
    const unlabeled = parsed({
      shapes: [{ type: 'line', points: [{ x: 0, y: 0 }, { x: 9, y: 9 }], label: '   ' }],
    }).shapes[0];
    expect(unlabeled).toEqual({ kind: 'line', x1: 0, y1: 0, x2: 9, y2: 9 });
    expect(parseError({ shapes: [{ type: 'line', fromX: 10, fromY: 10, toX: 30 }] })).toBe(
      'shape 1 (line): give fromX, fromY, toX, toY (or x1, y1, x2, y2, or two points).',
    );
    expect(parseError({ shapes: [{ type: 'sticker' }] })).toMatch(/unknown type/);
    expect(parseError({ shapes: 'circle' })).toMatch(/shapes must be an array/);
    expect(parseError({ shapes: [null] })).toMatch(/shape 1 must be an object/);
  });

  it('applies a top-level color and validates colors case-insensitively', () => {
    const b = parsed({
      color: 'Aqua',
      shapes: [
        { type: 'line', points: [{ x: 0, y: 0 }, { x: 20, y: 0 }] },
        { type: 'line', points: [{ x: 0, y: 10 }, { x: 20, y: 10 }], color: 'amber' },
      ],
    });
    expect(b.color).toBe('aqua');
    expect(b.shapes[0].color).toBeUndefined();
    expect(b.shapes[1].color).toBe('amber');
    expect(parseError({ color: 'red' })).toBe(
      'annotate: unknown color "red". Use one of: coral, aqua, amber, violet, white, ink.',
    );
    expect(parseError({ shapes: [{ type: 'line', points: [{ x: 0, y: 0 }, { x: 9, y: 9 }], color: 'neon' }] })).toMatch(
      /shape 1: unknown color "neon"/,
    );
    expect(parseError({ color: 7 })).toMatch(/unknown color "7"/);
  });

  it('caps the number of shapes per call', () => {
    const ok = Array.from({ length: MAX_INK_BATCH }, () => ({ type: 'text', x: 1, y: 2, text: 'x' }));
    expect(parsed({ shapes: ok }).shapes).toHaveLength(MAX_INK_BATCH);
    const tooMany = [...ok, { type: 'text', x: 1, y: 2, text: 'x' }];
    expect(parseError({ shapes: tooMany })).toContain(`limit is ${MAX_INK_BATCH}`);
  });
});

describe('buildInkShapes', () => {
  it('maps geometry through the mapper and applies colors, labels and ids', () => {
    const b = parsed({
      color: 'coral',
      shapes: [
        { type: 'circle', cx: 10, cy: 20, rx: 5, ry: 3, color: 'aqua', label: 'Here' },
        { type: 'rect', x: 10, y: 20, w: 50, h: 30, radius: 8 },
        { type: 'arrow', fromX: 1, fromY: 2, toX: 30, toY: 40 },
        { type: 'line', fromX: 4, fromY: 5, toX: 8, toY: 9, color: 'ink' },
        { type: 'path', points: [{ x: 1, y: 1 }, { x: 2, y: 3 }, { x: 4, y: 2 }], closed: true },
        { type: 'text', x: 7, y: 8, text: 'Click' },
        { type: 'marker', x: 9, y: 10, color: 'amber' },
      ],
    });
    const shapes = buildInkShapes(b.shapes, DOUBLE_MAPPER, { color: b.color, startMarker: 0, nextId: ids() });
    expect(shapes).toEqual([
      { id: 'i1', kind: 'circle', cx: 20, cy: 40, rx: 10, ry: 6, color: 'aqua', label: 'Here' },
      { id: 'i2', kind: 'rect', x: 20, y: 40, w: 100, h: 60, radius: 16, color: 'coral' },
      { id: 'i3', kind: 'arrow', x1: 2, y1: 4, x2: 60, y2: 80, color: 'coral' },
      { id: 'i4', kind: 'line', x1: 8, y1: 10, x2: 16, y2: 18, color: 'ink' },
      {
        id: 'i5',
        kind: 'path',
        points: [{ x: 2, y: 2 }, { x: 4, y: 6 }, { x: 8, y: 4 }],
        closed: true,
        color: 'coral',
      },
      { id: 'i6', kind: 'text', x: 14, y: 16, text: 'Click', color: 'coral' },
      { id: 'i7', kind: 'marker', x: 18, y: 20, n: 1, color: 'amber' },
    ]);
  });

  it('clamps the rounded-rect radius after mapping and skips degenerate paths', () => {
    const drafts: InkDraft[] = [
      { kind: 'rect', x: 0, y: 0, w: 10, h: 6, radius: 50 },
      { kind: 'path', points: [{ x: 1, y: 1 }], closed: false },
    ];
    const shapes = buildInkShapes(drafts, DOUBLE_MAPPER, { color: 'coral', startMarker: 0, nextId: ids() });
    expect(shapes).toHaveLength(1);
    expect(shapes[0]).toMatchObject({ kind: 'rect', w: 20, h: 12, radius: 6 });
  });

  it('auto-numbers markers after the scene maximum and continues past explicit numbers', () => {
    const b = parsed({
      shapes: [
        { type: 'marker', x: 1, y: 1 },
        { type: 'marker', x: 2, y: 2, n: 9 },
        { type: 'marker', x: 3, y: 3 },
        { type: 'line', fromX: 0, fromY: 0, toX: 5, toY: 5 },
      ],
    });
    const shapes = buildInkShapes(b.shapes, DOUBLE_MAPPER, { color: b.color, startMarker: 3, nextId: ids() });
    expect(shapes.filter((s): s is Extract<InkShape, { kind: 'marker' }> => s.kind === 'marker').map((s) => s.n)).toEqual([
      4, 9, 10,
    ]);
    expect(maxInkMarker(shapes)).toBe(10);
  });
});

describe('maxInkMarker', () => {
  it('returns zero without markers and the highest badge number otherwise', () => {
    const shapes: InkShape[] = [
      { id: 'a', kind: 'circle', cx: 0, cy: 0, rx: 5, ry: 5, color: 'coral' },
      { id: 'b', kind: 'marker', x: 1, y: 1, n: 3, color: 'coral' },
      { id: 'c', kind: 'marker', x: 2, y: 2, n: 7, color: 'coral' },
    ];
    expect(maxInkMarker([])).toBe(0);
    expect(maxInkMarker([shapes[0]])).toBe(0);
    expect(maxInkMarker(shapes)).toBe(7);
  });
});

describe('mergeInkScene', () => {
  const shape = (id: string): InkShape => ({ id, kind: 'circle', cx: 0, cy: 0, rx: 1, ry: 1, color: 'coral' });

  it('keeps scene identity when nothing changes', () => {
    const prev: InkScene = { rev: 2, shapes: [shape('a')] };
    expect(mergeInkScene(prev, [], { clear: false })).toEqual({ scene: prev, cleared: false, removed: 0 });
    const empty: InkScene = { rev: 5, shapes: [] };
    expect(mergeInkScene(empty, [], { clear: true })).toEqual({ scene: empty, cleared: false, removed: 0 });
    const m = mergeInkScene(empty, [], { clear: false });
    expect(m.scene).toBe(empty);
  });

  it('appends while keeping the previous shapes and increments rev', () => {
    const prev: InkScene = { rev: 2, shapes: [shape('a')] };
    const merged = mergeInkScene(prev, [shape('b'), shape('c')], { clear: false });
    expect(merged.scene).not.toBe(prev);
    expect(merged.scene.rev).toBe(3);
    expect(merged.scene.shapes.map((s) => s.id)).toEqual(['a', 'b', 'c']);
    expect(merged.cleared).toBe(false);
    expect(merged.removed).toBe(0);
  });

  it('wipes the previous scene on clear/replace and reports what was removed', () => {
    const prev: InkScene = { rev: 2, shapes: [shape('a'), shape('b')] };
    const merged = mergeInkScene(prev, [shape('c')], { clear: true });
    expect(merged.scene).toEqual({ rev: 3, shapes: [shape('c')] });
    expect(merged.cleared).toBe(true);
    expect(merged.removed).toBe(2);
    // Wiping an empty scene still adds shapes, without claiming anything was cleared.
    const empty: InkScene = { rev: 0, shapes: [] };
    const added = mergeInkScene(empty, [shape('x')], { clear: true });
    expect(added.scene).toEqual({ rev: 1, shapes: [shape('x')] });
    expect(added.cleared).toBe(false);
  });

  it('drops the oldest annotations past the cap and counts them as removed', () => {
    const prev: InkScene = { rev: 1, shapes: [shape('a'), shape('b'), shape('c')] };
    const merged = mergeInkScene(prev, [shape('d')], { clear: false, cap: 3 });
    expect(merged.scene.shapes.map((s) => s.id)).toEqual(['b', 'c', 'd']);
    expect(merged.removed).toBe(1);
    // A wipe plus overflow counts both the wiped shapes and the overflow.
    const wiped = mergeInkScene(prev, [shape('x'), shape('y'), shape('z')], { clear: true, cap: 2 });
    expect(wiped.scene.shapes.map((s) => s.id)).toEqual(['y', 'z']);
    expect(wiped.removed).toBe(4);
    expect(wiped.cleared).toBe(true);
  });

  it('defaults the cap to MAX_INK_SHAPES', () => {
    const prev: InkScene = { rev: 0, shapes: Array.from({ length: MAX_INK_SHAPES }, (_, i) => shape(`s${i}`)) };
    const merged = mergeInkScene(prev, [shape('new')], { clear: false });
    expect(merged.scene.shapes).toHaveLength(MAX_INK_SHAPES);
    expect(merged.scene.shapes[0].id).toBe('s1');
    expect(merged.removed).toBe(1);
  });
});

describe('shotPointToDip', () => {
  const half = (x: number, y: number) => ({ x: x / 2, y: y / 2 });

  it('maps screenshot pixels through the shot origin/scale and physical→DIP conversion', () => {
    // (100, 200) at scale 0.5 with origin (100, 50) → physical (300, 450) → DIP (150, 225).
    expect(shotPointToDip(SCALED_SHOT, { x: 100, y: 200 }, half)).toEqual({ x: 150, y: 225 });
    // Identity DIP conversion (100% scaling) returns physical pixels.
    expect(shotPointToDip(TEST_SHOT, { x: 12, y: 34 }, (x, y) => ({ x, y }))).toEqual({ x: 12, y: 34 });
  });

  it('clamps to the screenshot and rounds to 0.1 DIP', () => {
    expect(shotPointToDip(SCALED_SHOT, { x: -20, y: 10_000 }, half)).toEqual({ x: 50, y: 744 });
    const third = (x: number, y: number) => ({ x: x / 3, y: y / 3 });
    expect(shotPointToDip(TEST_SHOT, { x: 10, y: 20 }, third)).toEqual({ x: 3.3, y: 6.7 });
    expect(shotPointToDip(TEST_SHOT, { x: 2, y: 4 }, third)).toEqual({ x: 0.7, y: 1.3 });
  });

  it('falls back to physical pixels when the DIP conversion throws or is invalid', () => {
    expect(shotPointToDip(SCALED_SHOT, { x: 100, y: 200 }, () => ({ x: Number.NaN, y: Number.NaN }))).toEqual({
      x: 300,
      y: 450,
    });
    expect(
      shotPointToDip(SCALED_SHOT, { x: 100, y: 200 }, () => {
        throw new Error('display gone');
      }),
    ).toEqual({ x: 300, y: 450 });
  });
});

describe('executeTool: annotate', () => {
  it('draws ink with an existing screenshot, reports counts, and takes no new screenshot', async () => {
    const helper = new FakeHelper();
    const run = new FakeRun(helper);
    run.setLastShot({ ...TEST_SHOT });
    const res = await executeTool(run, 'annotate', {
      shapes: [
        { type: 'circle', x: 10, y: 20, w: 100, h: 60, color: 'aqua', label: 'Click here' },
        { type: 'marker', x: 50, y: 60 },
        { type: 'text', x: 70, y: 80, text: 'This one' },
      ],
    });
    expect(res.isError).toBeFalsy();
    expect(res.image).toBeUndefined();
    expect(res.text).toContain('Drew 3 annotations over the user\'s screen.');
    expect(res.text).toContain('3 annotations are now visible.');
    expect(res.text).toContain('No screenshot was taken');
    expect(res.text).toContain('never appears in your screenshots');
    expect(helper.calls).toHaveLength(0);
    expect(run.inkCalls).toHaveLength(1);
    expect(run.inkCalls[0].shot).toEqual(TEST_SHOT);
    expect(run.inkScene.shapes.map((s) => s.kind)).toEqual(['circle', 'marker', 'text']);
    expect(run.inkScene.shapes[0]).toMatchObject({ id: 'ink_1', cx: 60, cy: 50, rx: 50, ry: 30, color: 'aqua', label: 'Click here' });
    expect(run.inkScene.shapes[1]).toMatchObject({ id: 'ink_2', kind: 'marker', n: 1, color: 'coral' });
    expect(run.inkScene.shapes[2]).toMatchObject({ id: 'ink_3', kind: 'text', text: 'This one', color: 'coral' });
    const step = run.steps[run.steps.length - 1];
    expect(step).toMatchObject({ type: 'tool', status: 'ok', title: 'Annotated the screen: 1 circle, 1 marker, 1 caption' });
    expect(run.finished).toBeNull();
  });

  it('works through the MCP-prefixed tool name', async () => {
    const run = new FakeRun();
    run.setLastShot({ ...TEST_SHOT });
    const res = await executeTool(run, 'mcp__opensee__annotate', {
      shapes: [{ type: 'arrow', fromX: 0, fromY: 0, toX: 40, toY: 40 }],
    });
    expect(res.isError).toBeFalsy();
    expect(run.inkScene.shapes).toHaveLength(1);
  });

  it('takes a screenshot lazily when none exists yet and records it as the latest screenshot', async () => {
    const helper = new FakeHelper();
    const run = new FakeRun(helper);
    run.setLastUia({ hwnd: 10, title: 'stale', text: '', elements: [], count: 0, truncated: false });
    const res = await executeTool(run, 'annotate', {
      shapes: [{ type: 'circle', cx: 200, cy: 150, r: 40 }],
    });
    expect(res.isError).toBeFalsy();
    expect(helper.names()).toEqual(['shot']);
    expect(helper.callsOf('shot')[0].args).toEqual({ maxWidth: 1024, quality: 64 });
    expect(run.getLastShot()).toEqual(TEST_SHOT);
    expect(run.getLastUia()).toBeNull();
    expect(run.inkCalls[0].shot).toEqual(TEST_SHOT);
    expect(run.inkScene.shapes).toHaveLength(1);
  });

  it('reports a helpful error when no screenshot is available', async () => {
    const helper = new FakeHelper();
    helper.shot = async () => {
      throw new Error('capture failed');
    };
    const run = new FakeRun(helper);
    const res = await executeTool(run, 'annotate', {
      shapes: [{ type: 'rect', x: 1, y: 2, w: 30, h: 40 }],
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('No screenshot yet. Call look first');
    expect(run.inkCalls).toHaveLength(0);
    expect(run.getLastShot()).toBeNull();
  });

  it('clear removes all annotations without needing a screenshot', async () => {
    const helper = new FakeHelper();
    const run = new FakeRun(helper);
    run.setLastShot({ ...TEST_SHOT });
    await executeTool(run, 'annotate', { shapes: [{ type: 'marker', x: 10, y: 20 }, { type: 'marker', x: 30, y: 40 }] });
    run.setLastShot(null);

    const res = await executeTool(run, 'annotate', { clear: true });
    expect(res.isError).toBeFalsy();
    expect(helper.calls).toHaveLength(0);
    expect(run.inkScene.shapes).toHaveLength(0);
    expect(res.text).toContain("Cleared 2 annotations from the user's screen.");
    expect(res.text).not.toContain('annotations are now visible');
    expect(run.steps[run.steps.length - 1]).toMatchObject({
      type: 'tool',
      title: 'Cleared on-screen annotations',
      detail: 'removed any existing ink',
      status: 'ok',
    });

    const again = await executeTool(run, 'annotate', { clear: true });
    expect(again.isError).toBeFalsy();
    expect(again.text).toContain('There were no annotations on the user\'s screen to clear.');
  });

  it('replaces earlier annotations and restarts marker numbering', async () => {
    const run = new FakeRun();
    run.setLastShot({ ...TEST_SHOT });
    await executeTool(run, 'annotate', {
      shapes: [
        { type: 'rect', x: 0, y: 0, w: 100, h: 100 },
        { type: 'marker', x: 10, y: 10 },
        { type: 'marker', x: 20, y: 20 },
      ],
    });
    expect(run.inkScene.shapes.filter((s) => s.kind === 'marker').map((s) => (s as Extract<InkShape, { kind: 'marker' }>).n)).toEqual([1, 2]);

    const text = await executeTool(run, 'annotate', {
      replace: true,
      shapes: [{ type: 'marker', x: 5, y: 5 }, { type: 'circle', x: 40, y: 40, w: 20, h: 20 }],
    });
    expect(text.isError).toBeFalsy();
    expect(text.text).toContain('Drew 2 annotations over the user\'s screen (replacing 3 earlier).');
    expect(run.inkScene.shapes).toHaveLength(2);
    const marker = run.inkScene.shapes[0];
    expect(marker).toMatchObject({ kind: 'marker', n: 1 });
    const step = run.steps[run.steps.length - 1];
    expect(step.title).toBe('Replaced annotations with 1 marker, 1 circle');
    expect(step.detail).toBe('1 marker, 1 circle (replaces earlier marks)');
  });

  it('appends by default and continues marker numbering from the scene', async () => {
    const run = new FakeRun();
    run.setLastShot({ ...TEST_SHOT });
    const first = await executeTool(run, 'annotate', { shapes: [{ type: 'marker', x: 5, y: 5 }] });
    expect(first.text).toContain('Drew 1 annotation over the user\'s screen.');
    expect(first.text).toContain('1 annotation is now visible.');
    const second = await executeTool(run, 'annotate', {
      color: 'violet',
      shapes: [{ type: 'marker', x: 9, y: 9 }, { type: 'path', points: [{ x: 0, y: 0 }, { x: 10, y: 10 }] }],
    });
    expect(second.text).toContain('Drew 2 annotations');
    expect(second.text).toContain('3 annotations are now visible.');
    const markers = run.inkScene.shapes.filter((s) => s.kind === 'marker') as Array<Extract<InkShape, { kind: 'marker' }>>;
    expect(markers.map((m) => m.n)).toEqual([1, 2]);
    expect(run.inkScene.shapes[2]).toMatchObject({ kind: 'path', color: 'violet' });
  });

  it('dry run plans the annotation and never screenshots or draws', async () => {
    const helper = new FakeHelper();
    const run = new FakeRun(helper, { mode: 'dry' });
    const res = await executeTool(run, 'annotate', {
      shapes: [{ type: 'rect', x: 0, y: 0, w: 50, h: 20 }, { type: 'arrow', fromX: 0, fromY: 0, toX: 30, toY: 30 }],
    });
    expect(res.isError).toBeFalsy();
    expect(res.text).toContain('Dry run — nothing was drawn.');
    expect(res.text).toContain('Annotated the screen: 1 box, 1 arrow');
    expect(helper.calls).toHaveLength(0);
    expect(run.inkCalls).toHaveLength(0);
    expect(run.inkScene.shapes).toHaveLength(0);
    expect(run.steps[run.steps.length - 1]).toMatchObject({
      type: 'plan',
      status: 'planned',
      title: 'Annotated the screen: 1 box, 1 arrow',
    });
  });

  it('guide mode draws ink for the user, records a guide step and explains what to say', async () => {
    const helper = new FakeHelper();
    const run = new FakeRun(helper, { mode: 'guide' });
    run.setLastShot({ ...TEST_SHOT });
    const res = await executeTool(run, 'annotate', {
      shapes: [{ type: 'circle', x: 10, y: 10, w: 40, h: 40, label: 'Click Save' }],
    });
    expect(res.isError).toBeFalsy();
    expect(res.image).toBeUndefined();
    expect(res.text).toContain('Guide mode — nothing was clicked or typed');
    expect(res.text).toContain('Tell the user in ONE short sentence');
    expect(helper.calls).toHaveLength(0);
    expect(run.inkScene.shapes).toHaveLength(1);
    expect(run.steps[run.steps.length - 1]).toMatchObject({
      type: 'guide',
      status: 'ok',
      title: 'Annotated the screen: 1 circle',
    });
  });

  it('rejects empty, unknown or malformed requests without drawing', async () => {
    const run = new FakeRun();
    run.setLastShot({ ...TEST_SHOT });
    const empty = await executeTool(run, 'annotate', {});
    expect(empty.isError).toBe(true);
    expect(empty.text).toContain('annotate requires at least one shape');
    expect(empty.text).toContain('clear:true');

    const badColor = await executeTool(run, 'annotate', { color: 'pink', shapes: [{ type: 'line', points: [{ x: 0, y: 0 }, { x: 5, y: 5 }] }] });
    expect(badColor.isError).toBe(true);
    expect(badColor.text).toMatch(/unknown color "pink"/);

    const badType = await executeTool(run, 'annotate', { shapes: [{ type: 'star' }] });
    expect(badType.isError).toBe(true);
    expect(badType.text).toMatch(/unknown type/);

    const badShape = await executeTool(run, 'annotate', { shapes: [{ type: 'circle' }] });
    expect(badShape.isError).toBe(true);
    expect(badShape.text).toMatch(/circle/);

    expect(run.inkCalls).toHaveLength(0);
    expect(run.inkScene.shapes).toHaveLength(0);
  });
});
