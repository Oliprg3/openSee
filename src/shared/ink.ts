// On-screen ink annotations: model-facing schema types, palette, argument validation and
// pure scene math. Shared by the main process (tool executor + runner) and the renderer's
// cursor overlay. Final scene coordinates are GLOBAL DIP (Electron's screen DIP space);
// drafts parsed from model args are in pixels of the most recent screenshot until the
// runner maps them onto the desktop.
import type { ShotInfo } from './types';

export const INK_COLOR_NAMES = ['coral', 'aqua', 'amber', 'violet', 'white', 'ink'] as const;
export type InkColorName = (typeof INK_COLOR_NAMES)[number];
export const DEFAULT_INK_COLOR: InkColorName = 'coral';

/** Stroke colors picked to read on both bright and dark screens (a halo adds contrast). */
export const INK_COLORS: Record<InkColorName, string> = {
  coral: '#ff6b4a',
  aqua: '#25c2d6',
  amber: '#ffb52e',
  violet: '#a98bfa',
  white: '#ffffff',
  ink: '#0f1a24',
};

/** Text color drawn on top of a filled marker badge of each ink color. */
export const INK_ON_COLORS: Record<InkColorName, string> = {
  coral: '#1d0c07',
  aqua: '#04232b',
  amber: '#241603',
  violet: '#150d2c',
  white: '#0f1a24',
  ink: '#ffffff',
};

/** Halo drawn under every stroke so the ink reads on any wallpaper or app. */
export function inkHalo(color: InkColorName): string {
  return color === 'ink' ? 'rgba(255, 255, 255, 0.74)' : 'rgba(6, 13, 20, 0.46)';
}

/** Outline used around marker badges so they stay legible on any background. */
export function inkRing(color: InkColorName): string {
  return color === 'ink' ? 'rgba(255, 255, 255, 0.86)' : 'rgba(5, 12, 20, 0.62)';
}

export const MAX_INK_SHAPES = 80;
export const MAX_INK_BATCH = 40;
export const MAX_INK_POINTS = 240;
export const MAX_INK_TEXT = 120;
export const MAX_INK_LABEL = 72;

export interface InkPoint {
  x: number;
  y: number;
}

export interface InkBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

// ---------------- final scene (global DIP) ----------------

interface InkShapeBase {
  id: string;
  color: InkColorName;
  /** Optional caption chip attached near the shape. */
  label?: string;
}

export interface InkCircleShape extends InkShapeBase {
  kind: 'circle';
  cx: number;
  cy: number;
  rx: number;
  ry: number;
}
export interface InkRectShape extends InkShapeBase {
  kind: 'rect';
  x: number;
  y: number;
  w: number;
  h: number;
  radius: number;
}
export interface InkArrowShape extends InkShapeBase {
  kind: 'arrow';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}
export interface InkLineShape extends InkShapeBase {
  kind: 'line';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}
export interface InkPathShape extends InkShapeBase {
  kind: 'path';
  points: InkPoint[];
  closed: boolean;
}
export interface InkTextShape extends InkShapeBase {
  kind: 'text';
  /** Anchor point the caption refers to (the chip floats above/right of it). */
  x: number;
  y: number;
  text: string;
}
export interface InkMarkerShape extends InkShapeBase {
  kind: 'marker';
  x: number;
  y: number;
  n: number;
}

export type InkShape =
  | InkCircleShape
  | InkRectShape
  | InkArrowShape
  | InkLineShape
  | InkPathShape
  | InkTextShape
  | InkMarkerShape;

export interface InkScene {
  rev: number;
  shapes: InkShape[];
}

/** Scene + the bounds (global DIP) of the display the overlay window covers. */
export interface InkPayload {
  scene: InkScene;
  bounds: InkBounds;
}

// ---------------- drafts (latest-screenshot pixels) ----------------

export type InkDraft =
  | { kind: 'circle'; cx: number; cy: number; rx: number; ry: number; color?: InkColorName; label?: string }
  | { kind: 'rect'; x: number; y: number; w: number; h: number; radius: number; color?: InkColorName; label?: string }
  | { kind: 'arrow'; x1: number; y1: number; x2: number; y2: number; color?: InkColorName; label?: string }
  | { kind: 'line'; x1: number; y1: number; x2: number; y2: number; color?: InkColorName; label?: string }
  | { kind: 'path'; points: InkPoint[]; closed: boolean; color?: InkColorName; label?: string }
  | { kind: 'text'; x: number; y: number; text: string; color?: InkColorName }
  | { kind: 'marker'; x: number; y: number; n?: number; color?: InkColorName };

