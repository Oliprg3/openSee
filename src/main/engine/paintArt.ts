// Full-color picture renderer for the Paint fast path.
// Pure software rasterizer: draws filled, outlined, colored scenes into a 24-bit BMP.
// No Electron imports. The BMP is copied to the clipboard and pasted into Paint.
import type { PaintSceneName } from './paint';

type C = [number, number, number];
type Pt = [number, number];

function hex(s: string): C {
  const h = s.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function mix(a: C, b: C, t: number): C {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

class Raster {
  readonly w: number;
  readonly h: number;
  private readonly ss = 2;
  private readonly sw: number;
  private readonly sh: number;
  private readonly px: Uint8ClampedArray;

  constructor(w: number, h: number) {
    this.w = w;
    this.h = h;
    this.sw = w * this.ss;
    this.sh = h * this.ss;
    this.px = new Uint8ClampedArray(this.sw * this.sh * 4);
    // Start with a white sheet.
    this.px.fill(255);
  }

  private blend(idx: number, c: C, a: number): void {
    if (a >= 1) {
      this.px[idx] = c[0];
      this.px[idx + 1] = c[1];
      this.px[idx + 2] = c[2];
      this.px[idx + 3] = 255;
      return;
    }
    const inv = 1 - a;
    this.px[idx] = c[0] * a + this.px[idx] * inv;
    this.px[idx + 1] = c[1] * a + this.px[idx + 1] * inv;
    this.px[idx + 2] = c[2] * a + this.px[idx + 2] * inv;
    this.px[idx + 3] = 255;
  }

  /** Even-odd scanline fill. Points are in supersampled pixel space. */
  private fillPolyPx(P: Pt[], c: C, alpha: number): void {
    if (P.length < 3) return;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of P) {
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
    const y0 = Math.max(0, Math.floor(minY));
    const y1 = Math.min(this.sh - 1, Math.ceil(maxY));
    const xs: number[] = [];
    for (let y = y0; y <= y1; y++) {
      xs.length = 0;
      const sy = y + 0.5;
      for (let i = 0; i < P.length; i++) {
        const a = P[i];
        const b = P[(i + 1) % P.length];
        if ((a[1] <= sy && b[1] > sy) || (b[1] <= sy && a[1] > sy)) {
          xs.push(a[0] + ((sy - a[1]) / (b[1] - a[1])) * (b[0] - a[0]));
        }
      }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const xa = Math.max(0, Math.ceil(xs[k] - 0.5));
        const xb = Math.min(this.sw - 1, Math.floor(xs[k + 1] - 0.5));
        for (let x = xa; x <= xb; x++) {
          this.blend((y * this.sw + x) * 4, c, alpha);
        }
      }
    }
  }

  fillPoly(pts: Pt[], color: string | C, alpha = 1): void {
    const c = typeof color === 'string' ? hex(color) : color;
    this.fillPolyPx(
      pts.map((p) => [p[0] * this.sw, p[1] * this.sh] as Pt),
      c,
      alpha,
    );
  }

  fillRect(x0: number, y0: number, x1: number, y1: number, color: string | C, alpha = 1): void {
    this.fillPoly(
      [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
      ],
      color,
      alpha,
    );
  }

  private circlePts(cx: number, cy: number, rx: number, ry: number, n = 48): Pt[] {
    const pts: Pt[] = [];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
    }
    return pts;
  }

  ellipse(cx: number, cy: number, rx: number, ry: number, color: string | C, alpha = 1): void {
    this.fillPoly(this.circlePts(cx, cy, rx, ry), color, alpha);
  }

  /** True circle in unit space (corrects for the 4:3 aspect). */
  circle(cx: number, cy: number, r: number, color: string | C, alpha = 1): void {
    this.ellipse(cx, cy, r, (r * this.w) / this.h, color, alpha);
  }

  /** Fill a vertical gradient band. */
  gradient(x0: number, y0: number, x1: number, y1: number, top: string | C, bottom: string | C): void {
    const a = typeof top === 'string' ? hex(top) : top;
    const b = typeof bottom === 'string' ? hex(bottom) : bottom;
    const n = 48;
    for (let i = 0; i < n; i++) {
      const t0 = i / n;
      const t1 = (i + 1) / n;
      const c = mix(a, b, (t0 + t1) / 2);
      this.fillRect(x0, y0 + (y1 - y0) * t0, x1, y0 + (y1 - y0) * t1, c);
    }
  }

  /** Thick stroke through points. `t` is the line width as a fraction of the short side. */
  stroke(pts: Pt[], color: string | C, t: number, closed = false, alpha = 1): void {
    if (pts.length < 2) return;
    const c = typeof color === 'string' ? hex(color) : color;
    const r = Math.max(0.7, (t * Math.min(this.sw, this.sh)) / 2);
    const list: Pt[] = closed ? [...pts, pts[0]] : pts;
    for (let i = 1; i < list.length; i++) {
      const a: Pt = [list[i - 1][0] * this.sw, list[i - 1][1] * this.sh];
      const b: Pt = [list[i][0] * this.sw, list[i][1] * this.sh];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (len < 1e-6) continue;
      const nx = (-dy / len) * r;
      const ny = (dx / len) * r;
      this.fillPolyPx(
        [
          [a[0] + nx, a[1] + ny],
          [b[0] + nx, b[1] + ny],
          [b[0] - nx, b[1] - ny],
          [a[0] - nx, a[1] - ny],
        ],
        c,
        alpha,
      );
    }
    // Round joints and caps.
    const joints: Pt[] = closed ? list.slice(0, -1) : list;
    for (const p of joints) {
      const cx = p[0] * this.sw;
      const cy = p[1] * this.sh;
      const disc: Pt[] = [];
      for (let k = 0; k < 16; k++) {
        const a = (k / 16) * Math.PI * 2;
        disc.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
      }
      this.fillPolyPx(disc, c, alpha);
    }
  }

  line(x1: number, y1: number, x2: number, y2: number, color: string | C, t: number, alpha = 1): void {
    this.stroke(
      [
        [x1, y1],
        [x2, y2],
      ],
      color,
      t,
      false,
      alpha,
    );
  }

  arc(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    from: number,
    to: number,
    color: string | C,
    t: number,
    steps = 40,
  ): void {
    const pts: Pt[] = [];
    for (let i = 0; i <= steps; i++) {
      const a = from + ((to - from) * i) / steps;
      pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
    }
    this.stroke(pts, color, t);
  }

  strokeEllipse(cx: number, cy: number, rx: number, ry: number, color: string | C, t: number): void {
    this.stroke(this.circlePts(cx, cy, rx, ry, 64), color, t, true);
  }

  /** Box with a thick outline. */
  box(x0: number, y0: number, x1: number, y1: number, fill: string, lineC: string, t: number): void {
    this.fillRect(x0, y0, x1, y1, fill);
    this.stroke(
      [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
      ],
      lineC,
      t,
      true,
    );
  }

  /** Downsample supersampled RGBA to final RGB. */
  toRgb(): Uint8Array {
    const out = new Uint8Array(this.w * this.h * 3);
    const n = this.ss * this.ss;
    for (let y = 0; y < this.h; y++) {
      for (let x = 0; x < this.w; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        for (let sy = 0; sy < this.ss; sy++) {
          for (let sx = 0; sx < this.ss; sx++) {
            const idx = ((y * this.ss + sy) * this.sw + (x * this.ss + sx)) * 4;
            r += this.px[idx];
            g += this.px[idx + 1];
            b += this.px[idx + 2];
          }
        }
        const o = (y * this.w + x) * 3;
        out[o] = Math.round(r / n);
        out[o + 1] = Math.round(g / n);
        out[o + 2] = Math.round(b / n);
      }
    }
    return out;
  }
}

