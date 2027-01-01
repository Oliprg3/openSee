// Tool executor shared by the direct engine and the MCP bridge (OpenCode engine).
// Handles Act / Dry run / Guide modes, risk gating, coordinate mapping and screenshots.
import { unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describeCombo, parseKeyCombo, splitKeySequence } from '../shared/keys';
import { parseInkRequest, type InkApplyResult, type InkBatch } from '../shared/ink';
import { assessActionRisk, confirmAllKey, normalizeTarget } from '../shared/risk';
import type { RiskAssessment } from '../shared/risk-types';
import { stripToolPrefix, TOOL_NAMES } from '../shared/tools';
import type { HelperInfo, ShotInfo, ToolExecResult, UiaElement, UiaResult } from '../shared/types';
import { errorMessage, isStopError, StopError, type ToolRun } from './tool-run';
import { buildScriptBmp, countPaintScriptShapes, type PaintScript } from './engine/paintArt';
import { decideSettle, parseWatchState } from './perception';

const MAX_SHOT_WIDTH = 1024;
const SHOT_QUALITY = 64;
const ZOOM_SHOT_WIDTH = 1280;
const ZOOM_SHOT_QUALITY = 85;
const MAX_UI_TEXT = 4000;
const LOOK_UI_MAX_ELEMENTS = 60;
const LOOK_UI_MAX_DEPTH = 12;
const LOOK_UI_BUDGET_MS = 160;
const ACTION_UI_MAX_ELEMENTS = 40;
const ACTION_UI_MAX_DEPTH = 10;
const ACTION_UI_BUDGET_MS = 120;
const ZOOM_UI_MAX_ELEMENTS = 50;
const ZOOM_UI_MAX_DEPTH = 12;
const ZOOM_UI_BUDGET_MS = 300;
/** How far (in screenshot pixels) a click may be from an interactive UI element's center and still snap to it. */
const CLICK_SNAP_RADIUS = 18;
/** How long to wait for a launched app/window to take the foreground before taking the screenshot anyway. */
const OPEN_WAIT_MS = 2000;
/** Extra time after the window changes so its first frame is painted before the screenshot. */
const OPEN_SETTLE_MS = 70;
/** Short pauses after an input so menus, focus changes and animations show up in the follow-up screenshot. */
const SETTLE_MS = { click: 6, key: 4, type: 4, drag: 3, scroll: 4, draw: 3 };
const INTERACTIVE_ROLES = new Set([
  'button',
  'splitbutton',
  'checkbox',
  'radiobutton',
  'combobox',
  'edit',
  'hyperlink',
  'menuitem',
  'tab',
  'tabitem',
  'listitem',
  'treeitem',
  'slider',
  'spinner',
  'dataitem',
]);
/** Executor options for batched tool calls. */
export interface ExecuteToolOptions {
  /** Skip the follow-up screenshot (a later call in the same batch returns a newer one). */
  skipShot?: boolean;
}

function err(text: string): ToolExecResult {
  return { text, isError: true };
}

function shorten(s: string, n: number): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function intOr(v: unknown, fallback: number): number {
  const n = num(v);
  return n == null ? fallback : Math.round(n);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function sleepAbortable(run: ToolRun, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (run.isStopped()) throw new StopError();
    await sleep(Math.min(100, Math.max(1, end - Date.now())));
  }
  await run.checkpoint();
}

/** Brief, abortable pause so the UI can react before the next action or screenshot. */
function settle(run: ToolRun, ms: number): Promise<void> {
  return sleepAbortable(run, ms);
}

/** Identity of the current foreground window, ignoring openSee's own overlay. */
function fgKey(info: HelperInfo | null | undefined): string {
  const fg = info?.foreground;
  if (!fg) return '';
  const proc = String(fg.process || '').toLowerCase();
  if (proc === 'opensee') return '';
  return `${proc}|${fg.hwnd ?? ''}|${fg.title || ''}`;
}

/**
 * Poll the foreground window until it changes from `beforeKey` (a launched app took focus)
 * or the timeout passes. Returns the last key seen so callers can detect a splash → main window switch.
 */
async function waitForNewForeground(
  run: ToolRun,
  beforeKey: string,
  timeoutMs: number,
): Promise<{ changed: boolean; finalKey: string }> {
  const deadline = Date.now() + timeoutMs;
  let finalKey = beforeKey;
  let first = true;
  while (true) {
    if (run.isStopped()) throw new StopError();
    if (!first) {
      if (Date.now() >= deadline) break;
      await sleep(Math.min(25, Math.max(1, deadline - Date.now())));
    }
    first = false;
    try {
      const info = await run.helper.info();
      const key = fgKey(info);
      if (key) finalKey = key;
      if (key && key !== beforeKey) return { changed: true, finalKey: key };
    } catch {
      /* helper hiccup — keep polling until the deadline */
    }
  }
  return { changed: false, finalKey };
}

function toPhys(shot: ShotInfo, ix: number, iy: number): { x: number; y: number } {
  const x = clamp(ix, 0, shot.imgW - 1);
  const y = clamp(iy, 0, shot.imgH - 1);
  return {
    x: Math.round(shot.originX + x / shot.scale),
    y: Math.round(shot.originY + y / shot.scale),
  };
}

function toImage(shot: ShotInfo, physX: number, physY: number): { x: number; y: number } {
  return {
    x: Math.round((physX - shot.originX) * shot.scale),
    y: Math.round((physY - shot.originY) * shot.scale),
  };
}

interface ShotBundle {
  shot: ShotInfo;
  info: HelperInfo;
  uia: UiaResult | null;
}

async function observeBundle(
  run: ToolRun,
  includeUi: boolean,
  uiOpts: { maxElements: number; maxDepth: number; budgetMs: number },
): Promise<ShotBundle> {
  const observe = run.helper.observe;
  if (typeof observe === 'function') {
    try {
      const obs = await observe.call(run.helper, {
        maxWidth: MAX_SHOT_WIDTH,
        quality: SHOT_QUALITY,
        includeUi,
        ...uiOpts,
      });
      run.setLastShot(obs.shot);
      run.setLastUia(null);
      const info = obs.info ?? (await run.helper.info());
      let uia: UiaResult | null = null;
      if (includeUi && obs.uia) {
        uia = obs.uia;
        run.setLastUia(uia);
      }
      return { shot: obs.shot, info, uia };
    } catch (e) {
      if (isStopError(e)) throw e;
      /* helper has no observe or it failed — fall back to the sequential commands */
    }
  }
  const shot = await run.helper.shot({ maxWidth: MAX_SHOT_WIDTH, quality: SHOT_QUALITY });
  run.setLastShot(shot);
  run.setLastUia(null);
  const info = await run.helper.info();
  let uia: UiaResult | null = null;
  if (includeUi) {
    try {
      uia = await run.helper.uia(uiOpts);
      run.setLastUia(uia);
    } catch {
      uia = null;
    }
  }
  return { shot, info, uia };
}

async function takeShot(run: ToolRun, includeUi = true): Promise<ShotBundle> {
  return observeBundle(run, includeUi, {
    maxElements: ACTION_UI_MAX_ELEMENTS,
    maxDepth: ACTION_UI_MAX_DEPTH,
    budgetMs: ACTION_UI_BUDGET_MS,
  });
}

