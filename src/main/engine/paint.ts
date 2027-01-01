// Deterministic painter: turns "open Paint and draw a house" into mouse strokes with no model call.
// Pure geometry (unit coordinates of the canvas rectangle) + task parsing. No Electron imports.

export type PaintSceneName =
  | 'house'
  | 'tree'
  | 'flower'
  | 'cat'
  | 'smiley'
  | 'star'
  | 'heart'
  | 'car'
  | 'boat'
  | 'rainbow'
  | 'sun'
  | 'mountain'
  | 'butterfly'
  | 'fish'
  | 'snowman'
  | 'robot'
  | 'apple';

export interface CanvasRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PaintOp {
  kind: 'path';
  points: Array<{ x: number; y: number }>;
  closed: boolean;
  durationMs: number;
}

export const PAINT_SCENE_LABELS: Record<PaintSceneName, string> = {
  house: 'a house',
  tree: 'a tree',
  flower: 'a flower',
  cat: 'a cat',
  smiley: 'a smiley face',
  star: 'a star',
  heart: 'a heart',
  car: 'a car',
  boat: 'a boat',
  rainbow: 'a rainbow',
  sun: 'a sun',
  mountain: 'mountains',
  butterfly: 'a butterfly',
  fish: 'a fish',
  snowman: 'a snowman',
  robot: 'a robot',
  apple: 'an apple',
};

const SCENE_ALIASES: Record<string, PaintSceneName> = {
  house: 'house',
  home: 'house',
  cottage: 'house',
  tree: 'tree',
  'christmas tree': 'tree',
  flower: 'flower',
  rose: 'flower',
  tulip: 'flower',
  cat: 'cat',
  kitty: 'cat',
  kitten: 'cat',
  'cat face': 'cat',
  smiley: 'smiley',
  'smiley face': 'smiley',
  smile: 'smiley',
  'happy face': 'smiley',
  star: 'star',
  heart: 'heart',
  car: 'car',
  boat: 'boat',
  ship: 'boat',
  sailboat: 'boat',
  rainbow: 'rainbow',
  sun: 'sun',
  mountain: 'mountain',
  mountains: 'mountain',
  hills: 'mountain',
  butterfly: 'butterfly',
  fish: 'fish',
  goldfish: 'fish',
  snowman: 'snowman',
  robot: 'robot',
  android: 'robot',
  apple: 'apple',
};

const COLOR_WORDS = /^(?:red|blue|green|yellow|orange|purple|pink|black|white|brown|grey|gray|colourful|colorful|big|small|little|simple|nice|cute)\s+/i;

