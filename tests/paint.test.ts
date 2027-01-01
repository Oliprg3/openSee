import { describe, expect, it } from 'vitest';
import { buildPaintBmp, buildScriptBmp, countPaintScriptShapes } from '../src/main/engine/paintArt';
import { buildPaintShapes, parsePaintTask, PAINT_SCENE_LABELS, type PaintSceneName } from '../src/main/engine/paint';

describe('parsePaintTask', () => {
  it('matches paint requests with and without the open-Paint prefix', () => {
    expect(parsePaintTask('open paint and draw a house')).toBe('house');
    expect(parsePaintTask('Open Microsoft Paint and draw a house.')).toBe('house');
    expect(parsePaintTask('paint a house')).toBe('house');
    expect(parsePaintTask('draw a red house in Paint')).toBe('house');
    expect(parsePaintTask('make a drawing of a cat for me')).toBe('cat');
    expect(parsePaintTask('sketch a smiley face')).toBe('smiley');
    expect(parsePaintTask('paint a tree please')).toBe('tree');
    expect(parsePaintTask('draw a rainbow in ms paint')).toBe('rainbow');
    expect(parsePaintTask('paint a snowman')).toBe('snowman');
    expect(parsePaintTask('draw mountains in paint')).toBe('mountain');
    expect(parsePaintTask('draw a butterfly')).toBe('butterfly');
    expect(parsePaintTask('paint a fish please')).toBe('fish');
    expect(parsePaintTask('sketch a robot')).toBe('robot');
    expect(parsePaintTask('draw an apple in Paint')).toBe('apple');
  });

  it('leaves other tasks and unknown scenes for the model', () => {
    expect(parsePaintTask('open paint')).toBeNull();
    expect(parsePaintTask('draw a circle')).toBeNull();
    expect(parsePaintTask('paint the wall of the house and then save')).toBeNull();
    expect(parsePaintTask('paint a house and send it to Bob')).toBeNull();
    expect(parsePaintTask('What is on my screen?')).toBeNull();
    expect(parsePaintTask('')).toBeNull();
    expect(parsePaintTask('draw a dragon')).toBeNull();
  });
});

describe('buildPaintShapes', () => {
  const canvas = { x: 200, y: 150, w: 800, h: 600 };

  it('builds mouse strokes that stay inside the canvas with a margin', () => {
    const shapes = buildPaintShapes('house', canvas);
    expect(shapes.length).toBeGreaterThan(10);
    for (const s of shapes) {
      expect(s.kind).toBe('path');
      expect(s.points.length).toBeGreaterThanOrEqual(2);
      expect(s.durationMs).toBeGreaterThanOrEqual(24);
      expect(s.durationMs).toBeLessThanOrEqual(260);
      for (const p of s.points) {
        expect(p.x).toBeGreaterThanOrEqual(canvas.x + canvas.w * 0.05);
        expect(p.x).toBeLessThanOrEqual(canvas.x + canvas.w * 0.95);
        expect(p.y).toBeGreaterThanOrEqual(canvas.y + canvas.h * 0.05);
        expect(p.y).toBeLessThanOrEqual(canvas.y + canvas.h * 0.95);
      }
    }
  });

  it('every scene produces strokes and a tiny canvas produces none', () => {
    for (const scene of ['house', 'tree', 'flower', 'cat', 'smiley', 'star', 'heart', 'car', 'boat', 'rainbow', 'sun'] as const) {
      const shapes = buildPaintShapes(scene, canvas);
      expect(shapes.length, scene).toBeGreaterThan(3);
      expect(shapes.every((s) => s.points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))), scene).toBe(true);
    }
    expect(buildPaintShapes('house', { x: 0, y: 0, w: 60, h: 60 })).toEqual([]);
  });

  it('the house has a filled roof, a body, a door and windows', () => {
    const shapes = buildPaintShapes('house', canvas);
    const closed = shapes.filter((s) => s.closed);
    // body, door, 2 windows, sun + smoke ellipses
    expect(closed.length).toBeGreaterThanOrEqual(6);
    // the roof fill is one open zigzag stroke with many points
    const fill = shapes.find((s) => !s.closed && s.points.length > 10);
    expect(fill).toBeTruthy();
  });
});