function rays(r: Raster, cx: number, cy: number, r1: number, r2: number, n: number, color: string, t: number): void {
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    r.line(cx + r1 * Math.cos(a), cy + r1 * Math.sin(a), cx + r2 * Math.cos(a), cy + r2 * Math.sin(a), color, t);
  }
}

function cloud(r: Raster, cx: number, cy: number, s: number): void {
  r.circle(cx - s * 0.05, cy + s * 0.02, s * 0.09, '#ffffff');
  r.circle(cx + s * 0.05, cy + s * 0.02, s * 0.11, '#ffffff');
  r.circle(cx - s * 0.13, cy + s * 0.05, s * 0.06, '#ffffff');
  r.circle(cx + s * 0.14, cy + s * 0.05, s * 0.07, '#ffffff');
  r.fillRect(cx - s * 0.16, cy + s * 0.03, cx + s * 0.18, cy + s * 0.1, '#ffffff');
}

function starPts(cx: number, cy: number, outer: number, inner: number, n = 5, rot = -Math.PI / 2): Pt[] {
  const pts: Pt[] = [];
  for (let i = 0; i < n * 2; i++) {
    const a = rot + (i * Math.PI) / n;
    const rad = i % 2 === 0 ? outer : inner;
    pts.push([cx + rad * Math.cos(a), cy + rad * Math.sin(a)]);
  }
  return pts;
}

function heartPts(cx: number, cy: number, scale: number): Pt[] {
  const pts: Pt[] = [];
  for (let i = 0; i < 64; i++) {
    const t = (i / 64) * Math.PI * 2;
    const x = 16 * Math.pow(Math.sin(t), 3);
    const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
    pts.push([cx + (x / 17) * scale, cy - (y / 17) * scale]);
  }
  return pts;
}

