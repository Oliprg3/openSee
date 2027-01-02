// Agent cursor feedback overlay: a per-display, click-through, always-on-top transparent layer
// that draws a spotlight ring around the real cursor, click ripples, a small typing bubble,
// short on-screen labels and the ink annotations drawn by the annotate tool. Driven by helper
// events and ink scenes routed through the main process (physical px → local DIP coordinates).
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { CursorEvent } from '../shared/api';
import {
  INK_COLORS,
  INK_ON_COLORS,
  inkHalo,
  inkRing,
  type InkBounds,
  type InkColorName,
  type InkMarkerShape,
  type InkPayload,
  type InkPoint,
  type InkShape,
} from '../shared/ink';
import { cls } from './util';

interface TypingState {
  x: number;
  y: number;
  key: number;
  /** Short snippet of the text being typed (shown inside the bubble). */
  text?: string;
}

interface LabelState {
  id: number;
  x: number;
  y: number;
  text: string;
}

const MAX_LABELS = 4;

// Pixel-art pointer drawn as a grid: "o" outline, "p" pink fill, "h" highlight, "." empty.
const POINTER_ROWS = [
  'o...........',
  'oo..........',
  'ohpo........',
  'ohppo.......',
  'ohpppo......',
  'ohppppo.....',
  'ohpppppo....',
  'ohppppppo...',
  'ohpppppppo..',
  'ohppppppppo.',
  'ohppppooooo.',
  'ohppopppo...',
  'ohpo.opppo..',
  'ooo...oppo..',
  '.......oo...',
];
const POINTER_PX = 2;
const POINTER_FILL: Record<string, string> = { o: '#2a0d18', p: '#ff4f9a', h: '#ffb3d1' };

/** The agent pointer: a crisp pixel arrow with no background or ring. */
function PixelPointer() {
  const rects: ReactNode[] = [];
  POINTER_ROWS.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      const fill = POINTER_FILL[row[x]];
      if (!fill) continue;
      rects.push(<rect key={`${x}-${y}`} x={x * POINTER_PX} y={y * POINTER_PX} width={POINTER_PX} height={POINTER_PX} fill={fill} />);
    }
  });
  const width = Math.max(...POINTER_ROWS.map((r) => r.length)) * POINTER_PX;
  const height = POINTER_ROWS.length * POINTER_PX;
  return (
    <svg className="agentPointer" width={width} height={height} viewBox={`0 0 ${width} ${height}`} shapeRendering="crispEdges">
      {rects}
    </svg>
  );
}

// ---------------- ink annotations ----------------

const f2 = (v: number): number => Math.round(v * 100) / 100;
const inkColor = (c: InkColorName): string => INK_COLORS[c] ?? INK_COLORS.coral;
const inkOnColor = (c: InkColorName): string => INK_ON_COLORS[c] ?? INK_ON_COLORS.coral;

/** Closed ellipse through two half arcs (starts at the left edge). */
function ellipsePath(cx: number, cy: number, rx: number, ry: number): string {
  return (
    `M ${f2(cx - rx)} ${f2(cy)} ` +
    `A ${f2(rx)} ${f2(ry)} 0 1 0 ${f2(cx + rx)} ${f2(cy)} ` +
    `A ${f2(rx)} ${f2(ry)} 0 1 0 ${f2(cx - rx)} ${f2(cy)} Z`
  );
}

function roundedRectPath(x: number, y: number, w: number, h: number, radius: number): string {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  if (r <= 0.05) return `M ${f2(x)} ${f2(y)} H ${f2(x + w)} V ${f2(y + h)} H ${f2(x)} Z`;
  return (
    `M ${f2(x + r)} ${f2(y)} H ${f2(x + w - r)} A ${f2(r)} ${f2(r)} 0 0 1 ${f2(x + w)} ${f2(y + r)} ` +
    `V ${f2(y + h - r)} A ${f2(r)} ${f2(r)} 0 0 1 ${f2(x + w - r)} ${f2(y + h)} ` +
    `H ${f2(x + r)} A ${f2(r)} ${f2(r)} 0 0 1 ${f2(x)} ${f2(y + h - r)} ` +
    `V ${f2(y + r)} A ${f2(r)} ${f2(r)} 0 0 1 ${f2(x + r)} ${f2(y)} Z`
  );
}