async function takeLook(run: ToolRun, includeUi: boolean): Promise<ShotBundle> {
  return observeBundle(run, includeUi, {
    maxElements: LOOK_UI_MAX_ELEMENTS,
    maxDepth: LOOK_UI_MAX_DEPTH,
    budgetMs: LOOK_UI_BUDGET_MS,
  });
}

function sceneFacts(shot: ShotInfo, info: HelperInfo): string {
  const fg = info.foreground
    ? `"${shorten(info.foreground.title || 'untitled', 70)}" (${info.foreground.process || 'unknown'})`
    : 'unknown';
  const cur = toImage(shot, info.cursor.x, info.cursor.y);
  return (
    `Screenshot: ${shot.imgW}x${shot.imgH} px. Use pixel coordinates in this ${shot.imgW}x${shot.imgH} image for x and y. ` +
    `Foreground window: ${fg}. Cursor: (${cur.x}, ${cur.y}).`
  );
}

function uiSection(uia: UiaResult | null): string {
  if (!uia) return 'UI elements: not available — rely on the screenshot.';
  const text = uia.text || '';
  if (!text.trim()) return 'UI elements: none reported for the foreground window — rely on the screenshot.';
  const cut = text.length > MAX_UI_TEXT ? text.slice(0, MAX_UI_TEXT) + '\n… (UI list truncated)' : text;
  return `UI elements of the foreground window (role "name" @ (x,y) [WxH]; @ (x,y) is the CENTER of the element to click in this screenshot):\n${cut}`;
}

async function afterAction(run: ToolRun, message: string): Promise<ToolExecResult> {
  try {
    const { shot, info, uia } = await takeShot(run, true);
    // Compact UI tree after every action, so the model can aim its next click without a separate look.
    const ui = uia && uia.text && uia.text.trim() ? `\n${uiSection(uia)}` : '';
    return { text: `${message} ${sceneFacts(shot, info)}${ui}`, image: { data: shot.image, mime: shot.mime } };
  } catch (e) {
    if (isStopError(e)) throw e;
    return { text: `${message} (Follow-up screenshot failed: ${errorMessage(e)}. Call look to check the screen.)` };
  }
}

/**
 * Snap a click that is already inside (or very close to the center of) an interactive UI element
 * to the exact center of that element. Returns null when the point is not near a listed control.
 */
export function snapClickToUia(
  x: number,
  y: number,
  uia: UiaResult | null,
): { x: number; y: number; element: UiaElement } | null {
  if (!uia || !Array.isArray(uia.elements) || !uia.elements.length) return null;
  let best: UiaElement | null = null;
  let bestArea = Infinity;
  let bestDist = Infinity;
  for (const e of uia.elements) {
    if (!INTERACTIVE_ROLES.has(String(e.role || '').toLowerCase())) continue;
    if (!(e.w > 0) || !(e.h > 0)) continue;
    if (x < e.x || x > e.x + e.w || y < e.y || y > e.y + e.h) continue;
    const cx = e.x + e.w / 2;
    const cy = e.y + e.h / 2;
    const d = Math.hypot(x - cx, y - cy);
    if (d > CLICK_SNAP_RADIUS) continue;
    const area = e.w * e.h;
    if (best == null || area < bestArea || (area === bestArea && d < bestDist)) {
      best = e;
      bestArea = area;
      bestDist = d;
    }
  }
  if (!best) return null;
  return { x: Math.round(best.x + best.w / 2), y: Math.round(best.y + best.h / 2), element: best };
}

function elementImageAt(uia: UiaResult | null, x: number, y: number): UiaElement | undefined {
  if (!uia || !Array.isArray(uia.elements) || !uia.elements.length) return undefined;
  let best: UiaElement | undefined;
  let bestArea = Infinity;
  for (const e of uia.elements) {
    if (x >= e.x && x <= e.x + e.w && y >= e.y && y <= e.y + e.h) {
      const area = Math.max(1, e.w * e.h);
      if (area < bestArea) {
        best = e;
        bestArea = area;
      }
    }
  }
  return best;
}

export interface DrawPoint {
  x: number;
  y: number;
}

export type DrawOp =
  | { kind: 'path'; points: DrawPoint[]; closed: boolean; durationMs: number }
  | { kind: 'label'; x: number; y: number; text: string; durationMs: number };

const MAX_DRAW_SHAPES = 40;
const MAX_STROKE_POINTS = 400;
const MAX_DRAW_POINTS = 1600;

function pathLength(points: DrawPoint[], closed: boolean): number {
  let len = 0;
  for (let i = 1; i < points.length; i++) len += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  if (closed && points.length > 2) {
    const a = points[points.length - 1];
    const b = points[0];
    len += Math.hypot(a.x - b.x, a.y - b.y);
  }
  return len;
}

/** Catmull-Rom spline through the points (open or closed), 8 samples per segment. */
function smoothPath(points: DrawPoint[], closed: boolean, subdivisions = 8): DrawPoint[] {
  if (points.length < 3) return points.slice();
  const n = points.length;
  const at = (i: number): DrawPoint => {
    if (closed) return points[((i % n) + n) % n];
    if (i < 0) return points[0];
    if (i >= n) return points[n - 1];
    return points[i];
  };
  const out: DrawPoint[] = [];
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const p0 = at(i - 1);
    const p1 = at(i);
    const p2 = at(i + 1);
    const p3 = at(i + 2);
    for (let s = 0; s < subdivisions; s++) {
      const t = s / subdivisions;
      const t2 = t * t;
      const t3 = t2 * t;
      const x =
        0.5 *
        (2 * p1.x + (-p0.x + p2.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3);
      const y =
        0.5 *
        (2 * p1.y + (-p0.y + p2.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3);
      out.push({ x, y });
    }
  }
  out.push(closed ? points[0] : points[n - 1]);
  return out;
}

/** Insert intermediate points so consecutive points stay within ~spacing pixels. */
function densify(points: DrawPoint[], spacing = 10): DrawPoint[] {
  if (points.length < 2) return points.slice();
  const out: DrawPoint[] = [{ x: Math.round(points[0].x), y: Math.round(points[0].y) }];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy);
    const n = Math.max(1, Math.min(160, Math.ceil(dist / spacing)));
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      const px = Math.round(a.x + dx * t);
      const py = Math.round(a.y + dy * t);
      const last = out[out.length - 1];
      if (px !== last.x || py !== last.y) out.push({ x: px, y: py });
    }
  }
  return out;
}

function limitPoints(points: DrawPoint[], max = MAX_DRAW_POINTS): DrawPoint[] {
  if (points.length <= max) return points;
  const step = points.length / max;
  const out: DrawPoint[] = [];
  for (let i = 0; i < max; i++) out.push(points[Math.min(points.length - 1, Math.round(i * step))]);
  out[out.length - 1] = points[points.length - 1];
  return out;
}

function readDrawPoints(raw: unknown): DrawPoint[] {
  if (!Array.isArray(raw)) return [];
  const out: DrawPoint[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const p = item as Record<string, unknown>;
    const x = num(p.x);
    const y = num(p.y);
    if (x == null || y == null) continue;
    out.push({ x, y });
  }
  return out;
}