function drawScene(r: Raster, scene: PaintSceneName): void {
  switch (scene) {
    case 'house': {
      r.gradient(0, 0, 1, 0.8, '#7ec8ff', '#e9f7ff');
      r.fillRect(0, 0.78, 1, 1, '#6cc24a');
      r.fillRect(0, 0.78, 1, 0.81, '#57a83a');
      // Sun
      rays(r, 0.14, 0.15, 0.08, 0.108, 8, '#f6b73c', 0.012);
      r.circle(0.14, 0.15, 0.068, '#ffe066');
      r.strokeEllipse(0.14, 0.15, 0.068, 0.068 * (r.w / r.h), '#f2a900', 0.01);
      // Path
      r.fillPoly(
        [
          [0.45, 0.8],
          [0.55, 0.8],
          [0.66, 1],
          [0.34, 1],
        ],
        '#c9c2b6',
      );
      // Walls, roof, chimney
      r.box(0.32, 0.47, 0.68, 0.8, '#f6e2b3', '#7a5a3a', 0.014);
      r.fillPoly(
        [
          [0.5, 0.2],
          [0.18, 0.48],
          [0.82, 0.48],
        ],
        '#d9534f',
      );
      r.stroke(
        [
          [0.18, 0.48],
          [0.5, 0.2],
          [0.82, 0.48],
        ],
        '#8f2f2c',
        0.014,
      );
      r.line(0.18, 0.48, 0.82, 0.48, '#8f2f2c', 0.014);
      r.box(0.63, 0.24, 0.7, 0.42, '#b35c44', '#7a3b2c', 0.01);
      r.circle(0.665, 0.18, 0.022, '#d9d9d9', 0.95);
      r.circle(0.7, 0.11, 0.03, '#d9d9d9', 0.8);
      // Door
      r.box(0.45, 0.63, 0.55, 0.8, '#8a5a33', '#5c3a1e', 0.012);
      r.circle(0.53, 0.72, 0.011, '#ffd23f');
      // Windows
      for (const x of [0.36, 0.56]) {
        r.box(x, 0.54, x + 0.08, 0.63, '#bfe6ff', '#7a5a3a', 0.01);
        r.line(x + 0.04, 0.54, x + 0.04, 0.63, '#7a5a3a', 0.007);
        r.line(x, 0.585, x + 0.08, 0.585, '#7a5a3a', 0.007);
      }
      // Bushes
      r.circle(0.27, 0.78, 0.05, '#2f9e44');
      r.circle(0.24, 0.8, 0.04, '#40c057');
      r.circle(0.74, 0.78, 0.055, '#2f9e44');
      r.circle(0.77, 0.8, 0.04, '#40c057');
      break;
    }
    case 'tree': {
      r.gradient(0, 0, 1, 0.85, '#7ec8ff', '#e9f7ff');
      r.fillRect(0, 0.84, 1, 1, '#6cc24a');
      cloud(r, 0.18, 0.2, 0.8);
      cloud(r, 0.82, 0.14, 0.6);
      // Trunk
      r.fillPoly(
        [
          [0.45, 0.5],
          [0.55, 0.5],
          [0.57, 0.86],
          [0.43, 0.86],
        ],
        '#8b5a2b',
      );
      r.stroke(
        [
          [0.45, 0.5],
          [0.43, 0.86],
          [0.57, 0.86],
          [0.55, 0.5],
        ],
        '#6b4220',
        0.012,
      );
      // Canopy
      r.circle(0.5, 0.38, 0.25, '#2f9e44');
      r.circle(0.34, 0.44, 0.15, '#40c057');
      r.circle(0.65, 0.43, 0.16, '#40c057');
      r.circle(0.5, 0.27, 0.16, '#51cf66');
      r.circle(0.43, 0.33, 0.09, '#69db7c');
      // Apples
      for (const [x, y] of [
        [0.4, 0.34],
        [0.58, 0.3],
        [0.48, 0.47],
        [0.66, 0.47],
        [0.32, 0.47],
      ] as Pt[]) {
        r.circle(x, y, 0.022, '#e03131');
        r.circle(x - 0.007, y - 0.007, 0.006, '#ff8787');
      }
      break;
    }
    case 'flower': {
      r.gradient(0, 0, 1, 0.82, '#e7f5ff', '#ffffff');
      r.fillRect(0, 0.82, 1, 1, '#69db7c');
      r.fillRect(0, 0.82, 1, 0.85, '#51cf66');
      // Stem and leaves
      r.stroke(
        [
          [0.5, 0.84],
          [0.49, 0.66],
          [0.5, 0.46],
        ],
        '#2b8a3e',
        0.022,
      );
      r.fillPoly(
        [
          [0.49, 0.68],
          [0.34, 0.6],
          [0.36, 0.73],
        ],
        '#40c057',
      );
      r.stroke(
        [
          [0.49, 0.68],
          [0.34, 0.6],
          [0.36, 0.73],
        ],
        '#2b8a3e',
        0.008,
        true,
      );
      r.fillPoly(
        [
          [0.5, 0.62],
          [0.66, 0.54],
          [0.64, 0.67],
        ],
        '#40c057',
      );
      r.stroke(
        [
          [0.5, 0.62],
          [0.66, 0.54],
          [0.64, 0.67],
        ],
        '#2b8a3e',
        0.008,
        true,
      );
      // Petals
      for (let i = 0; i < 7; i++) {
        const a = (i / 7) * Math.PI * 2 - Math.PI / 2;
        const px = 0.5 + 0.115 * Math.cos(a);
        const py = 0.31 + 0.115 * Math.sin(a) * 0.9;
        r.circle(px, py, 0.068, '#f06595');
        r.circle(px, py, 0.05, '#ff8fab');
      }
      r.circle(0.5, 0.31, 0.062, '#ffd43b');
      r.circle(0.5, 0.31, 0.035, '#fab005');
      break;
    }
    case 'cat': {
      r.gradient(0, 0, 1, 1, '#fff4e6', '#ffe8cc');
      r.fillRect(0, 0.88, 1, 1, '#ffd8a8');
      // Tail
      r.stroke(
        [
          [0.68, 0.82],
          [0.82, 0.8],
          [0.9, 0.68],
          [0.86, 0.58],
        ],
        '#f59f4b',
        0.055,
      );
      r.stroke(
        [
          [0.68, 0.82],
          [0.82, 0.8],
          [0.9, 0.68],
          [0.86, 0.58],
        ],
        '#b86b2b',
        0.008,
      );
      // Body
      r.ellipse(0.5, 0.74, 0.23, 0.155, '#f59f4b');
      r.ellipse(0.5, 0.78, 0.13, 0.085, '#ffd8a8');
      r.strokeEllipse(0.5, 0.74, 0.23, 0.155, '#b86b2b', 0.012);
      // Paws
      r.ellipse(0.4, 0.87, 0.055, 0.032, '#f59f4b');
      r.ellipse(0.6, 0.87, 0.055, 0.032, '#f59f4b');
      // Ears
      for (const [x, tip] of [
        [0.32, 0.24],
        [0.68, 0.24],
      ] as Array<[number, number]>) {
        const inner = x < 0.5 ? 1 : -1;
        const pts: Pt[] = [
          [x - 0.005 * inner * -1, 0.34],
          [x + inner * 0.03, tip],
          [x + inner * 0.13, 0.3],
        ];
        r.fillPoly(pts, '#f59f4b');
        r.stroke(pts, '#b86b2b', 0.012, true);
        r.fillPoly(
          [
            [x + inner * 0.03, 0.36],
            [x + inner * 0.045, tip + 0.05],
            [x + inner * 0.09, 0.34],
          ],
          '#ffc9c9',
        );
      }
      // Head
      r.ellipse(0.5, 0.42, 0.2, 0.15, '#f59f4b');
      r.strokeEllipse(0.5, 0.42, 0.2, 0.15, '#b86b2b', 0.012);
      // Muzzle
      r.ellipse(0.5, 0.49, 0.085, 0.06, '#fff4e6');
      // Eyes
      for (const x of [0.43, 0.57]) {
        r.ellipse(x, 0.4, 0.035, 0.045, '#2b8a3e');
        r.ellipse(x, 0.4, 0.016, 0.036, '#212529');
        r.circle(x - 0.01, 0.385, 0.008, '#ffffff');
      }
      // Nose and mouth
      r.fillPoly(
        [
          [0.5, 0.47],
          [0.47, 0.455],
          [0.53, 0.455],
        ],
        '#f06595',
      );
      r.line(0.5, 0.475, 0.47, 0.51, '#5c3a1e', 0.008);
      r.line(0.5, 0.475, 0.53, 0.51, '#5c3a1e', 0.008);
      // Whiskers
      for (const side of [-1, 1]) {
        const bx = 0.5 + side * 0.16;
        r.line(bx, 0.46, bx + side * 0.16, 0.43, '#5c3a1e', 0.007);
        r.line(bx, 0.49, bx + side * 0.16, 0.5, '#5c3a1e', 0.007);
      }
      break;
    }
    case 'smiley': {
      r.gradient(0, 0, 1, 1, '#fffbe6', '#fff3bf');
      r.circle(0.5, 0.5, 0.31, '#e6a700');
      r.circle(0.5, 0.5, 0.295, '#ffd43b');
      r.circle(0.5, 0.5, 0.275, '#ffe066');
      r.strokeEllipse(0.5, 0.5, 0.31, 0.31 * (r.w / r.h), '#e6a700', 0.02);
      // Eyes
      for (const x of [0.39, 0.61]) {
        r.ellipse(x, 0.41, 0.036, 0.052, '#343a40');
        r.circle(x - 0.011, 0.39, 0.011, '#ffffff');
      }
      // Cheeks
      r.circle(0.31, 0.52, 0.045, '#ff8787', 0.6);
      r.circle(0.69, 0.52, 0.045, '#ff8787', 0.6);
      // Smile
      r.arc(0.5, 0.5, 0.18, 0.2, Math.PI * 0.14, Math.PI * 0.86, '#343a40', 0.024, 30);
      break;
    }
    case 'star': {
      r.gradient(0, 0, 1, 1, '#1b2a5e', '#3b5bdb');
      // Night stars
      for (const [x, y, s] of [
        [0.12, 0.14, 0.008],
        [0.26, 0.08, 0.006],
        [0.82, 0.12, 0.008],
        [0.9, 0.3, 0.006],
        [0.1, 0.42, 0.006],
        [0.74, 0.82, 0.007],
        [0.2, 0.82, 0.005],
        [0.86, 0.62, 0.006],
      ] as Array<[number, number, number]>) {
        r.circle(x, y, s, '#fff3bf');
      }
      r.fillPoly(starPts(0.5, 0.52, 0.34, 0.15), '#ffd43b');
      r.stroke(starPts(0.5, 0.52, 0.34, 0.15), '#ffa94d', 0.016, true);
      r.fillPoly(starPts(0.5, 0.52, 0.2, 0.09), '#ffe066', 0.55);
      r.fillPoly(starPts(0.2, 0.7, 0.08, 0.036), '#ffe066');
      r.fillPoly(starPts(0.8, 0.24, 0.06, 0.027), '#ffe066');
      break;
    }
    case 'heart': {
      r.gradient(0, 0, 1, 1, '#ffeef2', '#fff7fa');
      r.fillPoly(heartPts(0.5, 0.48, 0.33), '#e63946');
      r.stroke(heartPts(0.5, 0.48, 0.33), '#a4161a', 0.016, true);
      r.ellipse(0.39, 0.35, 0.055, 0.04, '#ffffff', 0.35);
      r.fillPoly(heartPts(0.76, 0.76, 0.13), '#ff8fa3');
      r.stroke(heartPts(0.76, 0.76, 0.13), '#d6336c', 0.01, true);
      r.fillPoly(heartPts(0.2, 0.76, 0.09), '#ffc9d4');
      r.stroke(heartPts(0.2, 0.76, 0.09), '#f06595', 0.008, true);
      break;
    }
    case 'car': {
      r.gradient(0, 0, 1, 0.78, '#8fd3ff', '#eaf7ff');
      r.fillRect(0, 0.78, 1, 1, '#6c757d');
      r.fillRect(0, 0.78, 1, 0.8, '#adb5bd');
      for (let x = 0.04; x < 0.98; x += 0.16) {
        r.fillRect(x, 0.885, x + 0.08, 0.9, '#ffffff');
      }
      // Cabin
      r.fillPoly(
        [
          [0.31, 0.56],
          [0.39, 0.37],
          [0.63, 0.37],
          [0.74, 0.56],
        ],
        '#e03131',
      );
      r.stroke(
        [
          [0.31, 0.56],
          [0.39, 0.37],
          [0.63, 0.37],
          [0.74, 0.56],
        ],
        '#9b1c1c',
        0.014,
      );
      // Windows
      r.fillPoly(
        [
          [0.36, 0.54],
          [0.42, 0.41],
          [0.49, 0.41],
          [0.49, 0.54],
        ],
        '#a5d8ff',
      );
      r.fillPoly(
        [
          [0.52, 0.54],
          [0.52, 0.41],
          [0.6, 0.41],
          [0.68, 0.54],
        ],
        '#a5d8ff',
      );
      r.stroke(
        [
          [0.36, 0.54],
          [0.42, 0.41],
          [0.49, 0.41],
          [0.49, 0.54],
        ],
        '#1971c2',
        0.007,
        true,
      );
      r.stroke(
        [
          [0.52, 0.54],
          [0.52, 0.41],
          [0.6, 0.41],
          [0.68, 0.54],
        ],
        '#1971c2',
        0.007,
        true,
      );
      // Body
      r.fillPoly(
        [
          [0.12, 0.55],
          [0.88, 0.55],
          [0.88, 0.73],
          [0.12, 0.73],
        ],
        '#e03131',
      );
      r.stroke(
        [
          [0.12, 0.55],
          [0.88, 0.55],
          [0.88, 0.73],
          [0.12, 0.73],
        ],
        '#9b1c1c',
        0.014,
        true,
      );
      r.line(0.3, 0.62, 0.7, 0.62, '#9b1c1c', 0.009);
      r.fillRect(0.15, 0.6, 0.28, 0.63, '#ffd43b');
      r.fillRect(0.1, 0.63, 0.14, 0.68, '#ffe066');
      // Wheels
      for (const x of [0.29, 0.71]) {
        r.circle(x, 0.73, 0.085, '#212529');
        r.circle(x, 0.73, 0.045, '#ced4da');
        r.circle(x, 0.73, 0.018, '#495057');
      }
      break;
    }
    case 'boat': {
      r.gradient(0, 0, 1, 0.62, '#8fd3ff', '#eaf7ff');
      r.circle(0.8, 0.17, 0.07, '#ffe066');
      r.strokeEllipse(0.8, 0.17, 0.07, 0.07 * (r.w / r.h), '#f2a900', 0.01);
      cloud(r, 0.24, 0.18, 0.7);
      // Sea
      r.gradient(0, 0.6, 1, 1, '#339af0', '#1864ab');
      for (let i = 0; i < 3; i++) {
        const y = 0.67 + i * 0.09;
        const pts: Pt[] = [];
        for (let k = 0; k <= 30; k++) pts.push([0.04 + (k / 30) * 0.92, y + Math.sin(k * 0.9 + i) * 0.018]);
        r.stroke(pts, '#a5d8ff', 0.012, false, 0.8);
      }
      // Hull
      r.fillPoly(
        [
          [0.22, 0.68],
          [0.78, 0.68],
          [0.68, 0.84],
          [0.32, 0.84],
        ],
        '#a0522d',
      );
      r.stroke(
        [
          [0.22, 0.68],
          [0.78, 0.68],
          [0.68, 0.84],
          [0.32, 0.84],
        ],
        '#6b3a1e',
        0.014,
        true,
      );
      r.line(0.24, 0.74, 0.76, 0.74, '#d9a066', 0.01);
      // Mast and sails
      r.line(0.5, 0.68, 0.5, 0.18, '#5c3a1e', 0.018);
      r.fillPoly(
        [
          [0.53, 0.23],
          [0.53, 0.63],
          [0.78, 0.63],
        ],
        '#ffffff',
      );
      r.stroke(
        [
          [0.53, 0.23],
          [0.53, 0.63],
          [0.78, 0.63],
        ],
        '#868e96',
        0.01,
        true,
      );
      r.fillPoly(
        [
          [0.47, 0.3],
          [0.47, 0.63],
          [0.28, 0.63],
        ],
        '#ffd43b',
      );
      r.stroke(
        [
          [0.47, 0.3],
          [0.47, 0.63],
          [0.28, 0.63],
        ],
        '#e6a700',
        0.01,
        true,
      );
      // Flag
      r.fillPoly(
        [
          [0.5, 0.18],
          [0.6, 0.21],
          [0.5, 0.24],
        ],
        '#e03131',
      );
      break;
    }
    case 'rainbow': {
      r.gradient(0, 0, 1, 1, '#8fd3ff', '#eaf7ff');
      cloud(r, 0.16, 0.72, 1.0);
      cloud(r, 0.84, 0.72, 1.0);
      const bands = ['#e03131', '#f76707', '#ffd43b', '#2f9e44', '#1971c2', '#7048e8'];
      for (let i = 0; i < bands.length; i++) {
        const rad = 0.42 - i * 0.048;
        r.arc(0.5, 0.8, rad, rad * 1.15, Math.PI, Math.PI * 2, bands[i], 0.05, 45);
      }
      r.circle(0.14, 0.76, 0.06, '#ffffff');
      r.circle(0.86, 0.76, 0.06, '#ffffff');
      break;
    }
    case 'sun': {
      r.gradient(0, 0, 1, 1, '#4dabf7', '#d0ebff');
      cloud(r, 0.14, 0.78, 0.8);
      cloud(r, 0.86, 0.22, 0.6);
      rays(r, 0.5, 0.48, 0.26, 0.4, 12, '#fab005', 0.032);
      r.circle(0.5, 0.48, 0.2, '#ffd43b');
      r.circle(0.5, 0.48, 0.175, '#ffe066');
      r.strokeEllipse(0.5, 0.48, 0.2, 0.2 * (r.w / r.h), '#f2a900', 0.015);
      r.circle(0.44, 0.42, 0.04, '#fff3bf', 0.8);
      break;
    }
    case 'mountain': {
      r.gradient(0, 0, 1, 0.78, '#8fd3ff', '#eaf7ff');
      r.circle(0.82, 0.17, 0.07, '#ffe066');
      cloud(r, 0.2, 0.18, 0.7);
      // Back mountain
      r.fillPoly(
        [
          [0.52, 0.74],
          [0.74, 0.32],
          [0.96, 0.74],
        ],
        '#748ffc',
      );
      r.fillPoly(
        [
          [0.7, 0.39],
          [0.74, 0.32],
          [0.79, 0.4],
          [0.75, 0.38],
          [0.72, 0.44],
        ],
        '#ffffff',
      );
      // Front mountain
      r.fillPoly(
        [
          [0.04, 0.78],
          [0.36, 0.2],
          [0.68, 0.78],
        ],
        '#5c7cfa',
      );
      r.fillPoly(
        [
          [0.29, 0.34],
          [0.36, 0.2],
          [0.44, 0.35],
          [0.39, 0.32],
          [0.35, 0.39],
          [0.32, 0.33],
        ],
        '#ffffff',
      );
      // Ground and pines
      r.fillRect(0, 0.75, 1, 1, '#69db7c');
      r.fillRect(0, 0.75, 1, 0.78, '#51cf66');
      for (const [x, s] of [
        [0.16, 0.08],
        [0.24, 0.06],
        [0.78, 0.07],
        [0.86, 0.055],
      ] as Pt[]) {
        r.fillPoly(
          [
            [x, 0.66],
            [x - s * 0.6, 0.8],
            [x + s * 0.6, 0.8],
          ],
          '#2b8a3e',
        );
        r.fillRect(x - 0.008, 0.8, x + 0.008, 0.85, '#6b4220');
      }
      break;
    }
    case 'butterfly': {
      r.gradient(0, 0, 1, 1, '#fff0f6', '#f3f0ff');
      // Upper wings
      for (const side of [-1, 1]) {
        r.ellipse(0.5 + side * 0.15, 0.36, 0.15, 0.14, '#b197fc');
        r.strokeEllipse(0.5 + side * 0.15, 0.36, 0.15, 0.14, '#7048e8', 0.014);
        r.ellipse(0.5 + side * 0.13, 0.62, 0.11, 0.11, '#f783ac');
        r.strokeEllipse(0.5 + side * 0.13, 0.62, 0.11, 0.11, '#c2255c', 0.014);
        r.circle(0.5 + side * 0.17, 0.34, 0.045, '#ffd43b');
        r.circle(0.5 + side * 0.15, 0.63, 0.035, '#ffe066');
      }
      // Body
      r.ellipse(0.5, 0.5, 0.03, 0.14, '#343a40');
      r.circle(0.5, 0.36, 0.032, '#343a40');
      // Antennae
      r.stroke(
        [
          [0.49, 0.34],
          [0.43, 0.24],
          [0.4, 0.2],
        ],
        '#343a40',
        0.01,
      );
      r.stroke(
        [
          [0.51, 0.34],
          [0.57, 0.24],
          [0.6, 0.2],
        ],
        '#343a40',
        0.01,
      );
      r.circle(0.4, 0.2, 0.012, '#343a40');
      r.circle(0.6, 0.2, 0.012, '#343a40');
      break;
    }
    case 'fish': {
      r.gradient(0, 0, 1, 1, '#4dabf7', '#1864ab');
      // Seaweed
      for (const x of [0.1, 0.9]) {
        const pts: Pt[] = [];
        for (let i = 0; i <= 10; i++) pts.push([x + Math.sin(i * 0.8) * 0.025, 1 - i * 0.085]);
        r.stroke(pts, '#2f9e44', 0.025);
      }
      // Bubbles
      for (const [x, y, s] of [
        [0.68, 0.2, 0.025],
        [0.74, 0.28, 0.018],
        [0.62, 0.12, 0.016],
      ] as Array<[number, number, number]>) {
        r.strokeEllipse(x, y, s, s * (r.w / r.h), '#ffffff', 0.008);
      }
      // Tail
      r.fillPoly(
        [
          [0.68, 0.5],
          [0.88, 0.36],
          [0.88, 0.64],
        ],
        '#ffa94d',
      );
      r.stroke(
        [
          [0.68, 0.5],
          [0.88, 0.36],
          [0.88, 0.64],
        ],
        '#d9480f',
        0.014,
        true,
      );
      // Fins
      r.fillPoly(
        [
          [0.4, 0.4],
          [0.5, 0.3],
          [0.56, 0.42],
        ],
        '#ffa94d',
      );
      r.fillPoly(
        [
          [0.44, 0.6],
          [0.52, 0.7],
          [0.58, 0.6],
        ],
        '#ff922b',
      );
      // Body
      r.ellipse(0.42, 0.5, 0.24, 0.14, '#ff922b');
      r.ellipse(0.42, 0.54, 0.18, 0.08, '#ffd8a8', 0.8);
      r.strokeEllipse(0.42, 0.5, 0.24, 0.14, '#d9480f', 0.014);
      // Scales
      for (const [x, y] of [
        [0.34, 0.46],
        [0.42, 0.5],
        [0.5, 0.46],
        [0.42, 0.56],
      ] as Pt[]) {
        r.arc(x, y, 0.035, 0.045, Math.PI * 0.2, Math.PI * 1.1, '#d9480f', 0.007, 12);
      }
      // Eye
      r.circle(0.26, 0.46, 0.035, '#ffffff');
      r.circle(0.255, 0.46, 0.019, '#212529');
      r.circle(0.249, 0.453, 0.007, '#ffffff');
      r.line(0.3, 0.52, 0.31, 0.56, '#d9480f', 0.01);
      break;
    }
    case 'snowman': {
      r.gradient(0, 0, 1, 0.8, '#a5d8ff', '#e7f5ff');
      r.fillRect(0, 0.78, 1, 1, '#f1f8ff');
      r.fillRect(0, 0.78, 1, 0.81, '#d0ebff');
      // Snowflakes
      for (const [x, y, s] of [
        [0.14, 0.18, 0.01],
        [0.84, 0.14, 0.012],
        [0.24, 0.42, 0.008],
        [0.78, 0.46, 0.008],
        [0.1, 0.62, 0.01],
        [0.9, 0.68, 0.01],
      ] as Array<[number, number, number]>) {
        r.circle(x, y, s, '#ffffff');
      }
      // Snow body
      r.circle(0.5, 0.7, 0.17, '#ffffff');
      r.strokeEllipse(0.5, 0.7, 0.17, 0.17 * (r.w / r.h), '#b8d0e8', 0.014);
      r.circle(0.5, 0.53, 0.125, '#ffffff');
      r.strokeEllipse(0.5, 0.53, 0.125, 0.125 * (r.w / r.h), '#b8d0e8', 0.014);
      r.circle(0.5, 0.38, 0.09, '#ffffff');
      r.strokeEllipse(0.5, 0.38, 0.09, 0.09 * (r.w / r.h), '#b8d0e8', 0.014);
      // Hat
      r.fillRect(0.43, 0.23, 0.57, 0.31, '#343a40');
      r.fillRect(0.4, 0.3, 0.6, 0.335, '#343a40');
      r.fillRect(0.435, 0.27, 0.565, 0.288, '#e03131');
      // Face
      r.circle(0.466, 0.36, 0.01, '#212529');
      r.circle(0.534, 0.36, 0.01, '#212529');
      r.fillPoly(
        [
          [0.5, 0.39],
          [0.61, 0.405],
          [0.5, 0.42],
        ],
        '#ff922b',
      );
      // Stick arms
      r.line(0.39, 0.55, 0.26, 0.47, '#6b4220', 0.018);
      r.line(0.61, 0.55, 0.74, 0.47, '#6b4220', 0.018);
      r.line(0.3, 0.5, 0.26, 0.43, '#6b4220', 0.014);
      r.line(0.7, 0.5, 0.74, 0.43, '#6b4220', 0.014);
      r.line(0.32, 0.51, 0.31, 0.57, '#6b4220', 0.014);
      r.line(0.68, 0.51, 0.69, 0.57, '#6b4220', 0.014);
      // Scarf
      r.fillRect(0.41, 0.45, 0.59, 0.49, '#e03131');
      r.fillRect(0.54, 0.47, 0.6, 0.6, '#e03131');
      r.line(0.58, 0.58, 0.58, 0.62, '#c92a2a', 0.008);
      // Buttons
      for (const y of [0.6, 0.68, 0.76]) r.circle(0.5, y, 0.016, '#343a40');
      break;
    }
    case 'robot': {
      r.gradient(0, 0, 1, 1, '#e9ecef', '#dee2e6');
      r.fillRect(0, 0.86, 1, 1, '#ced4da');
      // Antenna
      r.line(0.5, 0.1, 0.5, 0.2, '#495057', 0.014);
      r.circle(0.5, 0.085, 0.028, '#e03131');
      // Arms
      r.box(0.18, 0.46, 0.27, 0.68, '#adb5bd', '#495057', 0.014);
      r.box(0.73, 0.46, 0.82, 0.68, '#adb5bd', '#495057', 0.014);
      r.circle(0.225, 0.71, 0.04, '#868e96');
      r.circle(0.775, 0.71, 0.04, '#868e96');
      // Legs
      r.box(0.39, 0.72, 0.47, 0.9, '#adb5bd', '#495057', 0.014);
      r.box(0.53, 0.72, 0.61, 0.9, '#adb5bd', '#495057', 0.014);
      r.fillRect(0.36, 0.9, 0.48, 0.95, '#495057');
      r.fillRect(0.52, 0.9, 0.64, 0.95, '#495057');
      // Body
      r.box(0.31, 0.42, 0.69, 0.72, '#868e96', '#343a40', 0.016);
      r.box(0.39, 0.49, 0.61, 0.64, '#dee2e6', '#495057', 0.01);
      for (const [x, c] of [
        [0.44, '#e03131'],
        [0.5, '#ffd43b'],
        [0.56, '#2f9e44'],
      ] as Array<[number, string]>) {
        r.circle(x, 0.56, 0.018, c);
      }
      // Head
      r.box(0.35, 0.2, 0.65, 0.42, '#adb5bd', '#343a40', 0.016);
      for (const x of [0.43, 0.57]) {
        r.circle(x, 0.29, 0.045, '#15aabf');
        r.circle(x, 0.29, 0.025, '#e3fafc');
        r.circle(x, 0.29, 0.012, '#0b7285');
      }
      r.fillRect(0.43, 0.355, 0.57, 0.375, '#343a40');
      for (let i = 0; i < 5; i++) r.fillRect(0.445 + i * 0.025, 0.35, 0.455 + i * 0.025, 0.38, '#dee2e6');
      break;
    }
    case 'apple': {
      r.gradient(0, 0, 1, 1, '#fff9db', '#fff3bf');
      r.ellipse(0.52, 0.84, 0.22, 0.05, '#d9c98f', 0.6);
      // Apple: two lobes and a body
      r.circle(0.5, 0.56, 0.23, '#e03131');
      r.circle(0.42, 0.46, 0.15, '#e03131');
      r.circle(0.58, 0.46, 0.15, '#e03131');
      r.ellipse(0.5, 0.56, 0.23, 0.225, '#e03131');
      r.strokeEllipse(0.5, 0.56, 0.23, 0.225, '#a61e1e', 0.018);
      // Stem and leaf
      r.stroke(
        [
          [0.5, 0.35],
          [0.51, 0.28],
          [0.49, 0.23],
        ],
        '#6b4220',
        0.02,
      );
      r.ellipse(0.59, 0.28, 0.085, 0.04, '#2f9e44');
      r.strokeEllipse(0.59, 0.28, 0.085, 0.04, '#1b6b2c', 0.01);
      r.line(0.52, 0.29, 0.66, 0.27, '#1b6b2c', 0.006);
      // Highlight
      r.ellipse(0.39, 0.45, 0.055, 0.04, '#ffffff', 0.4);
      r.circle(0.5, 0.47, 0.025, '#a61e1e', 0.5);
      break;
    }
  }
}