/** One validated annotate request. `clear`/`replace` wipe the existing scene first. */
export interface InkBatch {
  shapes: InkDraft[];
  color: InkColorName;
  clear: boolean;
  replace: boolean;
}

// ---------------- argument parsing ----------------

class InkArgError extends Error {}

function fail(message: string): never {
  throw new InkArgError(message);
}

function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function readPoint(v: unknown): InkPoint | null {
  if (Array.isArray(v) && v.length >= 2) {
    const x = num(v[0]);
    const y = num(v[1]);
    return x != null && y != null ? { x, y } : null;
  }
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const x = num(o.x);
  const y = num(o.y);
  return x != null && y != null ? { x, y } : null;
}

function readPoints(v: unknown, limit = MAX_INK_POINTS): InkPoint[] {
  if (!Array.isArray(v)) return [];
  const out: InkPoint[] = [];
  for (const item of v) {
    if (out.length >= limit) break;
    const p = readPoint(item);
    if (p) out.push(p);
  }
  return out;
}

function readColorStrict(v: unknown, where: string): InkColorName {
  const name = String(v ?? '').trim().toLowerCase();
  if ((INK_COLOR_NAMES as readonly string[]).includes(name)) return name as InkColorName;
  fail(`${where}: unknown color "${String(v ?? '')}". Use one of: ${INK_COLOR_NAMES.join(', ')}.`);
}

function cleanText(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  return v.replace(/\s+/g, ' ').trim().slice(0, max);
}

function boxFrom(value: number[], i: number): { x: number; y: number; w: number; h: number } | null {
  const x1 = Math.min(value[0], value[2]);
  const x2 = Math.max(value[0], value[2]);
  const y1 = Math.min(value[1], value[3]);
  const y2 = Math.max(value[1], value[3]);
  return x2 - x1 > 0 && y2 - y1 > 0 ? { x: x1, y: y1, w: x2 - x1, h: y2 - y1 } : null;
}

function readSegment(
  s: Record<string, unknown>,
): { a: InkPoint; b: InkPoint } | null {
  const pts = readPoints(s.points, 2);
  if (pts.length >= 2) return { a: pts[0], b: pts[1] };
  const x1 = num(s.x1 ?? s.fromX);
  const y1 = num(s.y1 ?? s.fromY);
  const x2 = num(s.x2 ?? s.toX);
  const y2 = num(s.y2 ?? s.toY);
  if (x1 != null && y1 != null && x2 != null && y2 != null) return { a: { x: x1, y: y1 }, b: { x: x2, y: y2 } };
  const from = readPoint(s.from);
  const to = readPoint(s.to);
  if (from && to) return { a: from, b: to };
  return null;
}

function readXY(s: Record<string, unknown>): InkPoint | null {
  const x = num(s.x);
  const y = num(s.y);
  if (x != null && y != null) return { x, y };
  const pts = readPoints(s.points, 1);
  return pts[0] ?? null;
}

/**
 * Validate the model's annotate arguments into an InkBatch. Coordinates stay in latest-screenshot
 * pixels. Accepts friendly aliases for shape names and geometry. Throws nothing: errors are
 * returned as `{ ok: false, error }` so the tool can hand them back to the model.
 */