describe('buildPaintBmp', () => {
  const scenes = Object.keys(PAINT_SCENE_LABELS) as PaintSceneName[];

  it('renders a valid 24-bit BMP for every scene with real colors', () => {
    for (const scene of scenes) {
      const bmp = buildPaintBmp(scene, 160, 120);
      expect(bmp.toString('ascii', 0, 2), scene).toBe('BM');
      expect(bmp.readInt32LE(18), scene).toBe(160);
      expect(bmp.readInt32LE(22), scene).toBe(120);
      expect(bmp.readUInt16LE(28), scene).toBe(24);
      expect(bmp.length, scene).toBe(54 + 160 * 3 * 120);
      // Sample pixels: each picture must use several distinct colors, not just black and white.
      const colors = new Set<number>();
      for (let y = 0; y < 120; y += 8) {
        for (let x = 0; x < 160; x += 8) {
          const o = 54 + (y * 160 + x) * 3;
          colors.add((bmp[o] << 16) | (bmp[o + 1] << 8) | bmp[o + 2]);
        }
      }
      expect(colors.size, scene).toBeGreaterThan(4);
    }
  });

  it('renders a picture script with background, filled and outlined shapes', () => {
    const script = {
      gradient: { top: '#8fd3ff', bottom: '#eaf7ff' },
      shapes: [
        { type: 'rect', x: 0, y: 0.75, w: 1, h: 0.25, fill: 'green' },
        { type: 'circle', cx: 0.5, cy: 0.4, r: 0.2, fill: '#e03131', stroke: 'darkred' },
        { type: 'line', x1: 0.1, y1: 0.1, x2: 0.9, y2: 0.1, color: 'black' },
        { type: 'polygon', points: [[0.2, 0.8], [0.5, 0.2], [0.8, 0.8]], fill: 'orange' },
        { type: 'bogus' } as never,
      ],
    };
    expect(countPaintScriptShapes(script)).toBe(4);
    const bmp = buildScriptBmp(script, 160, 120);
    expect(bmp.toString('ascii', 0, 2)).toBe('BM');
    expect(bmp.readInt32LE(18)).toBe(160);
    expect(bmp.readInt32LE(22)).toBe(120);
    expect(bmp.length).toBe(54 + 160 * 3 * 120);
    const at = (x: number, y: number): [number, number, number] => {
      // BMP rows are bottom-up.
      const o = 54 + ((119 - y) * 160 + x) * 3;
      return [bmp[o + 2], bmp[o + 1], bmp[o]];
    };
    // Sky gradient at the top is light blue.
    const sky = at(80, 2);
    expect(sky[2]).toBeGreaterThan(sky[0]);
    // White background outside shapes is not black.
    expect(at(4, 60)[0] + at(4, 60)[1] + at(4, 60)[2]).toBeGreaterThan(600);
    // Ground is green.
    const ground = at(10, 110);
    expect(ground[1]).toBeGreaterThan(ground[0] + 40);
    // A red pixel exists in the circle area.
    let red = 0;
    for (let y = 0; y < 120; y++) {
      for (let x = 0; x < 160; x++) {
        const [r, g, b] = at(x, y);
        if (r > 150 && r > g + 50 && r > b + 50) red++;
      }
    }
    expect(red).toBeGreaterThan(200);
  });

  it('a house picture has blue sky and red roof pixels', () => {
    const bmp = buildPaintBmp('house', 160, 120);
    let blue = 0;
    let red = 0;
    for (let y = 0; y < 120; y++) {
      for (let x = 0; x < 160; x++) {
        const o = 54 + (y * 160 + x) * 3;
        const b = bmp[o];
        const g = bmp[o + 1];
        const r = bmp[o + 2];
        if (b > 180 && b > r + 20) blue++;
        if (r > 150 && r > g + 50 && r > b + 50) red++;
      }
    }
    expect(blue).toBeGreaterThan(1000);
    expect(red).toBeGreaterThan(300);
  });
});