function boxCorners(shape: Record<string, unknown>, pts: DrawPoint[]): { x: number; y: number; w: number; h: number } | null {
  if (pts.length >= 2) {
    const x1 = Math.min(pts[0].x, pts[1].x);
    const x2 = Math.max(pts[0].x, pts[1].x);
    const y1 = Math.min(pts[0].y, pts[1].y);
    const y2 = Math.max(pts[0].y, pts[1].y);
    if (x2 - x1 >= 1 && y2 - y1 >= 1) return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
    return null;
  }
  const x = num(shape.x);
  const y = num(shape.y);
  const w = num(shape.w);
  const h = num(shape.h);
  if (x == null || y == null || w == null || h == null) return null;
  const bw = Math.abs(w);
  const bh = Math.abs(h);
  if (bw < 1 || bh < 1) return null;
  return { x: Math.min(x, x + w), y: Math.min(y, y + h), w: bw, h: bh };
}

/**
 * Validate and normalize the model's draw shapes (pixel coordinates of the latest screenshot)
 * into executable draw operations in physical screen pixels.
 */
export function buildDrawOps(rawShapes: unknown, shot: ShotInfo): DrawOp[] {
  if (!Array.isArray(rawShapes)) return [];
  const ops: DrawOp[] = [];
  for (const raw of rawShapes) {
    if (ops.length >= MAX_DRAW_SHAPES) break;
    if (!raw || typeof raw !== 'object') continue;
    const shape = raw as Record<string, unknown>;
    const type = String(shape.type ?? shape.kind ?? '').toLowerCase();
    const rawPts = readDrawPoints(shape.points);

    if (type === 'text') {
      const text = String(shape.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (!text) continue;
      const anchor = rawPts[0];
      const ix = num(shape.x) ?? anchor?.x;
      const iy = num(shape.y) ?? anchor?.y;
      if (ix == null || iy == null) continue;
      const p = toPhys(shot, ix, iy);
      const defaultDur = 1600 + Math.min(100, Math.round(text.length * 1.25));
      const durationMs = clamp(intOr(shape.durationMs, defaultDur), 300, 4000);
      ops.push({ kind: 'label', x: p.x, y: p.y, text, durationMs });
      continue;
    }

    let pts: DrawPoint[] = [];
    let closed = shape.closed === true;
    let smooth = false;

    if (type === 'stroke') {
      if (rawPts.length < 2) continue;
      pts = rawPts.slice(0, MAX_STROKE_POINTS).map((p) => toPhys(shot, p.x, p.y));
      smooth = shape.smooth !== false;
    } else if (type === 'line') {
      if (rawPts.length < 2) continue;
      pts = rawPts.slice(0, MAX_STROKE_POINTS).map((p) => toPhys(shot, p.x, p.y));
    } else if (type === 'rect') {
      const b = boxCorners(shape, rawPts);
      if (!b) continue;
      pts = [
        { x: b.x, y: b.y },
        { x: b.x + b.w, y: b.y },
        { x: b.x + b.w, y: b.y + b.h },
        { x: b.x, y: b.y + b.h },
      ].map((p) => toPhys(shot, p.x, p.y));
      closed = true;
    } else if (type === 'ellipse') {
      const b = boxCorners(shape, rawPts);
      if (!b) continue;
      const cx = b.x + b.w / 2;
      const cy = b.y + b.h / 2;
      const samples: DrawPoint[] = [];
      for (let i = 0; i < 48; i++) {
        const a = (i / 48) * Math.PI * 2;
        const ix = cx + (b.w / 2) * Math.cos(a);
        const iy = cy + (b.h / 2) * Math.sin(a);
        samples.push(toPhys(shot, ix, iy));
      }
      pts = samples;
      closed = true;
    } else {
      continue;
    }

    // Duration follows the drawn length so strokes feel natural and never stall the run.
    const length = pathLength(pts, closed);
    const durationMs = clamp(Math.round(length * 0.12), 24, 260);
    if (smooth) pts = smoothPath(pts, closed);
    pts = limitPoints(densify(pts, 10), MAX_DRAW_POINTS);
    if (pts.length < 2) continue;
    ops.push({ kind: 'path', points: pts, closed, durationMs });
  }
  return ops;
}

interface GuidePoint {
  imageX?: number;
  imageY?: number;
  label: string;
  topCenter?: boolean;
}

interface MutationPlan {
  title: string;
  detail: string;
  guide: GuidePoint;
  execute: () => Promise<void>;
}

function needShot(run: ToolRun): ShotInfo {
  const s = run.getLastShot();
  if (!s) throw new Error('No screenshot yet. Call look first so coordinates are known.');
  return s;
}

function buildPlan(run: ToolRun, name: string, args: Record<string, unknown>): MutationPlan {
  switch (name) {
    case 'click': {
      const shot = needShot(run);
      const rawX = num(args.x);
      const rawY = num(args.y);
      if (rawX == null || rawY == null) throw new Error('click requires numeric x and y (pixels in the latest screenshot).');
      const button = ['left', 'right', 'middle'].includes(String(args.button)) ? String(args.button) : 'left';
      const clicks = clamp(intOr(args.clicks, 1), 1, 3);
      const target = normalizeTarget(args.target) || `element at ${Math.round(rawX)}, ${Math.round(rawY)}`;
      // Aim for the exact center of the matching UI element when the point is already on/near it.
      const snapped = snapClickToUia(clamp(rawX, 0, shot.imgW - 1), clamp(rawY, 0, shot.imgH - 1), run.getLastUia());
      const ix = snapped ? snapped.x : rawX;
      const iy = snapped ? snapped.y : rawY;
      const p = toPhys(shot, ix, iy);
      return {
        title: `Clicked "${shorten(target, 60)}"`,
        detail: `${button}${clicks > 1 ? ` x${clicks}` : ''} at (${Math.round(ix)}, ${Math.round(iy)})`,
        guide: { imageX: ix, imageY: iy, label: shorten(target, 40) },
        execute: async () => {
          await run.helper.click({ x: p.x, y: p.y, button, clicks });
          await settle(run, SETTLE_MS.click);
        },
      };
    }
    case 'drag': {
      const shot = needShot(run);
      const fx = num(args.fromX);
      const fy = num(args.fromY);
      const tx = num(args.toX);
      const ty = num(args.toY);
      if (fx == null || fy == null || tx == null || ty == null) {
        throw new Error('drag requires numeric fromX, fromY, toX and toY.');
      }
      const durationMs = clamp(intOr(args.durationMs, 90), 30, 3000);
      const button = ['left', 'right', 'middle'].includes(String(args.button)) ? String(args.button) : 'left';
      const target = normalizeTarget(args.target) || 'drag';
      const from = toPhys(shot, fx, fy);
      const to = toPhys(shot, tx, ty);
      return {
        title: `Dragged "${shorten(target, 50)}"`,
        detail: `(${Math.round(fx)}, ${Math.round(fy)}) to (${Math.round(tx)}, ${Math.round(ty)})`,
        guide: { imageX: fx, imageY: fy, label: shorten(target, 40) },
        execute: async () => {
          await run.helper.drag({
            fromX: from.x,
            fromY: from.y,
            toX: to.x,
            toY: to.y,
            durationMs,
            button,
          });
          await settle(run, SETTLE_MS.drag);
        },
      };
    }
    case 'scroll': {
      const shot = needShot(run);
      const direction = String(args.direction || '').toLowerCase();
      if (!['up', 'down', 'left', 'right'].includes(direction)) {
        throw new Error('scroll requires direction: up, down, left or right.');
      }
      const amount = clamp(intOr(args.amount, 3), 1, 15);
      const x = num(args.x);
      const y = num(args.y);
      const hasPoint = x != null && y != null;
      const p = hasPoint ? toPhys(shot, x!, y!) : null;
      return {
        title: `Scrolled ${direction}`,
        detail: `${amount} notch${amount === 1 ? '' : 'es'}${hasPoint ? ` at (${Math.round(x!)}, ${Math.round(y!)})` : ''}`,
        guide: hasPoint
          ? { imageX: x!, imageY: y!, label: `scroll ${direction}` }
          : { label: `scroll ${direction} here` },
        execute: async () => {
          await run.helper.scroll({ direction, amount, ...(p ? { x: p.x, y: p.y } : {}) });
          await settle(run, SETTLE_MS.scroll);
        },
      };
    }
    case 'type': {
      const text = typeof args.text === 'string' ? args.text : '';
      if (!text) throw new Error('type requires non-empty text.');
      const tx = num(args.x);
      const ty = num(args.y);
      const shotForType = tx != null && ty != null ? needShot(run) : null;
      const snapType =
        tx != null && ty != null && shotForType
          ? snapClickToUia(clamp(tx, 0, shotForType.imgW - 1), clamp(ty, 0, shotForType.imgH - 1), run.getLastUia())
          : null;
      const clickPoint =
        tx != null && ty != null && shotForType ? toPhys(shotForType, snapType ? snapType.x : tx, snapType ? snapType.y : ty) : null;
      const target = normalizeTarget(args.target);
      const excerpt = shorten(text, 42);
      const clear = args.clear === true;
      const submit = args.submit === true;
      // Long text and emoji/surrogate pairs are pasted (faster and more reliable); short text is typed exactly.
      const paste = text.length > 160 || /[\uD800-\uDFFF]/.test(text);
      const extras = [clear ? 'clear first' : '', submit ? 'then submit' : '', paste ? 'pasted' : ''].filter(Boolean);
      const guide: GuidePoint =
        tx != null && ty != null
          ? { imageX: tx, imageY: ty, label: target ? `type into ${shorten(target, 28)}` : 'text field' }
          : { label: target ? `type into ${shorten(target, 28)}` : `type "${shorten(excerpt, 28)}"` };
      const where = target
        ? `into ${shorten(target, 40)}`
        : tx != null && ty != null
          ? `at (${Math.round(tx)}, ${Math.round(ty)})`
          : 'into the focused field';
      return {
        title: `Typed "${excerpt}"`,
        detail: `${where}${extras.length ? ` (${extras.join(', ')})` : ''}`,
        guide,
        execute: async () => {
          if (clickPoint) {
            await run.helper.click({ x: clickPoint.x, y: clickPoint.y, button: 'left', clicks: 1 });
            await settle(run, 2);
          }
          const payload: { text: string; clear?: boolean; submit?: boolean; paste?: boolean } = { text };
          if (clear) payload.clear = true;
          if (submit) payload.submit = true;
          if (paste) payload.paste = true;
          await run.helper.type(payload);
          await settle(run, SETTLE_MS.type);
        },
      };
    }
    case 'key': {
      const rawCombo = typeof args.combo === 'string' ? args.combo.trim() : '';
      if (!rawCombo) throw new Error('key requires a combo (for example "enter", "ctrl+s" or "ctrl+a, delete").');
      const parts = splitKeySequence(rawCombo);
      const comboStrings = parts.length ? parts : [rawCombo];
      const parsedCombos: Array<{ combo: string; vks: number[] }> = [];
      for (const c of comboStrings) {
        const parsed = parseKeyCombo(c);
        if (parsed.error) throw new Error(parsed.error);
        parsedCombos.push({ combo: c, vks: parsed.vks });
      }
      // Repeat applies only to a single combo; sequences already press each key in order.
      const repeat = parsedCombos.length === 1 ? clamp(intOr(args.repeat, 1), 1, 25) : 1;
      const target = normalizeTarget(args.target);
      const grouped = comboStrings.reduce<Array<{ combo: string; count: number }>>((acc, c) => {
        const last = acc[acc.length - 1];
        if (last && last.combo.toLowerCase() === c.toLowerCase()) last.count++;
        else acc.push({ combo: c, count: 1 });
        return acc;
      }, []);
      const prettySeq = grouped
        .map((g) => `${describeCombo(g.combo)}${g.count > 1 ? ` ×${g.count}` : ''}`)
        .join(', ');
      const single = describeCombo(parsedCombos[0].combo);
      const pretty = parsedCombos.length === 1 ? `${single}${repeat > 1 ? ` ×${repeat}` : ''}` : prettySeq;
      return {
        title: `Pressed ${pretty}`,
        detail: target || (parsedCombos.length > 1 ? `sequence: ${prettySeq}` : `shortcut ${single}`),
        guide: { label: target ? `${pretty} — ${shorten(target, 30)}` : pretty },
        execute: async () => {
          if (parsedCombos.length === 1) {
            const payload: { vks: number[]; repeat?: number; gapMs?: number } = { vks: parsedCombos[0].vks };
            if (repeat > 1) {
              payload.repeat = repeat;
              payload.gapMs = 8;
            }
            await run.helper.key(payload);
            await settle(run, SETTLE_MS.key);
            return;
          }
          for (let i = 0; i < parsedCombos.length; i++) {
            if (run.isStopped()) throw new StopError();
            await run.helper.key({ vks: parsedCombos[i].vks });
            if (i < parsedCombos.length - 1) await sleep(4);
          }
          await settle(run, SETTLE_MS.key);
        },
      };
    }
    case 'draw': {
      const shot = needShot(run);
      const rawShapes = Array.isArray(args.shapes) ? args.shapes : [];
      const ops = buildDrawOps(rawShapes, shot);
      if (!ops.length) {
        throw new Error(
          'draw requires shapes: stroke/line with points, rect/ellipse with x,y,w,h or two corner points, or text with text and x,y.',
        );
      }
      const target = normalizeTarget(args.target);
      const pathCount = ops.filter((o) => o.kind === 'path').length;
      const labelCount = ops.filter((o) => o.kind === 'label').length;
      const shapeParts: string[] = [];
      if (pathCount) shapeParts.push(`${pathCount} stroke${pathCount === 1 ? '' : 's'}`);
      if (labelCount) shapeParts.push(`${labelCount} label${labelCount === 1 ? '' : 's'}`);
      const shapeDesc = shapeParts.join(' + ');
      const anchor = ops.find((o): o is Extract<DrawOp, { kind: 'path' }> => o.kind === 'path');
      const labelOp = ops.find((o): o is Extract<DrawOp, { kind: 'label' }> => o.kind === 'label');
      const anchorPhys = anchor ? anchor.points[0] : labelOp ? { x: labelOp.x, y: labelOp.y } : null;
      const anchorImage = anchorPhys ? toImage(shot, anchorPhys.x, anchorPhys.y) : null;
      return {
        title: `Drew ${target ? shorten(target, 48) : shapeDesc}`,
        detail: target ? `${shapeDesc} — ${shorten(target, 48)}` : shapeDesc,
        guide: anchorImage
          ? { imageX: anchorImage.x, imageY: anchorImage.y, label: target ? shorten(target, 40) : 'draw here' }
          : { label: target ? shorten(target, 40) : 'draw here' },
        execute: async () => {
          await run.helper.draw({ shapes: ops });
          await settle(run, SETTLE_MS.draw);
        },
      };
    }
    case 'open': {
      const target = typeof args.target === 'string' ? args.target.trim() : '';
      if (!target) throw new Error('open requires a target (app name, file path or URL).');
      const plan: MutationPlan = {
        title: `Opened ${shorten(target, 48)}`,
        detail: target,
        guide: { label: `Open "${shorten(target, 36)}"`, topCenter: true },
        execute: async () => {
          let beforeKey = '';
          try {
            beforeKey = fgKey(await run.helper.info());
          } catch {
            /* ignore — any foreground window will count as a change */
          }
          const opened = await run.helper.open({ target });
          if (opened && typeof opened === 'object') {
            const method = (opened as { method?: unknown }).method;
            if (typeof method === 'string' && method) plan.detail = `${target} → ${method}`;
          }
          const wait = await waitForNewForeground(run, beforeKey, OPEN_WAIT_MS);
          if (wait.changed) {
            await settle(run, OPEN_SETTLE_MS);
            // UWP apps may first show a splash/host window and then hand off to their real window.
            try {
              const again = fgKey(await run.helper.info());
              if (again && again !== wait.finalKey) await settle(run, 55);
            } catch {
              /* ignore */
            }
          } else {
            // No foreground change (e.g. a new tab in the current app) — give the UI a moment to update.
            await settle(run, 55);
          }
        },
      };
      return plan;
    }
    default:
      throw new Error(`Unknown action "${name}".`);
  }
}

async function resolveGuidePoint(
  run: ToolRun,
  g: GuidePoint,
): Promise<{ physX: number; physY: number; label: string }> {
  const shot = run.getLastShot();
  if (shot && g.imageX != null && g.imageY != null) {
    const p = toPhys(shot, g.imageX, g.imageY);
    return { physX: p.x, physY: p.y, label: g.label };
  }
  if (g.topCenter) {
    try {
      const info = await run.helper.info();
      const m =
        info.monitors.find((x) => x.primary) ||
        info.monitors[0] || { x: info.screen.x, y: info.screen.y, w: info.screen.w, h: info.screen.h };
      return {
        physX: Math.round(m.x + m.w / 2),
        physY: Math.round(m.y + Math.max(70, m.h * 0.09)),
        label: g.label,
      };
    } catch {
      return { physX: 200, physY: 120, label: g.label };
    }
  }
  // No explicit point: highlight the focused control if we have a UI snapshot, else the cursor.
  const uia = run.getLastUia();
  const f = uia?.focused;
  if (shot && f && f.w > 0 && f.h > 0) {
    const p = toPhys(shot, f.x + f.w / 2, f.y + f.h / 2);
    return { physX: p.x, physY: p.y, label: g.label };
  }
  try {
    const info = await run.helper.info();
    return { physX: info.cursor.x, physY: info.cursor.y, label: g.label };
  } catch {
    return { physX: 200, physY: 120, label: g.label };
  }
}

async function runMutation(
  run: ToolRun,
  name: string,
  args: Record<string, unknown>,
  opts: ExecuteToolOptions = {},
): Promise<ToolExecResult> {
  // Coordinates always refer to the latest screenshot; take one only when the action needs pixel math.
  const needsPixels =
    name === 'click' ||
    name === 'drag' ||
    name === 'scroll' ||
    name === 'draw' ||
    (name === 'type' && num(args.x) != null && num(args.y) != null);
  if (!run.getLastShot() && needsPixels) {
    try {
      const s = await run.helper.shot({ maxWidth: MAX_SHOT_WIDTH, quality: SHOT_QUALITY });
      run.setLastShot(s);
    } catch {
      /* buildPlan reports a clear error below when a screenshot is required */
    }
  }
  let plan: MutationPlan;
  try {
    plan = buildPlan(run, name, args);
  } catch (e) {
    return err(errorMessage(e));
  }

  if (run.mode === 'dry') {
    run.addStep({ type: 'plan', title: plan.title, detail: plan.detail, status: 'planned' });
    return {
      text: `Dry run — nothing was executed. Planned step: ${plan.title} (${plan.detail}). Continue planning, or finish with the plan.`,
    };
  }

  if (run.mode === 'guide') {
    await run.checkpoint();
    const target = await resolveGuidePoint(run, plan.guide);
    run.highlight(target.physX, target.physY, target.label);
    run.addStep({ type: 'guide', title: `Highlighted ${shorten(target.label, 50)}`, detail: plan.detail, status: 'ok' });
    return {
      text:
        `Guide mode — nothing was executed. The target "${target.label}" is now highlighted on the user's screen ` +
        `(${plan.detail}). Tell the user in ONE short sentence exactly what to do there right now. ` +
        `Do not claim you performed the action.`,
    };
  }

  // ---- Act mode ----
  const uia = run.getLastUia();
  let el: UiaElement | undefined;
  if (name === 'click' && uia) {
    const cx = num(args.x);
    const cy = num(args.y);
    if (cx != null && cy != null) el = snapClickToUia(cx, cy, uia)?.element ?? elementImageAt(uia, cx, cy);
  }
  let assessment: RiskAssessment = run.settings.confirmRisky
    ? assessActionRisk(name, args, {
        elementName: el?.name,
        focusedName: name === 'key' ? uia?.focused?.name : undefined,
      })
    : { risky: false, reason: '', key: '', label: '' };
  if (!assessment.risky && run.settings.confirmAll) assessment = confirmAllKey(name, args);
  if (assessment.risky && !run.isRiskyAllowed(assessment.key)) {
    const decision = await run.confirmRisk(assessment);
    if (decision === 'deny') {
      return err(
        `The user denied this action (${plan.title} — ${assessment.reason}). Do not retry it; ` +
          `adapt, ask the user with ask, or finish with status "blocked".`,
      );
    }
    if (decision === 'allow_run') run.allowRisk(assessment.key);
  }

  await run.checkpoint();
  run.setActivity(`${plan.title}…`);
  run.markOwnInput();
  try {
    await plan.execute();
  } catch (e) {
    if (isStopError(e)) throw e;
    run.addStep({ type: 'error', title: `${plan.title} failed`, detail: errorMessage(e), status: 'error' });
    return err(`Action failed (${plan.title}): ${errorMessage(e)}`);
  } finally {
    run.markOwnInput();
  }
  if (opts.skipShot) {
    run.addStep({ type: 'tool', title: plan.title, detail: plan.detail, status: 'ok' });
    return {
      text: `${plan.title} — ${plan.detail}. (Done. No screenshot here — a later result in this same batch shows the screen.)`,
    };
  }
  const result = await afterAction(run, `${plan.title} — ${plan.detail}.`);
  run.addStep({
    type: result.isError ? 'error' : 'tool',
    title: plan.title,
    detail: plan.detail,
    status: result.isError ? 'error' : 'ok',
  });
  return result;
}

async function toolZoom(run: ToolRun, args: Record<string, unknown>): Promise<ToolExecResult> {
  const ix = num(args.x);
  const iy = num(args.y);
  const iw = num(args.w);
  const ih = num(args.h);
  if (ix == null || iy == null || iw == null || ih == null) {
    return err('zoom requires numeric x, y, w and h (pixels in the latest screenshot).');
  }
  if (iw <= 0 || ih <= 0) return err('zoom requires a positive w and h.');
  const prev = run.getLastShot();
  if (!prev) return err('No screenshot yet. Call look first so zoom knows where to crop.');
  // Clamp the requested region to the previous screenshot, then map to physical screen pixels.
  const cx = clamp(ix, 0, prev.imgW - 1);
  const cy = clamp(iy, 0, prev.imgH - 1);
  const cw = clamp(iw, 1, prev.imgW - cx);
  const ch = clamp(ih, 1, prev.imgH - cy);
  run.setActivity('Zooming in');
  const info = await run.helper.info();
  const physX = prev.originX + cx / prev.scale;
  const physY = prev.originY + cy / prev.scale;
  const physW = cw / prev.scale;
  const physH = ch / prev.scale;
  const shot = await run.helper.shot({
    x: Math.round(physX - info.screen.x),
    y: Math.round(physY - info.screen.y),
    w: Math.max(1, Math.round(physW)),
    h: Math.max(1, Math.round(physH)),
    maxWidth: ZOOM_SHOT_WIDTH,
    quality: ZOOM_SHOT_QUALITY,
  });
  run.setLastShot(shot);
  run.setLastUia(null);
  let uia: UiaResult | null = null;
  try {
    const snapshot = await run.helper.uia({
      maxElements: ZOOM_UI_MAX_ELEMENTS,
      maxDepth: ZOOM_UI_MAX_DEPTH,
      budgetMs: ZOOM_UI_BUDGET_MS,
    });
    if (snapshot.text && snapshot.text.trim()) {
      uia = snapshot;
      run.setLastUia(snapshot);
    }
  } catch {
    uia = null;
  }
  run.addStep({
    type: 'tool',
    title: 'Zoomed in',
    detail: `${Math.round(cx)},${Math.round(cy)} · ${Math.round(cw)}×${Math.round(ch)} → ${shot.imgW}×${shot.imgH}`,
    status: 'ok',
  });
  const ui = uia ? `\n${uiSection(uia)}` : '';
  return {
    text:
      `Zoomed in on the region (${Math.round(cx)}, ${Math.round(cy)}) size ${Math.round(cw)}×${Math.round(ch)} of the previous screenshot. ` +
      `New screenshot: ${shot.imgW}×${shot.imgH} px — subsequent actions use pixel coordinates in THIS zoomed image until the next action or look. ` +
      `${sceneFacts(shot, info)}${ui}`,
    image: { data: shot.image, mime: shot.mime },
  };
}

async function toolLook(run: ToolRun, args: Record<string, unknown>): Promise<ToolExecResult> {
  const includeUi = args.includeUi !== false;
  run.setActivity('Looking at the screen');
  const { shot, info, uia } = await takeLook(run, includeUi);
  const fg = info.foreground;
  run.addStep({
    type: 'tool',
    title: 'Looked at the screen',
    detail: fg ? shorten(fg.title || fg.process || 'desktop', 56) : undefined,
    status: 'ok',
  });
  return { text: `${sceneFacts(shot, info)}\n${uiSection(uia)}`, image: { data: shot.image, mime: shot.mime } };
}

/** Smart wait: stop waiting once the screen settled after a change (bounded by the requested time). */
const WAIT_QUIET_MS = 160;
const WAIT_MIN_SETTLE_MS = 120;
const WAIT_POLL_MS = 45;

/**
 * Wait up to `ms`, ending early once the background screen-change monitor saw the screen change
 * and then stay quiet for a moment. Falls back to a plain abortable sleep when the helper has
 * no monitor running; never requires a screenshot.
 */
async function waitForScreen(run: ToolRun, ms: number): Promise<{ elapsedMs: number; settled: boolean }> {
  const watchState = run.helper.watchState;
  if (typeof watchState !== 'function') {
    await sleepAbortable(run, ms);
    return { elapsedMs: ms, settled: false };
  }
  let base: ReturnType<typeof parseWatchState> = null;
  try {
    base = parseWatchState(await watchState.call(run.helper));
  } catch {
    base = null;
  }
  if (!base || !base.running) {
    await sleepAbortable(run, ms);
    return { elapsedMs: ms, settled: false };
  }
  const start = Date.now();
  const baseVersion = base.version;
  let lastChangeAt = base.lastChangeAt;
  let changed = false;
  let last = base;
  for (;;) {
    if (run.isStopped()) throw new StopError();
    await run.checkpoint();
    try {
      last = parseWatchState(await watchState.call(run.helper)) ?? last;
    } catch {
      /* keep the last known state; the settle decision still works from change timestamps */
    }
    if (last.running) {
      if (last.version !== baseVersion) changed = true;
      if (last.lastChangeAt > lastChangeAt) lastChangeAt = last.lastChangeAt;
    }
    const now = Date.now();
    const elapsed = now - start;
    const sinceLastChangeMs = lastChangeAt > 0 ? Math.max(0, now - lastChangeAt) : Number.MAX_SAFE_INTEGER;
    const decision = decideSettle({
      elapsedMs: elapsed,
      timeoutMs: ms,
      changed,
      sinceLastChangeMs,
      quietMs: WAIT_QUIET_MS,
      minWaitMs: WAIT_MIN_SETTLE_MS,
    });
    if (decision === 'settled') return { elapsedMs: elapsed, settled: true };
    if (decision === 'timeout') return { elapsedMs: elapsed, settled: false };
    const left = ms - elapsed;
    if (left > 0) await sleep(Math.min(WAIT_POLL_MS, left));
  }
}

async function toolWait(run: ToolRun, args: Record<string, unknown>, opts: ExecuteToolOptions = {}): Promise<ToolExecResult> {
  const ms = clamp(intOr(args.ms, 800), 200, 5000);
  if (run.mode === 'dry') return { text: `Dry run — skipped waiting ${ms} ms.` };
  if (run.mode === 'guide') return { text: 'Guide mode — skipped waiting; nothing changed on screen.' };
  run.setActivity(`Waiting ${ms} ms`);
  const waited = await waitForScreen(run, ms);
  const doneLabel = waited.settled ? `Waited ${waited.elapsedMs} ms — the screen changed and settled.` : `Waited ${ms} ms.`;
  const stepTitle = waited.settled ? `Waited ${waited.elapsedMs} ms (settled)` : `Waited ${ms} ms`;
  if (opts.skipShot) {
    run.addStep({ type: 'tool', title: stepTitle, status: 'ok' });
    return { text: `${doneLabel} (No screenshot here — a later result in this same batch shows the screen.)` };
  }
  const result = await afterAction(run, doneLabel);
  run.addStep({ type: result.isError ? 'error' : 'tool', title: stepTitle, status: result.isError ? 'error' : 'ok' });
  return result;
}

const BATCH_TOOLS = new Set(['click', 'drag', 'scroll', 'type', 'key', 'draw', 'open', 'wait']);

/** Run a structured list of actions in order; only the last one returns a screenshot. */
async function toolBatch(run: ToolRun, args: Record<string, unknown>, opts: ExecuteToolOptions): Promise<ToolExecResult> {
  const raw = Array.isArray(args.steps) ? args.steps : [];
  const steps = raw
    .filter((s): s is Record<string, unknown> => Boolean(s) && typeof s === 'object' && !Array.isArray(s))
    .slice(0, 30);
  if (!steps.length) return err('batch requires a non-empty steps list.');
  const lines: string[] = [];
  let image: ToolExecResult['image'];
  let hadError = false;
  for (let i = 0; i < steps.length; i++) {
    const tool = stripToolPrefix(String(steps[i].tool ?? steps[i].name ?? '').trim());
    if (!BATCH_TOOLS.has(tool)) {
      return err(`batch step ${i + 1}: \"${tool}\" cannot be used inside batch. Allowed: ${Array.from(BATCH_TOOLS).join(', ')}.`);
    }
    const stepArgs = steps[i].args && typeof steps[i].args === 'object' ? (steps[i].args as Record<string, unknown>) : {};
    if (run.isStopped()) throw new StopError();
    run.setActivity(`Step ${i + 1}/${steps.length}: ${tool}…`);
    const res = await executeTool(run, tool, stepArgs, { skipShot: true });
    lines.push(`${i + 1}. ${res.text}`);
    if (res.image) image = res.image;
    if (res.isError) {
      hadError = true;
      break;
    }
  }
  if (!opts.skipShot && !hadError) {
    const last = lines.length ? lines[lines.length - 1] : '';
    const shot = await afterAction(run, `Batch of ${steps.length} finished. ${last}`);
    return { text: lines.join('\n'), ...(shot.image ? { image: shot.image } : {}), ...(shot.isError ? { isError: true } : {}) };
  }
  return {
    text: opts.skipShot
      ? `Batch of ${lines.length} finished (no screenshot here — a later result in this same batch shows the screen):\n${lines.join('\n')}`
      : lines.join('\n'),
    ...(opts.skipShot && image ? { image } : {}),
    ...(hadError ? { isError: true } : {}),
  };
}

const INK_KIND_LABEL: Record<InkBatch['shapes'][number]['kind'], [string, string]> = {
  circle: ['circle', 'circles'],
  rect: ['box', 'boxes'],
  arrow: ['arrow', 'arrows'],
  line: ['line', 'lines'],
  path: ['stroke', 'strokes'],
  text: ['caption', 'captions'],
  marker: ['marker', 'markers'],
};

function describeInkBatch(ink: InkBatch): string {
  const counts = new Map<string, [string, string, number]>();
  for (const s of ink.shapes) {
    const [one, many] = INK_KIND_LABEL[s.kind];
    const cur = counts.get(one);
    if (cur) cur[2]++;
    else counts.set(one, [one, many, 1]);
  }
  const parts: string[] = [];
  for (const [, [one, many, n]] of counts) parts.push(`${n} ${n === 1 ? one : many}`);
  return parts.join(', ');
}

/**
 * annotate: draw ink on the always-on-top overlay for the user (invisible in model screenshots).
 * Never sends input and never returns a screenshot, so the latest screenshot stays valid.
 */
async function toolAnnotate(run: ToolRun, args: Record<string, unknown>): Promise<ToolExecResult> {
  const parsed = parseInkRequest(args);
  if (!parsed.ok) return err(parsed.error);
  const ink = parsed.batch;
  const wipe = ink.clear || ink.replace;
  if (!ink.shapes.length && !wipe) {
    return err(
      'annotate requires at least one shape (circle, ellipse, rect, arrow, line, path, text or marker), or clear:true to erase all annotations.',
    );
  }
  const counts = describeInkBatch(ink);
  const clearOnly = !ink.shapes.length;
  const title = clearOnly
    ? 'Cleared on-screen annotations'
    : `${wipe ? 'Replaced annotations with' : 'Annotated the screen:'} ${shorten(counts, 42)}`;
  const detail = clearOnly ? 'removed any existing ink' : wipe ? `${counts} (replaces earlier marks)` : counts;

  if (run.mode === 'dry') {
    run.addStep({ type: 'plan', title, detail, status: 'planned' });
    return {
      text: `Dry run — nothing was drawn. Planned step: ${title} (${detail}). Continue planning, or finish with the plan.`,
    };
  }

  await run.checkpoint();
  let shot = run.getLastShot();
  if (ink.shapes.length && !shot) {
    // No screenshot yet: take one lazily so the ink still lines up with the real screen.
    try {
      shot = await run.helper.shot({ maxWidth: MAX_SHOT_WIDTH, quality: SHOT_QUALITY });
      run.setLastShot(shot);
      run.setLastUia(null);
    } catch {
      shot = null;
    }
    if (!shot) return err('No screenshot yet. Call look first so annotate knows where to place the ink.');
    await run.checkpoint();
  }

  let result: InkApplyResult;
  try {
    result = run.annotate(ink, shot);
  } catch (e) {
    if (isStopError(e)) throw e;
    const message = errorMessage(e);
    run.addStep({ type: 'error', title: 'annotate failed', detail: message, status: 'error' });
    return err(`Error: ${message}`);
  }
  run.addStep({ type: run.mode === 'guide' ? 'guide' : 'tool', title, detail, status: 'ok' });

  const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
  let what: string;
  if (clearOnly) {
    what =
      result.removed > 0
        ? `Cleared ${plural(result.removed, 'annotation', 'annotations')} from the user's screen.`
        : "There were no annotations on the user's screen to clear.";
  } else if (wipe) {
    what =
      `Drew ${plural(result.added, 'annotation', 'annotations')} over the user's screen` +
      `${result.removed > 0 ? ` (replacing ${result.removed} earlier)` : ''}.`;
  } else {
    what =
      `Drew ${plural(result.added, 'annotation', 'annotations')} over the user's screen` +
      `${result.removed > 0 ? ` (the oldest ${result.removed} were dropped)` : ''}.`;
  }
  const visible =
    result.total > 0 ? ` ${result.total} annotation${result.total === 1 ? ' is' : 's are'} now visible.` : '';
  const notes =
    `${visible} The ink floats above every app, blocks no clicks or typing, and never appears in your screenshots.` +
    ` It stays on screen until you clear or replace it, or until a new task starts.` +
    ` No screenshot was taken — coordinates for other tools still refer to the screenshot you already have.`;
  if (run.mode === 'guide') {
    return {
      text:
        `Guide mode — nothing was clicked or typed; the ink is drawn on the user's screen for them only. ${what}${notes}` +
        ` Tell the user in ONE short sentence what the marks show and what to do there, then stop and wait.`,
    };
  }
  return { text: `${what}${notes}` };
}

async function toolAsk(run: ToolRun, args: Record<string, unknown>): Promise<ToolExecResult> {
  const question = typeof args.question === 'string' ? args.question.trim() : '';
  if (!question) return err('ask requires a non-empty question.');
  const rawOpts = Array.isArray(args.options) ? args.options : [];
  const options = rawOpts
    .map((o) => String(o).trim())
    .filter(Boolean)
    .slice(0, 6)
    .map((o) => o.slice(0, 80));
  const answer = await run.askUser(question.slice(0, 500), options);
  return { text: `The user answered: ${answer}` };
}

type CanvasBox = { found: boolean; x: number; y: number; w: number; h: number };

async function findPaintCanvas(run: ToolRun): Promise<CanvasBox | null> {
  const canvasFn = run.helper.canvas;
  if (typeof canvasFn !== 'function') return null;
  for (let i = 0; i < 4; i++) {
    if (i > 0) await sleepAbortable(run, 180);
    if (run.isStopped()) throw new StopError();
    try {
      const c = await canvasFn.call(run.helper);
      if (c && c.found && c.w >= 120 && c.h >= 120) return c;
    } catch {
      /* retry */
    }
  }
  return null;
}

/**
 * paint: the model writes a picture script (shapes in 0..1 coordinates); code renders it to a
 * full-color BMP and pastes it into Paint. Opens Paint when its canvas is not found.
 */
async function toolPaint(run: ToolRun, args: Record<string, unknown>, opts: ExecuteToolOptions = {}): Promise<ToolExecResult> {
  const script: PaintScript = {
    background: args.background,
    gradient: args.gradient,
    shapes: Array.isArray(args.shapes) ? args.shapes : [],
  };
  const n = countPaintScriptShapes(script);
  if (!n) {
    return err(
      'paint requires shapes: a list like {"type":"rect","x":0,"y":0.75,"w":1,"h":0.25,"fill":"green"} or ' +
        '{"type":"circle","cx":0.5,"cy":0.4,"r":0.1,"fill":"red","stroke":"darkred"}. ' +
        'Allowed types: rect, ellipse, circle, polygon, stroke, line, arc. Coordinates are 0..1 of the canvas.',
    );
  }
  const target = normalizeTarget(args.target);
  const title = `Painted ${target ? shorten(target, 48) : 'a picture'} from a ${n}-shape script`;

  if (run.mode === 'dry') {
    run.addStep({ type: 'plan', title, detail: `${n} shapes rendered in code`, status: 'planned' });
    return {
      text: `Dry run — nothing was executed. Planned step: render a picture from ${n} shapes in code and paste it into Paint. Continue planning, or finish with the plan.`,
    };
  }
  if (run.mode === 'guide') {
    await run.checkpoint();
    const point = await resolveGuidePoint(run, { label: `Paint ${shorten(target || 'a picture', 30)}`, topCenter: true });
    run.highlight(point.physX, point.physY, point.label);
    run.addStep({ type: 'guide', title: `Highlighted ${shorten(point.label, 50)}`, status: 'ok' });
    return {
      text: 'Guide mode — nothing was executed. Tell the user in ONE short sentence to open Paint, then stop and wait.',
    };
  }

  if (typeof run.helper.clipboardImage !== 'function' || typeof run.helper.canvas !== 'function') {
    return err('paint is not available in this build: the desktop helper lacks the Paint canvas or clipboard image command. Use draw instead.');
  }
  await run.checkpoint();
  run.setActivity('Painting the picture in code…');
  let rect = await findPaintCanvas(run);
  if (!rect) {
    await run.checkpoint();
    try {
      await run.helper.open({ target: 'Paint' });
    } catch {
      /* canvas detection below reports the failure */
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (run.isStopped()) throw new StopError();
      try {
        if (/paint/i.test(fgKey(await run.helper.info()))) break;
      } catch {
        /* keep waiting */
      }
      await sleepAbortable(run, 40);
    }
    await sleepAbortable(run, 220);
    rect = await findPaintCanvas(run);
  }
  if (!rect) {
    return err('paint could not find a white canvas in Paint. Open Paint, make sure its window is in front, then try again.');
  }
  const ratio = Math.max(0.4, Math.min(2.5, rect.w / rect.h));
  let iw = Math.max(160, Math.min(1400, rect.w));
  let ih = Math.round(iw / ratio);
  if (ih > 1400) {
    ih = 1400;
    iw = Math.round(ih * ratio);
  }
  const bmp = buildScriptBmp(script, iw, ih);
  let tmp = '';
  run.markOwnInput();
  try {
    tmp = path.join(os.tmpdir(), `opensee-script-${process.pid}-${Date.now().toString(36)}.bmp`);
    writeFileSync(tmp, bmp);
    await run.helper.clipboardImage({ path: tmp });
    // Click the canvas so Paint has focus, then paste, accept any enlarge prompt, and deselect.
    await run.helper.click({
      x: Math.round(rect.x + rect.w / 2),
      y: Math.round(rect.y + rect.h / 2),
      button: 'left',
      clicks: 1,
    });
    await sleepAbortable(run, 60);
    await run.helper.key({ vks: [0x11, 0x56] });
    await sleepAbortable(run, 500);
    await run.helper.key({ vks: [0x0d] });
    await sleepAbortable(run, 120);
    await run.helper.key({ vks: [0x11, 0x44] });
    await sleepAbortable(run, 80);
  } catch (e) {
    if (isStopError(e)) throw e;
    run.addStep({ type: 'error', title: 'paint failed', detail: errorMessage(e), status: 'error' });
    return err(`Action failed (${title}): ${errorMessage(e)}`);
  } finally {
    run.markOwnInput();
    if (tmp) {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore */
      }
    }
  }
  if (run.isStopped()) return { text: 'Stopped.' };
  const detail = `${n} shapes, ${iw}×${ih} picture pasted into Paint`;
  const message = `Painted ${target ? `"${shorten(target, 60)}"` : 'the picture'} in Paint — a full-color picture rendered in code from ${n} shape${n === 1 ? '' : 's'} (${iw}×${ih}).`;
  if (opts.skipShot) {
    run.addStep({ type: 'tool', title, detail, status: 'ok' });
    return { text: `${message} (Done. No screenshot here — a later result in this same batch shows the screen.)` };
  }
  const result = await afterAction(run, message);
  run.addStep({ type: result.isError ? 'error' : 'tool', title, detail, status: result.isError ? 'error' : 'ok' });
  return result;
}