/** Catmull-Rom spline through the points, emitted as cubic Béziers. */
function smoothPath(points: readonly InkPoint[], closed: boolean): string {
  const n = points.length;
  if (n === 0) return '';
  if (n === 1) return `M ${f2(points[0].x)} ${f2(points[0].y)}`;
  if (n === 2) return `M ${f2(points[0].x)} ${f2(points[0].y)} L ${f2(points[1].x)} ${f2(points[1].y)}`;
  const at = (i: number): InkPoint =>
    closed ? points[((i % n) + n) % n] : points[Math.max(0, Math.min(n - 1, i))];
  let d = `M ${f2(points[0].x)} ${f2(points[0].y)}`;
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const p0 = at(i - 1);
    const p1 = at(i);
    const p2 = at(i + 1);
    const p3 = at(i + 2);
    const c1x = p1.x + (p2.x - p0.x) / 6;
    const c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6;
    const c2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${f2(c1x)} ${f2(c1y)} ${f2(c2x)} ${f2(c2y)} ${f2(p2.x)} ${f2(p2.y)}`;
  }
  return closed ? `${d} Z` : d;
}

function arrowGeometry(s: Extract<InkShape, { kind: 'arrow' }>): { shaft: string; head: string } {
  const dx = s.x2 - s.x1;
  const dy = s.y2 - s.y1;
  const len = Math.hypot(dx, dy);
  if (len < 0.5) return { shaft: `M ${f2(s.x1)} ${f2(s.y1)} L ${f2(s.x2)} ${f2(s.y2)}`, head: '' };
  const ux = dx / len;
  const uy = dy / len;
  const headLen = Math.max(10, Math.min(18, len * 0.42));
  const half = Math.max(4.4, headLen * 0.4);
  const bx = s.x2 - ux * headLen;
  const by = s.y2 - uy * headLen;
  // Perpendicular to the arrow direction gives the two base corners of the head.
  const lx = bx - uy * half;
  const ly = by + ux * half;
  const rx = bx + uy * half;
  const ry = by - ux * half;
  // The shaft ends inside the head so no gap shows between shaft and triangle.
  const sx = s.x2 - ux * headLen * 0.7;
  const sy = s.y2 - uy * headLen * 0.7;
  return {
    shaft: `M ${f2(s.x1)} ${f2(s.y1)} L ${f2(sx)} ${f2(sy)}`,
    head: `M ${f2(s.x2)} ${f2(s.y2)} L ${f2(lx)} ${f2(ly)} L ${f2(rx)} ${f2(ry)} Z`,
  };
}

function shapeBox(s: InkShape): { x1: number; y1: number; x2: number; y2: number } {
  switch (s.kind) {
    case 'circle':
      return { x1: s.cx - s.rx, y1: s.cy - s.ry, x2: s.cx + s.rx, y2: s.cy + s.ry };
    case 'rect':
      return { x1: s.x, y1: s.y, x2: s.x + s.w, y2: s.y + s.h };
    case 'arrow':
    case 'line':
      return {
        x1: Math.min(s.x1, s.x2),
        y1: Math.min(s.y1, s.y2),
        x2: Math.max(s.x1, s.x2),
        y2: Math.max(s.y1, s.y2),
      };
    case 'path': {
      let x1 = Infinity;
      let y1 = Infinity;
      let x2 = -Infinity;
      let y2 = -Infinity;
      for (const p of s.points) {
        if (p.x < x1) x1 = p.x;
        if (p.y < y1) y1 = p.y;
        if (p.x > x2) x2 = p.x;
        if (p.y > y2) y2 = p.y;
      }
      return { x1, y1, x2, y2 };
    }
    default:
      return { x1: s.x, y1: s.y, x2: s.x, y2: s.y };
  }
}

function boxInView(box: { x1: number; y1: number; x2: number; y2: number }, b: InkBounds, pad = 28): boolean {
  return (
    box.x2 >= b.x - pad && box.x1 <= b.x + b.width + pad && box.y2 >= b.y - pad && box.y1 <= b.y + b.height + pad
  );
}

function pointInView(x: number, y: number, b: InkBounds): boolean {
  return x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height;
}

/** Point a caption chip attaches to (circle/rect top-left, arrow/line start, path first point). */
function strokeLabelAnchor(s: InkShape): InkPoint | null {
  switch (s.kind) {
    case 'circle':
      return { x: s.cx - s.rx, y: s.cy - s.ry };
    case 'rect':
      return { x: s.x, y: s.y };
    case 'arrow':
    case 'line':
      return { x: s.x1, y: s.y1 };
    case 'path':
      return s.points[0] ?? null;
    default:
      return null;
  }
}

/**
 * Caption chip placement in display-local px: floats above-right of its anchor, drops below the
 * anchor near the top edge, and flips to the left of the anchor when it would overflow the right edge.
 */
function placeChip(
  x: number,
  y: number,
  text: string,
  width: number,
): { left: number; top: number; transform: string } {
  const w = Math.max(1, width);
  const est = Math.min(Math.max(40, w - 16), 32 + Math.min(280, Math.max(1, text.length) * 7));
  const below = y < 46;
  let left = x + 8;
  let tx = '0';
  if (x + 8 + est > w - 8) {
    if (x - 8 - est >= 8) {
      left = x - 8;
      tx = '-100%';
    } else {
      left = Math.max(8, Math.min(w - 8 - est, x + 8));
    }
  }
  const top = below ? y + 8 : y - 8;
  return { left, top, transform: `translate(${tx}, ${below ? '0' : '-100%'})` };
}

function InkChip({
  text,
  color,
  x,
  y,
  bounds,
}: {
  text: string;
  color: InkColorName;
  x: number;
  y: number;
  bounds: InkBounds;
}) {
  const p = placeChip(x - bounds.x, y - bounds.y, text, bounds.width);
  const dot = inkColor(color);
  const dotStyle: CSSProperties = {
    background: dot,
    boxShadow: color === 'ink' ? '0 0 0 1.5px rgba(255, 255, 255, 0.78)' : `0 0 8px ${dot}88`,
  };
  return (
    <span className="inkChipPos" style={{ left: p.left, top: p.top, transform: p.transform }}>
      <span className="inkChip">
        <span className="inkChipDot" style={dotStyle} />
        <span className="inkChipText">{text}</span>
      </span>
    </span>
  );
}

function InkMarker({ shape, bounds }: { shape: InkMarkerShape; bounds: InkBounds }) {
  const style: CSSProperties = {
    background: inkColor(shape.color),
    color: inkOnColor(shape.color),
    boxShadow: `0 0 0 2.5px ${inkRing(shape.color)}, 0 6px 14px -4px rgba(0, 0, 0, 0.55)`,
  };
  return (
    <span className="inkMarkerPos" style={{ left: shape.x - bounds.x, top: shape.y - bounds.y }}>
      <span className="inkBadge" style={style}>
        {shape.n}
      </span>
    </span>
  );
}

/** Full-display SVG strokes + HTML caption chips / number badges for the ink scene. */
function InkLayer({ payload }: { payload: InkPayload | null }) {
  if (!payload || !payload.scene || !Array.isArray(payload.scene.shapes) || !payload.scene.shapes.length) return null;
  const { bounds, scene } = payload;
  if (!(bounds.width > 0) || !(bounds.height > 0)) return null;

  const strokes: ReactNode[] = [];
  const chips: ReactNode[] = [];
  const badges: ReactNode[] = [];

  for (const shape of scene.shapes) {
    // Captions and number badges are HTML so they can use crisp text; keep them on their own display.
    if (shape.kind === 'text') {
      if (pointInView(shape.x, shape.y, bounds)) {
        chips.push(
          <InkChip key={shape.id} text={shape.text} color={shape.color} x={shape.x} y={shape.y} bounds={bounds} />,
        );
      }
      continue;
    }
    if (shape.kind === 'marker') {
      if (pointInView(shape.x, shape.y, bounds)) {
        badges.push(<InkMarker key={shape.id} shape={shape} bounds={bounds} />);
      }
      continue;
    }

    const color = inkColor(shape.color);
    const halo = inkHalo(shape.color);
    const visible = boxInView(shapeBox(shape), bounds);
    if (visible) {
      if (shape.kind === 'arrow') {
        const g = arrowGeometry(shape);
        strokes.push(
          <g key={shape.id}>
            <path className="inkStroke inkHalo" d={g.shaft} pathLength={1} style={{ stroke: halo, strokeWidth: 9.4 }} />
            {g.head ? <path className="inkHead inkHeadHalo" d={g.head} style={{ fill: halo, stroke: halo }} /> : null}
            <path className="inkStroke inkMain" d={g.shaft} pathLength={1} style={{ stroke: color }} />
            {g.head ? <path className="inkHead inkHeadFill" d={g.head} style={{ fill: color, stroke: color }} /> : null}
          </g>,
        );
      } else {
        const d =
          shape.kind === 'circle'
            ? ellipsePath(shape.cx, shape.cy, shape.rx, shape.ry)
            : shape.kind === 'rect'
              ? roundedRectPath(shape.x, shape.y, shape.w, shape.h, shape.radius)
              : shape.kind === 'line'
                ? `M ${f2(shape.x1)} ${f2(shape.y1)} L ${f2(shape.x2)} ${f2(shape.y2)}`
                : smoothPath(shape.points, shape.closed);
        if (d) {
          strokes.push(
            <g key={shape.id}>
              <path className="inkStroke inkHalo" d={d} pathLength={1} style={{ stroke: halo, strokeWidth: 9.4 }} />
              <path className="inkStroke inkMain" d={d} pathLength={1} style={{ stroke: color }} />
            </g>,
          );
        }
      }
    }
    if (shape.label) {
      const a = strokeLabelAnchor(shape);
      if (a && pointInView(a.x, a.y, bounds)) {
        chips.push(<InkChip key={`l-${shape.id}`} text={shape.label} color={shape.color} x={a.x} y={a.y} bounds={bounds} />);
      }
    }
  }

  if (!strokes.length && !chips.length && !badges.length) return null;

  return (
    <div className="inkLayer" aria-hidden="true">
      <svg
        className="inkSvg"
        viewBox={`${bounds.x} ${bounds.y} ${bounds.width} ${bounds.height}`}
        focusable="false"
      >
        {strokes}
      </svg>
      {chips}
      {badges}
    </div>
  );
}

export function CursorApp() {
  const [pos, setPos] = useState({ x: -120, y: -120 });
  const [active, setActive] = useState(false);
  const [typing, setTyping] = useState<TypingState | null>(null);
  const [pressed, setPressed] = useState(false);
  const [labels, setLabels] = useState<LabelState[]>([]);
  const [ink, setInk] = useState<InkPayload | null>(null);

  const posRef = useRef(pos);
  posRef.current = pos;
  const rafRef = useRef<number | null>(null);
  const activeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const labelTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const labelSeq = useRef(0);

  // Ink scenes: the preload replays the latest payload, so this also catches ink drawn before mount.
  useEffect(() => {
    const off = window.openSee.onInk((payload) => {
      setInk(payload ?? null);
    });
    return () => {
      off();
    };
  }, []);

  useEffect(() => {
    const stopGlide = () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
    const showRing = (ms: number) => {
      setActive(true);
      if (activeTimer.current) clearTimeout(activeTimer.current);
      activeTimer.current = setTimeout(() => {
        activeTimer.current = null;
        setActive(false);
      }, ms);
    };
    const hideTypingLater = (ms: number) => {
      if (typingTimer.current) clearTimeout(typingTimer.current);
      typingTimer.current = setTimeout(() => {
        typingTimer.current = null;
        setTyping(null);
      }, ms);
    };
    const clearLabels = () => {
      for (const timer of labelTimers.current.values()) clearTimeout(timer);
      labelTimers.current.clear();
      setLabels([]);
    };

    const onEvent = (ev: CursorEvent | null | undefined) => {
      if (!ev) return;
      if (ev.kind === 'glide') {
        const fx = Number.isFinite(ev.fromX) ? Number(ev.fromX) : Number.isFinite(ev.toX) ? Number(ev.toX) : posRef.current.x;
        const fy = Number.isFinite(ev.fromY) ? Number(ev.fromY) : Number.isFinite(ev.toY) ? Number(ev.toY) : posRef.current.y;
        const tx = Number.isFinite(ev.toX) ? Number(ev.toX) : fx;
        const ty = Number.isFinite(ev.toY) ? Number(ev.toY) : fy;
        const dur = Math.max(0, Math.min(1500, Number(ev.durationMs) || 0));
        stopGlide();
        if (dur <= 16) {
          setPos({ x: tx, y: ty });
        } else {
          setPos({ x: fx, y: fy });
          const start = performance.now();
          const step = (now: number) => {
            const t = Math.min(1, (now - start) / dur);
            const inv = 1 - t;
            const ease = 1 - inv * inv * inv;
            setPos({ x: fx + (tx - fx) * ease, y: fy + (ty - fy) * ease });
            if (t < 1) {
              rafRef.current = requestAnimationFrame(step);
            } else {
              rafRef.current = null;
              setPos({ x: tx, y: ty });
            }
          };
          rafRef.current = requestAnimationFrame(step);
        }
        showRing(Math.max(620, dur + 520));
        return;
      }

      if (ev.kind === 'click') {
        const x = Number.isFinite(ev.x) ? Number(ev.x) : posRef.current.x;
        const y = Number.isFinite(ev.y) ? Number(ev.y) : posRef.current.y;
        stopGlide();
        setPos({ x, y });
        showRing(620);
        // Click feedback is the pointer itself pressing down, with no extra rings.
        setPressed(true);
        if (pressTimer.current) clearTimeout(pressTimer.current);
        pressTimer.current = setTimeout(() => {
          pressTimer.current = null;
          setPressed(false);
        }, 140);
        return;
      }

      if (ev.kind === 'typing') {
        const x = Number.isFinite(ev.x) ? Number(ev.x) : posRef.current.x;
        const y = Number.isFinite(ev.y) ? Number(ev.y) : posRef.current.y;
        const dur = Math.max(200, Math.min(8000, Number(ev.durationMs) || 800));
        const snippet = typeof ev.text === 'string' ? ev.text.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
        setPos({ x, y });
        showRing(dur + 500);
        setTyping({ x, y, key: Date.now(), ...(snippet ? { text: snippet } : {}) });
        hideTypingLater(dur + 180);
        return;
      }

      if (ev.kind === 'typed') {
        if (typingTimer.current) {
          clearTimeout(typingTimer.current);
          typingTimer.current = null;
        }
        setTyping(null);
        showRing(520);
        return;
      }

      if (ev.kind === 'label') {
        const x = Number.isFinite(ev.x) ? Number(ev.x) : posRef.current.x;
        const y = Number.isFinite(ev.y) ? Number(ev.y) : posRef.current.y;
        const text = typeof ev.text === 'string' ? ev.text.trim().slice(0, 80) : '';
        if (!text) return;
        const dur = Math.max(300, Math.min(4000, Number(ev.durationMs) || 1600));
        const id = ++labelSeq.current;
        setLabels((list) => [...list.slice(-(MAX_LABELS - 1)), { id, x, y, text }]);
        // A label that would be pushed out by newer ones still gets cleaned up on its own timer.
        const timer = setTimeout(() => {
          labelTimers.current.delete(id);
          setLabels((list) => list.filter((l) => l.id !== id));
        }, dur);
        labelTimers.current.set(id, timer);
      }
    };

    const off = window.openSee.onCursor(onEvent);
    return () => {
      off();
      stopGlide();
      if (activeTimer.current) clearTimeout(activeTimer.current);
      if (typingTimer.current) clearTimeout(typingTimer.current);
      if (pressTimer.current) clearTimeout(pressTimer.current);
      clearLabels();
    };
  }, []);

  return (
    <div className="cursorRoot" aria-hidden="true">
      <InkLayer payload={ink} />

      <div
        className={cls('agentCursor', active && 'on', pressed && 'pressed')}
        style={{ transform: `translate3d(${pos.x}px, ${pos.y}px, 0)` }}
      >
        <PixelPointer />
      </div>

      {labels.map((l) => (
        <span
          key={l.id}
          className="agentLabel"
          style={{ transform: `translate3d(${l.x}px, ${l.y}px, 0)` }}
        >
          {l.text}
        </span>
      ))}

      {typing ? (
        <span
          key={typing.key}
          className="agentTyping"
          style={{ transform: `translate3d(${typing.x + 18}px, ${typing.y + 24}px, 0)` }}
        >
          <span className={cls('agentTypingBubble', typing.text && 'hasText')}>
            {typing.text ? <span className="agentTypingText">{typing.text}</span> : null}
            <span className="agentTypingDots">
              <i />
              <i />
              <i />
            </span>
          </span>
        </span>
      ) : null}
    </div>
  );
}