export function parseInkRequest(raw: unknown): { ok: true; batch: InkBatch } | { ok: false; error: string } {
  try {
    const args = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const color =
      args.color == null || args.color === '' ? DEFAULT_INK_COLOR : readColorStrict(args.color, 'annotate');
    const clear = args.clear === true;
    const replace = args.replace === true;
    if (args.shapes != null && !Array.isArray(args.shapes)) fail('shapes must be an array of annotation shapes.');
    const list = Array.isArray(args.shapes) ? args.shapes : [];
    if (list.length > MAX_INK_BATCH) {
      fail(`too many shapes in one call (${list.length}); the limit is ${MAX_INK_BATCH}.`);
    }
    const shapes: InkDraft[] = [];
    for (let i = 0; i < list.length; i++) {
      const rawShape = list[i];
      const at = `shape ${i + 1}`;
      if (!rawShape || typeof rawShape !== 'object' || Array.isArray(rawShape)) fail(`${at} must be an object.`);
      const s = rawShape as Record<string, unknown>;
      const rawType = String(s.type ?? s.kind ?? '').trim().toLowerCase();
      const shapeColor = s.color == null || s.color === '' ? undefined : readColorStrict(s.color, at);
      const label = cleanText(s.label, MAX_INK_LABEL) || undefined;
      const colorField = shapeColor ? { color: shapeColor } : {};
      const labelField = label ? { label } : {};

      if (rawType === 'circle' || rawType === 'ellipse' || rawType === 'oval' || rawType === 'ring') {
        const pts = readPoints(s.points, 2);
        let cx: number | null = null;
        let cy: number | null = null;
        let rx: number | null = null;
        let ry: number | null = null;
        if (pts.length >= 2) {
          const b = boxFrom([pts[0].x, pts[0].y, pts[1].x, pts[1].y], 0);
          if (b) {
            cx = b.x + b.w / 2;
            cy = b.y + b.h / 2;
            rx = b.w / 2;
            ry = b.h / 2;
          }
        }
        if (cx == null) {
          const x = num(s.x);
          const y = num(s.y);
          const w = num(s.w);
          const h = num(s.h);
          if (x != null && y != null && w != null && h != null) {
            cx = x + w / 2;
            cy = (y as number) + h / 2;
            rx = Math.abs(w) / 2;
            ry = Math.abs(h) / 2;
          } else {
            cx = num(s.cx);
            cy = num(s.cy);
            const r = num(s.r ?? s.radius);
            rx = num(s.rx) ?? r;
            ry = num(s.ry) ?? r;
          }
        }
        if (cx == null || cy == null || rx == null || ry == null) {
          fail(
            `${at} (circle): give x, y, w, h for its bounding box, two opposite corner points, or cx, cy with r (or rx, ry).`,
          );
        }
        rx = Math.abs(rx);
        ry = Math.abs(ry);
        if (rx < 1 || ry < 1) fail(`${at} (circle): radius must be at least 1 pixel of the screenshot.`);
        shapes.push({ kind: 'circle', cx, cy, rx, ry, ...colorField, ...labelField });
        continue;
      }

      if (rawType === 'rect' || rawType === 'box' || rawType === 'rectangle' || rawType === 'frame') {
        const pts = readPoints(s.points, 2);
        let box: { x: number; y: number; w: number; h: number } | null = null;
        if (pts.length >= 2) box = boxFrom([pts[0].x, pts[0].y, pts[1].x, pts[1].y], 0);
        else {
          const x = num(s.x);
          const y = num(s.y);
          const w = num(s.w);
          const h = num(s.h);
          if (x != null && y != null && w != null && h != null && w !== 0 && h !== 0) {
            box = { x: Math.min(x, x + w), y: Math.min(y, y + h), w: Math.abs(w), h: Math.abs(h) };
          }
        }
        if (!box || box.w < 2 || box.h < 2) {
          fail(`${at} (rect): give x, y, w, h (bounding box) or two opposite corner points.`);
        }
        const rawRadius = num(s.radius ?? s.round);
        const radius =
          rawRadius != null ? Math.max(0, rawRadius) : Math.min(12, box.w / 4, box.h / 4);
        shapes.push({ kind: 'rect', ...box, radius, ...colorField, ...labelField });
        continue;
      }

      if (rawType === 'arrow' || rawType === 'line' || rawType === 'pointer') {
        const seg = readSegment(s);
        if (!seg) {
          fail(`${at} (${rawType}): give fromX, fromY, toX, toY (or x1, y1, x2, y2, or two points).`);
        }
        if (Math.hypot(seg.b.x - seg.a.x, seg.b.y - seg.a.y) < 3) {
          fail(`${at} (${rawType}): the start and end points are on top of each other.`);
        }
        const kind = rawType === 'arrow' || rawType === 'pointer' ? 'arrow' : 'line';
        shapes.push({
          kind,
          x1: seg.a.x,
          y1: seg.a.y,
          x2: seg.b.x,
          y2: seg.b.y,
          ...colorField,
          ...labelField,
        });
        continue;
      }

      if (rawType === 'path' || rawType === 'stroke' || rawType === 'curve' || rawType === 'freehand' || rawType === 'squiggle') {
        const pts = readPoints(s.points);
        if (pts.length < 2) fail(`${at} (path): give points with at least 2 {x, y} positions.`);
        shapes.push({ kind: 'path', points: pts, closed: s.closed === true, ...colorField, ...labelField });
        continue;
      }

      if (rawType === 'text' || rawType === 'label' || rawType === 'caption' || rawType === 'note') {
        const text = cleanText(s.text ?? s.label ?? s.caption, MAX_INK_TEXT);
        if (!text) fail(`${at} (text): give non-empty text.`);
        const p = readXY(s);
        if (!p) fail(`${at} (text): give x and y for the point the label refers to.`);
        shapes.push({ kind: 'text', x: p.x, y: p.y, text, ...colorField });
        continue;
      }

      if (rawType === 'marker' || rawType === 'number' || rawType === 'pin' || rawType === 'badge' || rawType === 'step') {
        const p = readXY(s);
        if (!p) fail(`${at} (marker): give x and y (and optionally n for the number).`);
        const rawN = num(s.n ?? s.number ?? s.num);
        let n: number | undefined;
        if (rawN != null) {
          n = Math.round(rawN);
          if (n < 1 || n > 999) fail(`${at} (marker): n must be between 1 and 999.`);
        }
        shapes.push({ kind: 'marker', x: p.x, y: p.y, ...(n != null ? { n } : {}), ...colorField });
        continue;
      }

      fail(
        `${at}: unknown type "${rawType || '?'}". Use circle, rect, arrow, line, path, text or marker.`,
      );
    }
    return { ok: true, batch: { shapes, color, clear, replace } };
  } catch (e) {
    if (e instanceof InkArgError) return { ok: false, error: e.message };
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// ---------------- pure scene math ----------------

/** Maps screenshot-pixel coordinates/lengths onto global DIP (implemented by the runner). */
export interface InkMapper {
  /** Screenshot-pixel point → global DIP. */
  point(p: InkPoint): InkPoint;
  /** Screenshot-pixel length → DIP at a screenshot-pixel position. */
  length(px: number, at: InkPoint): number;
}

export interface InkBuildOptions {
  color: InkColorName;
  /** Highest marker number already used in the scene (auto markers continue after it). */
  startMarker: number;
  nextId(): string;
}

/** Convert validated drafts (screenshot px) into final scene shapes (global DIP). Pure. */
export function buildInkShapes(drafts: InkDraft[], mapper: InkMapper, opts: InkBuildOptions): InkShape[] {
  const out: InkShape[] = [];
  let marker = Math.max(0, Math.floor(opts.startMarker) || 0);
  for (const d of drafts) {
    const base = {
      id: opts.nextId(),
      color: d.color ?? opts.color,
      ...('label' in d && d.label ? { label: d.label } : {}),
    };
    switch (d.kind) {
      case 'circle': {
        const c = mapper.point({ x: d.cx, y: d.cy });
        const rx = Math.max(1, mapper.length(d.rx, { x: d.cx, y: d.cy }));
        const ry = Math.max(1, mapper.length(d.ry, { x: d.cx, y: d.cy }));
        out.push({ ...base, kind: 'circle', cx: c.x, cy: c.y, rx, ry });
        break;
      }
      case 'rect': {
        const a = mapper.point({ x: d.x, y: d.y });
        const b = mapper.point({ x: d.x + d.w, y: d.y + d.h });
        const w = Math.abs(b.x - a.x);
        const h = Math.abs(b.y - a.y);
        const r = mapper.length(d.radius, { x: d.x + d.w / 2, y: d.y + d.h / 2 });
        out.push({
          ...base,
          kind: 'rect',
          x: Math.min(a.x, b.x),
          y: Math.min(a.y, b.y),
          w,
          h,
          radius: Math.max(0, Math.min(r, Math.min(w, h) / 2)),
        });
        break;
      }
      case 'arrow':
      case 'line': {
        const a = mapper.point({ x: d.x1, y: d.y1 });
        const b = mapper.point({ x: d.x2, y: d.y2 });
        out.push({ ...base, kind: d.kind, x1: a.x, y1: a.y, x2: b.x, y2: b.y });
        break;
      }
      case 'path': {
        const points = d.points.slice(0, MAX_INK_POINTS).map((p) => mapper.point(p));
        if (points.length < 2) break;
        out.push({ ...base, kind: 'path', points, closed: d.closed });
        break;
      }
      case 'text': {
        const p = mapper.point({ x: d.x, y: d.y });
        out.push({ ...base, kind: 'text', x: p.x, y: p.y, text: d.text });
        break;
      }
      case 'marker': {
        const p = mapper.point({ x: d.x, y: d.y });
        if (d.n != null) {
          marker = Math.max(marker, d.n);
          out.push({ ...base, kind: 'marker', x: p.x, y: p.y, n: d.n });
        } else {
          marker += 1;
          out.push({ ...base, kind: 'marker', x: p.x, y: p.y, n: marker });
        }
        break;
      }
    }
  }
  return out;
}

/** Highest marker number in a scene (0 when there are no numbered markers). */
export function maxInkMarker(shapes: readonly InkShape[]): number {
  let max = 0;
  for (const s of shapes) {
    if (s.kind === 'marker' && s.n > max) max = s.n;
  }
  return max;
}

export interface InkMergeOptions {
  /** Remove every existing annotation before adding the new shapes. */
  clear: boolean;
  cap?: number;
}

export interface InkMergeResult {
  scene: InkScene;
  /** True when existing annotations were removed by a wipe (clear/replace). */
  cleared: boolean;
  /** Total shapes removed: wiped shapes plus the oldest ones dropped past the cap. */
  removed: number;
}

/**
 * Apply freshly built shapes to the previous scene. A wipe (clear/replace) starts empty; otherwise
 * shapes append. The scene is capped, dropping the oldest annotations first. Unchanged scenes keep
 * their identity so callers can skip broadcasts.
 */
export function mergeInkScene(prev: InkScene, added: InkShape[], opts: InkMergeOptions): InkMergeResult {
  const wipe = opts.clear;
  const had = prev.shapes.length > 0;
  if (!wipe && added.length === 0) return { scene: prev, cleared: false, removed: 0 };
  if (wipe && !had && added.length === 0) return { scene: prev, cleared: false, removed: 0 };
  const kept = wipe ? [] : prev.shapes.slice();
  const combined = added.length ? kept.concat(added) : kept;
  const cap = Math.max(1, opts.cap ?? MAX_INK_SHAPES);
  const shapes = combined.length > cap ? combined.slice(combined.length - cap) : combined;
  const removed = (wipe ? prev.shapes.length : 0) + Math.max(0, combined.length - shapes.length);
  return { scene: { rev: prev.rev + 1, shapes }, cleared: wipe && had, removed };
}

/** Outcome of Runner.annotate, used by the annotate tool to describe what changed. */
export interface InkApplyResult {
  /** Shapes added by this call. */
  added: number;
  /** Existing shapes removed: wiped by clear/replace or dropped past the scene cap. */
  removed: number;
  /** True when existing annotations were wiped by clear/replace. */
  cleared: boolean;
  /** Shapes currently on screen. */
  total: number;
  /** False when the call changed nothing (e.g. clearing an empty scene). */
  changed: boolean;
}

/**
 * Map a screenshot-pixel point to global DIP: clamp into the screenshot, scale to physical
 * screen pixels and convert through the host's physical→DIP function. Pure helper for the runner.
 */
export function shotPointToDip(
  shot: ShotInfo,
  p: InkPoint,
  toDip: (x: number, y: number) => { x: number; y: number },
): InkPoint {
  const x = Math.max(0, Math.min(shot.imgW - 1, p.x));
  const y = Math.max(0, Math.min(shot.imgH - 1, p.y));
  const physX = Math.round(shot.originX + x / shot.scale);
  const physY = Math.round(shot.originY + y / shot.scale);
  let d: { x: number; y: number };
  try {
    d = toDip(physX, physY);
  } catch {
    d = { x: physX, y: physY };
  }
  const rx = Number.isFinite(d.x) ? d.x : physX;
  const ry = Number.isFinite(d.y) ? d.y : physY;
  return { x: Math.round(rx * 10) / 10, y: Math.round(ry * 10) / 10 };
}