function toolFinish(run: ToolRun, args: Record<string, unknown>): ToolExecResult {
  const summary =
    typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim().slice(0, 1500) : 'Done.';
  const st = args.status === 'blocked' || args.status === 'failed' ? args.status : 'done';
  run.finish(summary, st);
  return { text: 'Task finished and the summary was shown to the user. Stop now — do not call any more tools.' };
}

/**
 * Fast first look: capture the screen (with UI tree) before the first model call so the model
 * can act on its very first turn instead of spending a whole round trip on look.
 */
export async function captureInitialScreen(run: ToolRun): Promise<ToolExecResult> {
  const { shot, info, uia } = await takeLook(run, true);
  return {
    text: `${sceneFacts(shot, info)}\n${uiSection(uia)}`,
    image: { data: shot.image, mime: shot.mime },
  };
}

/** Execute one tool call. Resolves with the text (and optional screenshot) returned to the model. */
export async function executeTool(
  run: ToolRun,
  rawName: string,
  rawArgs: unknown,
  opts: ExecuteToolOptions = {},
): Promise<ToolExecResult> {
  const name = stripToolPrefix(String(rawName || '').trim());
  const args: Record<string, unknown> =
    rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
  await run.checkpoint();
  try {
    switch (name) {
      case 'look':
        return await toolLook(run, args);
      case 'zoom':
        return await toolZoom(run, args);
      case 'click':
      case 'drag':
      case 'scroll':
      case 'type':
      case 'key':
      case 'draw':
      case 'open':
        return await runMutation(run, name, args, opts);
      case 'paint':
        return await toolPaint(run, args, opts);
      case 'annotate':
        return await toolAnnotate(run, args);
      case 'batch':
        return await toolBatch(run, args, opts);
      case 'wait':
        return await toolWait(run, args, opts);
      case 'ask':
        return await toolAsk(run, args);
      case 'finish':
        return toolFinish(run, args);
      default:
        return err(`Unknown tool "${rawName}". Available tools: ${TOOL_NAMES.join(', ')}.`);
    }
  } catch (e) {
    if (isStopError(e)) throw e;
    const message = errorMessage(e);
    run.addStep({ type: 'error', title: `${name} failed`, detail: message, status: 'error' });
    return err(`Error: ${message}`);
  }
}