/** Encode RGB pixels as a 24-bit BMP (bottom-up). */
function toBmp(rgb: Uint8Array, w: number, h: number): Buffer {
  const rowSize = Math.ceil((w * 3) / 4) * 4;
  const dataSize = rowSize * h;
  const buf = Buffer.alloc(54 + dataSize);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(54 + dataSize, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(w, 18);
  buf.writeInt32LE(h, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(dataSize, 34);
  buf.writeInt32LE(2835, 38);
  buf.writeInt32LE(2835, 42);
  for (let y = 0; y < h; y++) {
    const srcY = h - 1 - y;
    const row = 54 + y * rowSize;
    for (let x = 0; x < w; x++) {
      const s = (srcY * w + x) * 3;
      const d = row + x * 3;
      buf[d] = rgb[s + 2];
      buf[d + 1] = rgb[s + 1];
      buf[d + 2] = rgb[s];
    }
  }
  return buf;
}

/** Render a full-color picture of a scene to BMP bytes. */
export function buildPaintBmp(scene: PaintSceneName, width: number, height: number): Buffer {
  const w = Math.max(64, Math.min(1400, Math.round(width)));
  const h = Math.max(48, Math.min(1400, Math.round(height)));
  const r = new Raster(w, h);
  drawScene(r, scene);
  return toBmp(r.toRgb(), w, h);
}

// ---- Picture scripts: the `paint` tool writes a small shape list, code renders it. ----

export interface PaintScriptShape {
  type?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  cx?: number;
  cy?: number;
  r?: number;
  rx?: number;
  ry?: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  points?: unknown;
  from?: number;
  to?: number;
  fill?: string;
  stroke?: string;
  color?: string;
  width?: number;
  alpha?: number;
  closed?: boolean;
}

export interface PaintScript {
  background?: unknown;
  gradient?: unknown;
  shapes?: unknown;
}

const NAMED_COLORS: Record<string, string> = {
  black: '#000000', white: '#ffffff',
  red: '#e03131', crimson: '#c92a2a', darkred: '#a4161a',
  green: '#2f9e44', darkgreen: '#1b6b2c', lightgreen: '#69db7c', lime: '#82c91e',
  blue: '#1971c2', darkblue: '#1864ab', lightblue: '#74c0fc', skyblue: '#a5d8ff', navy: '#1b2a5e',
  yellow: '#ffd43b', lightyellow: '#fff3bf', gold: '#f2a900',
  orange: '#ff922b', darkorange: '#d9480f',
  purple: '#7048e8', violet: '#b197fc', lavender: '#e5dbff',
  pink: '#f06595', lightpink: '#ffc9d9', hotpink: '#ff8fab',
  brown: '#8b5a2b', darkbrown: '#5c3a1e', lightbrown: '#d9a066', tan: '#d2b48c', skin: '#f6d5b8',
  gray: '#868e96', grey: '#868e96', lightgray: '#dee2e6', lightgrey: '#dee2e6',
  darkgray: '#495057', darkgrey: '#495057',
  cyan: '#15aabf', teal: '#0b7285', magenta: '#c2255c', silver: '#ced4da',
};

function colorOf(v: unknown): C | null {
  if (typeof v !== 'string') return null;
  let s = v.trim().toLowerCase().replace(/\s+/g, '');
  if (!s) return null;
  if (NAMED_COLORS[s]) s = NAMED_COLORS[s];
  if (/^#[0-9a-f]{3}$/.test(s)) s = '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
  if (/^#[0-9a-f]{6}$/.test(s)) return hex(s);
  return null;
}

function numOf(v: unknown, fallback = 0): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return fallback;
}

const SCRIPT_TYPES = new Set(['rect', 'ellipse', 'circle', 'polygon', 'stroke', 'path', 'line', 'arc']);

function scriptShapes(script: PaintScript): PaintScriptShape[] {
  const raw = script && typeof script === 'object' ? script.shapes : null;
  if (!Array.isArray(raw)) return [];
  const out: PaintScriptShape[] = [];
  for (const s of raw) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
    out.push(s as PaintScriptShape);
    if (out.length >= 400) break;
  }
  return out;
}

/** Count shapes in a picture script that the renderer knows how to draw. */
export function countPaintScriptShapes(script: PaintScript): number {
  return scriptShapes(script).filter((s) => SCRIPT_TYPES.has(String(s.type || '').toLowerCase())).length;
}

function scriptPts(v: unknown): Pt[] {
  if (!Array.isArray(v)) return [];
  const out: Pt[] = [];
  for (const p of v) {
    if (out.length >= 400) break;
    if (Array.isArray(p) && p.length >= 2) {
      out.push([numOf(p[0]), numOf(p[1])]);
    } else if (p && typeof p === 'object') {
      const o = p as Record<string, unknown>;
      out.push([numOf(o.x), numOf(o.y)]);
    }
  }
  return out;
}

/** Draw a picture script on the raster. Coordinates are 0..1 of the canvas width/height. */
function drawScript(r: Raster, script: PaintScript): number {
  const gradRaw = script && typeof script === 'object' ? script.gradient : null;
  let grad: [C, C] | null = null;
  if (Array.isArray(gradRaw) && gradRaw.length >= 2) {
    const a = colorOf(gradRaw[0]);
    const b = colorOf(gradRaw[1]);
    if (a && b) grad = [a, b];
  } else if (gradRaw && typeof gradRaw === 'object') {
    const g = gradRaw as Record<string, unknown>;
    const a = colorOf(g.top) ?? ([143, 211, 255] as C);
    const b = colorOf(g.bottom) ?? ([234, 247, 255] as C);
    grad = [a, b];
  }
  const bg = colorOf(script && typeof script === 'object' ? script.background : null) ?? ([255, 255, 255] as C);
  if (grad) r.gradient(0, 0, 1, 1, grad[0], grad[1]);
  else r.fillRect(0, 0, 1, 1, bg);

  let drawn = 0;
  for (const s of scriptShapes(script)) {
    const type = String(s.type || '').toLowerCase();
    if (!SCRIPT_TYPES.has(type)) continue;
    const color = colorOf(s.color);
    const fill = colorOf(s.fill) ?? color;
    const strokeColor =
      colorOf(s.stroke) ?? (type === 'line' || type === 'stroke' || type === 'path' || type === 'arc' ? color : null);
    const width = Math.max(0.001, Math.min(0.4, numOf(s.width, 0.012)));
    const alpha = Math.max(0, Math.min(1, numOf(s.alpha, 1)));
    if (type === 'rect') {
      let x = numOf(s.x);
      let y = numOf(s.y);
      let w = numOf(s.w);
      let h = numOf(s.h);
      if (w < 0) {
        x += w;
        w = -w;
      }
      if (h < 0) {
        y += h;
        h = -h;
      }
      if (w <= 0 || h <= 0) continue;
      if (fill) r.fillRect(x, y, x + w, y + h, fill, alpha);
      if (strokeColor) {
        r.stroke(
          [
            [x, y],
            [x + w, y],
            [x + w, y + h],
            [x, y + h],
          ],
          strokeColor,
          width,
          true,
        );
      }
      drawn++;
    } else if (type === 'ellipse' || type === 'circle') {
      let cx = numOf(s.cx, NaN);
      let cy = numOf(s.cy, NaN);
      let rx: number;
      let ry: number;
      if (type === 'circle') {
        const rr = numOf(s.r);
        rx = rr;
        ry = (rr * r.w) / r.h;
      } else {
        rx = numOf(s.w) / 2;
        ry = numOf(s.h) / 2;
        if (!Number.isFinite(cx)) cx = numOf(s.x) + rx;
        if (!Number.isFinite(cy)) cy = numOf(s.y) + ry;
      }
      if (!Number.isFinite(cx) || !Number.isFinite(cy) || rx <= 0 || ry <= 0) continue;
      if (fill) r.ellipse(cx, cy, rx, ry, fill, alpha);
      if (strokeColor) r.strokeEllipse(cx, cy, rx, ry, strokeColor, width);
      drawn++;
    } else if (type === 'line') {
      r.line(numOf(s.x1), numOf(s.y1), numOf(s.x2), numOf(s.y2), strokeColor ?? fill ?? '#000000', width, alpha);
      drawn++;
    } else if (type === 'arc') {
      const cx = numOf(s.cx);
      const cy = numOf(s.cy);
      const rr = numOf(s.r);
      const rx = numOf(s.rx, rr);
      const ry = numOf(s.ry, rr * (r.w / r.h));
      if (rx <= 0 || ry <= 0) continue;
      const from = (numOf(s.from, 0) * Math.PI) / 180;
      const to = (numOf(s.to, 180) * Math.PI) / 180;
      r.arc(cx, cy, rx, ry, from, to, strokeColor ?? fill ?? '#000000', width, 48);
      drawn++;
    } else {
      const pts = scriptPts(s.points);
      if (pts.length < 2) continue;
      const closed = s.closed === true || type === 'polygon';
      if (fill && (closed || pts.length >= 3)) r.fillPoly(pts, fill, alpha);
      if (strokeColor) r.stroke(pts, strokeColor, width, closed, alpha);
      drawn++;
    }
  }
  return drawn;
}

/** Render a picture script (shapes in 0..1 unit coordinates) to full-color BMP bytes. */
export function buildScriptBmp(script: PaintScript, width: number, height: number): Buffer {
  const w = Math.max(64, Math.min(1400, Math.round(width)));
  const h = Math.max(48, Math.min(1400, Math.round(height)));
  const r = new Raster(w, h);
  drawScript(r, script);
  return toBmp(r.toRgb(), w, h);
}