/** The paint scene a task asks for, or null when the model should handle it. */
export function parsePaintTask(task: string): PaintSceneName | null {
  let raw = String(task ?? '').trim();
  if (!raw || raw.length > 200 || /\n/.test(raw)) return null;
  raw = raw
    .replace(/^(?:please\s+|can\s+you\s+|could\s+you\s+|hey\s+opensee[,\s]+)+/i, '')
    .replace(/\s+please$/i, '')
    .replace(/[.!?]+$/g, '')
    .trim();
  // "open paint and draw a house" / "in paint" is optional; a draw verb is required.
  const m =
    /^(?:open\s+(?:the\s+)?(?:ms\s+|microsoft\s+)?paint(?:\s+app)?\s*(?:,|\band\b|\bthen\b)?\s*)?(?:\band\s+)?(?:draw|paint|sketch|make\s+(?:me\s+)?(?:a\s+)?(?:drawing|painting|picture)\s+of|make\s+(?:me\s+)?a\s+(?:drawing|painting|picture)\s+of)\s+(.+)$/i.exec(
      raw,
    );
  if (!m) return null;
  let noun = m[1]
    .trim()
    .replace(/\s+(?:in|using|with|on)\s+(?:the\s+)?(?:ms\s+|microsoft\s+)?paint(?:\s+app)?$/i, '')
    .replace(/\s+for\s+me$/i, '')
    .replace(/^(?:a|an|the)\s+/i, '')
    .replace(COLOR_WORDS, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  if (!noun) return null;
  if (SCENE_ALIASES[noun]) return SCENE_ALIASES[noun];
  if (noun.endsWith('s') && SCENE_ALIASES[noun.slice(0, -1)]) return SCENE_ALIASES[noun.slice(0, -1)];
  return null;
}

type UPt = [number, number];
type UPath = { pts: UPt[]; closed: boolean };

interface Builder {
  line(x1: number, y1: number, x2: number, y2: number): void;
  poly(pts: UPt[], closed?: boolean): void;
  rect(x1: number, y1: number, x2: number, y2: number): void;
  ellipse(cx: number, cy: number, rx: number, ry: number): void;
  hatchRect(x1: number, y1: number, x2: number, y2: number, gap: number): void;
  hatchTri(apex: UPt, a: UPt, b: UPt, gap: number): void;  hatchEllipse(cx: number, cy: number, rx: number, ry: number, gap: number): void;
  arc(cx: number, cy: number, rx: number, ry: number, from: number, to: number, steps?: number): void;
}

function makeBuilder(out: UPath[]): Builder {
  const zigzag = (rows: Array<[number, number, number]>) => {
    if (!rows.length) return;
    const pts: UPt[] = [];
    let left = true;
    for (const [y, xa, xb] of rows) {
      if (xb - xa < 0.004) continue;
      pts.push(left ? [xa, y] : [xb, y]);
      pts.push(left ? [xb, y] : [xa, y]);
      left = !left;
    }
    if (pts.length >= 2) out.push({ pts, closed: false });
  };
  return {
    line(x1, y1, x2, y2) {
      out.push({ pts: [[x1, y1], [x2, y2]], closed: false });
    },
    poly(pts, closed = false) {
      if (pts.length >= 2) out.push({ pts, closed });
    },
    rect(x1, y1, x2, y2) {
      out.push({ pts: [[x1, y1], [x2, y1], [x2, y2], [x1, y2]], closed: true });
    },
    ellipse(cx, cy, rx, ry) {
      const pts: UPt[] = [];
      const n = 40;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
      }
      out.push({ pts, closed: true });
    },
    hatchRect(x1, y1, x2, y2, gap) {
      const rows: Array<[number, number, number]> = [];
      for (let y = y1 + gap * 0.6; y < y2 - gap * 0.3; y += gap) rows.push([y, x1, x2]);
      zigzag(rows);
    },
    // apex is the top point; a and b are the two base corners.
    hatchTri(apex, a, b, gap) {
      const by = Math.max(a[1], b[1]);
      const bl = a[0] <= b[0] ? a : b;
      const br = a[0] <= b[0] ? b : a;
      const rows: Array<[number, number, number]> = [];
      for (let y = apex[1] + gap; y < by - gap * 0.3; y += gap) {
        const t = (y - apex[1]) / Math.max(1e-6, by - apex[1]);
        const xl = apex[0] + (bl[0] - apex[0]) * t;
        const xr = apex[0] + (br[0] - apex[0]) * t;
        rows.push([y, Math.min(xl, xr), Math.max(xl, xr)]);
      }
      zigzag(rows);
    },
    hatchEllipse(cx, cy, rx, ry, gap) {
      const rows: Array<[number, number, number]> = [];
      for (let y = cy - ry + gap * 0.6; y < cy + ry - gap * 0.3; y += gap) {
        const d = (y - cy) / ry;
        if (Math.abs(d) >= 1) continue;
        const half = rx * Math.sqrt(1 - d * d);
        rows.push([y, cx - half, cx + half]);
      }
      zigzag(rows);
    },
    arc(cx, cy, rx, ry, from, to, steps = 24) {
      const pts: UPt[] = [];
      for (let i = 0; i <= steps; i++) {
        const a = from + ((to - from) * i) / steps;
        pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
      }
      out.push({ pts, closed: false });
    },
  };
}

function scenePaths(scene: PaintSceneName): UPath[] {
  const out: UPath[] = [];
  const b = makeBuilder(out);
  const rays = (cx: number, cy: number, r1: number, r2: number, n: number) => {
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      b.line(cx + r1 * Math.cos(a), cy + r1 * Math.sin(a), cx + r2 * Math.cos(a), cy + r2 * Math.sin(a));
    }
  };
  switch (scene) {
    case 'house': {
      b.line(0.06, 0.86, 0.94, 0.86);
      // sun
      b.hatchEllipse(0.13, 0.15, 0.05, 0.07, 0.018);
      b.ellipse(0.13, 0.15, 0.05, 0.07);
      rays(0.13, 0.15, 0.068, 0.1, 8);
      // roof fill + outline
      b.hatchTri([0.5, 0.18], [0.2, 0.46], [0.8, 0.46], 0.032);
      b.line(0.18, 0.46, 0.5, 0.18);
      b.line(0.5, 0.18, 0.82, 0.46);
      b.line(0.18, 0.46, 0.82, 0.46);
      // chimney + smoke
      b.line(0.64, 0.3, 0.64, 0.2);
      b.line(0.64, 0.2, 0.69, 0.2);
      b.line(0.69, 0.2, 0.69, 0.37);
      b.ellipse(0.675, 0.14, 0.022, 0.03);
      b.ellipse(0.7, 0.07, 0.03, 0.04);
      // walls
      b.rect(0.3, 0.46, 0.7, 0.86);
      // door + knob
      b.rect(0.45, 0.66, 0.55, 0.86);
      b.ellipse(0.53, 0.77, 0.008, 0.012);
      // windows with cross bars
      for (const x of [0.34, 0.57]) {
        b.rect(x, 0.54, x + 0.09, 0.64);
        b.line(x + 0.045, 0.54, x + 0.045, 0.64);
        b.line(x, 0.59, x + 0.09, 0.59);
      }
      break;
    }
    case 'tree': {
      b.line(0.06, 0.88, 0.94, 0.88);
      b.line(0.46, 0.88, 0.46, 0.62);
      b.line(0.54, 0.88, 0.54, 0.62);
      b.line(0.46, 0.88, 0.54, 0.88);
      b.hatchEllipse(0.5, 0.36, 0.25, 0.3, 0.032);
      b.ellipse(0.5, 0.36, 0.25, 0.3);
      b.ellipse(0.34, 0.44, 0.13, 0.13);
      b.ellipse(0.66, 0.44, 0.13, 0.13);
      break;
    }
    case 'flower': {
      b.line(0.08, 0.88, 0.92, 0.88);
      b.line(0.5, 0.88, 0.5, 0.42);
      b.ellipse(0.41, 0.68, 0.07, 0.04);
      b.ellipse(0.59, 0.6, 0.07, 0.04);
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        b.ellipse(0.5 + 0.085 * Math.cos(a), 0.3 + 0.1 * Math.sin(a), 0.052, 0.062);
      }
      b.hatchEllipse(0.5, 0.3, 0.036, 0.046, 0.014);
      b.ellipse(0.5, 0.3, 0.036, 0.046);
      break;
    }
    case 'cat': {
      b.line(0.06, 0.9, 0.94, 0.9);
      b.ellipse(0.5, 0.76, 0.22, 0.14);
      b.ellipse(0.5, 0.42, 0.2, 0.19);
      b.poly([[0.33, 0.33], [0.31, 0.15], [0.44, 0.27]], true);
      b.poly([[0.67, 0.33], [0.69, 0.15], [0.56, 0.27]], true);
      b.ellipse(0.43, 0.4, 0.034, 0.05);
      b.ellipse(0.57, 0.4, 0.034, 0.05);
      b.poly([[0.5, 0.47], [0.475, 0.445], [0.525, 0.445]], true);
      b.line(0.5, 0.47, 0.46, 0.52);
      b.line(0.5, 0.47, 0.54, 0.52);
      b.line(0.32, 0.45, 0.13, 0.42);
      b.line(0.32, 0.49, 0.13, 0.5);
      b.line(0.68, 0.45, 0.87, 0.42);
      b.line(0.68, 0.49, 0.87, 0.5);
      b.poly([[0.72, 0.78], [0.85, 0.72], [0.9, 0.6], [0.86, 0.52]]);
      break;
    }
    case 'smiley': {
      b.ellipse(0.5, 0.5, 0.34, 0.39);
      b.hatchEllipse(0.38, 0.39, 0.04, 0.055, 0.016);
      b.ellipse(0.38, 0.39, 0.04, 0.055);
      b.hatchEllipse(0.62, 0.39, 0.04, 0.055, 0.016);
      b.ellipse(0.62, 0.39, 0.04, 0.055);
      b.arc(0.5, 0.52, 0.2, 0.24, Math.PI * 0.15, Math.PI * 0.85, 22);
      break;
    }
    case 'star': {
      const star = (scale: number): UPt[] => {
        const pts: UPt[] = [];
        for (let i = 0; i < 10; i++) {
          const a = -Math.PI / 2 + (i * Math.PI) / 5;
          const r = (i % 2 === 0 ? 1 : 0.42) * scale;
          pts.push([0.5 + 0.33 * r * Math.cos(a), 0.52 + 0.38 * r * Math.sin(a)]);
        }
        return pts;
      };
      b.poly(star(1), true);
      b.poly(star(0.55), true);
      b.line(0.28, 0.2, 0.32, 0.2);
      b.line(0.3, 0.18, 0.3, 0.22);
      b.line(0.68, 0.78, 0.72, 0.78);
      b.line(0.7, 0.76, 0.7, 0.8);
      break;
    }
    case 'heart': {
      const heart = (scale: number): UPt[] => {
        const pts: UPt[] = [];
        for (let i = 0; i < 36; i++) {
          const t = (i / 36) * Math.PI * 2;
          const x = 16 * Math.pow(Math.sin(t), 3);
          const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
          pts.push([0.5 + (x / 38) * scale, 0.48 - (y / 34) * scale]);
        }
        return pts;
      };
      b.poly(heart(1), true);
      b.poly(heart(0.55), true);
      b.line(0.24, 0.46, 0.32, 0.38);
      b.arc(0.5, 0.5, 0.42, 0.46, Math.PI * 0.05, Math.PI * 0.35, 6);
      break;
    }
    case 'car': {
      b.line(0.04, 0.8, 0.96, 0.8);
      b.poly([[0.14, 0.56], [0.86, 0.56], [0.86, 0.72], [0.14, 0.72]], true);
      b.poly([[0.3, 0.56], [0.38, 0.4], [0.66, 0.4], [0.74, 0.56]], true);
      b.rect(0.36, 0.44, 0.49, 0.54);
      b.rect(0.52, 0.44, 0.64, 0.54);
      b.line(0.5, 0.56, 0.5, 0.72);
      b.hatchEllipse(0.3, 0.74, 0.085, 0.08, 0.024);
      b.ellipse(0.3, 0.74, 0.085, 0.08);
      b.hatchEllipse(0.7, 0.74, 0.085, 0.08, 0.024);
      b.ellipse(0.7, 0.74, 0.085, 0.08);
      b.ellipse(0.84, 0.6, 0.02, 0.03);
      break;
    }
    case 'boat': {
      const wave = (y: number, amp: number) => {
        const pts: UPt[] = [];
        for (let i = 0; i <= 30; i++) pts.push([0.04 + (i / 30) * 0.92, y + Math.sin(i * 0.9) * amp]);
        b.poly(pts);
      };
      wave(0.86, 0.022);
      wave(0.92, 0.018);
      b.poly([[0.24, 0.68], [0.76, 0.68], [0.68, 0.84], [0.32, 0.84]], true);
      b.line(0.5, 0.68, 0.5, 0.22);
      b.poly([[0.52, 0.27], [0.52, 0.62], [0.76, 0.62]], true);
      b.poly([[0.48, 0.34], [0.48, 0.62], [0.3, 0.62]], true);
      b.poly([[0.5, 0.22], [0.59, 0.25], [0.5, 0.28]]);
      break;
    }
    case 'rainbow': {
      for (let k = 0; k < 5; k++) {
        const rx = 0.4 - k * 0.045;
        b.arc(0.5, 0.8, rx, rx * 1.15, Math.PI, Math.PI * 2, 26);
      }
      for (const cx of [0.1, 0.9]) {
        b.hatchEllipse(cx, 0.78, 0.09, 0.06, 0.022);
        b.ellipse(cx, 0.78, 0.09, 0.06);
      }
      break;
    }
    case 'sun': {
      b.hatchEllipse(0.5, 0.5, 0.17, 0.21, 0.036);
      b.ellipse(0.5, 0.5, 0.17, 0.21);
      rays(0.5, 0.5, 0.23, 0.38, 12);
      break;
    }
  }
  return out;
}

function pathLength(points: Array<{ x: number; y: number }>, closed: boolean): number {
  let len = 0;
  for (let i = 1; i < points.length; i++) len += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  if (closed && points.length > 2) len += Math.hypot(points[0].x - points[points.length - 1].x, points[0].y - points[points.length - 1].y);
  return len;
}

/**
 * Mouse strokes (physical screen pixels, ready for helper.draw) for a scene inside a canvas rectangle.
 * Points stay 6% inside the canvas edge so strokes never leave the white area.
 */
export function buildPaintShapes(scene: PaintSceneName, canvas: CanvasRect): PaintOp[] {
  const w = Math.max(0, canvas.w);
  const h = Math.max(0, canvas.h);
  if (w < 120 || h < 120) return [];
  const padX = canvas.x + w * 0.06;
  const padY = canvas.y + h * 0.06;
  const iw = w * 0.88;
  const ih = h * 0.88;
  const ops: PaintOp[] = [];
  for (const p of scenePaths(scene)) {
    const points = p.pts.map(([u, v]) => ({ x: Math.round(padX + u * iw), y: Math.round(padY + v * ih) }));
    if (points.length < 2) continue;
    const durationMs = Math.max(24, Math.min(260, Math.round(pathLength(points, p.closed) * 0.12)));
    ops.push({ kind: 'path', points, closed: p.closed, durationMs });
  }
  return ops;
}
