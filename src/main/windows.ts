// Window management: the transparent overlay (pill ⇄ panel), screen-edge ring strips,
// the guide spotlight window, and the settings window. Also does cursor hit-testing for the
// click-through overlay (main polls the cursor and toggles setIgnoreMouseEvents).
import { BrowserWindow, screen, type Display, type Rectangle } from 'electron';
import { preloadPath, rendererIndexPath, resourcePath } from './paths';
import type { CursorEvent, OverlayUiState } from '../shared/api';
import type { InkBounds, InkPayload, InkScene } from '../shared/ink';
import type { GuideShow, RingState } from '../shared/types';

export const OVERLAY_W = 720;
export const OVERLAY_H = 700;
// Collapsed overlay shows only the mascot orb (top center), so only its square takes mouse input.
export const PILL_HIT: Rectangle = { x: 327, y: 0, width: 66, height: 66 };
// Top bar only (no panel below).
export const BAR_HIT: Rectangle = { x: 90, y: 0, width: 540, height: 42 };
export const PANEL_HIT: Rectangle = { x: 90, y: 0, width: 540, height: 634 };
const RING_THICKNESS = 24;
const GUIDE_HIDE_MS = 15000;
const HIT_POLL_MS = 45;
export const AUTO_COLLAPSE_MS = 15000;

type RingSide = 'top' | 'bottom' | 'left' | 'right';
const RING_SIDES: RingSide[] = ['top', 'bottom', 'left', 'right'];

interface RingEntry {
  displayId: number;
  side: RingSide;
  win: BrowserWindow;
}

interface CursorEntry {
  displayId: number;
  win: BrowserWindow;
  /** Display bounds (global DIP) this cursor window currently covers. */
  bounds: Rectangle;
  loaded: boolean;
  queue: CursorEvent[];
}

function securePrefs(extra: Record<string, unknown> = {}) {
  return {
    preload: preloadPath(),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    spellcheck: false,
    ...extra,
  };
}

export class WindowManager {
  overlay: BrowserWindow | null = null;
  private settingsWin: BrowserWindow | null = null;
  private rings: RingEntry[] = [];
  private cursors: CursorEntry[] = [];
  /** Ink annotations shown on every display's cursor overlay (global DIP scene). */
  private inkScene: InkScene = { rev: 0, shapes: [] };
  private cursorHideTimer: ReturnType<typeof setTimeout> | null = null;
  /** Whether the agent pointer is currently the visible pointer (drives hiding the real one). */
  private agentPointerOn = false;
  private pointerHook: ((on: boolean) => void) | null = null;
  private cursorRebuildTimer: ReturnType<typeof setTimeout> | null = null;
  private ringState: RingState = 'idle';
  private guideWin: BrowserWindow | null = null;
  private guideDisplayId: number | null = null;
  private guideHideTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private expanded = false;
  private panelOpen = false;
  private overlayShown = false;
  private lastUi: OverlayUiState = { expanded: false, panel: false, hit: false, visible: false };
  private theme: 'light' | 'dark' = 'light';
  private autoCollapseTimer: ReturnType<typeof setTimeout> | null = null;
  private ringRebuildTimer: ReturnType<typeof setTimeout> | null = null;
  private dragTimer: ReturnType<typeof setInterval> | null = null;
  private dragOrigin: { cursor: { x: number; y: number }; bounds: Rectangle } | null = null;
  private currentRunId = '';
  private manualCollapseRunId = '';

  /** Called when the overlay gives up focus (e.g. collapsed, hidden) so focus can go back to the app. */
  onRestoreFocus: (() => void) | null = null;

  // ---------------- screenshot concealment ----------------

  private captureHidden: BrowserWindow[] = [];

  /** Hide all OpenSee windows for a moment so screenshots show only the real screen. */
  hideForCapture(): void {
    const list: Array<BrowserWindow | null> = [this.overlay, this.guideWin];
    for (const r of this.rings) list.push(r.win);
    for (const c of this.cursors) list.push(c.win);
    for (const w of list) {
      if (!w || w.isDestroyed()) continue;
      try {
        if (w.isVisible()) {
          this.captureHidden.push(w);
          w.hide();
        }
      } catch {
        /* ignore */
      }
    }
  }

  /** Bring back the windows hidden for the screenshot. */
  showAfterCapture(): void {
    const list = this.captureHidden.splice(0);
    for (const w of list) {
      if (w.isDestroyed()) continue;
      try {
        w.showInactive();
      } catch {
        /* ignore */
      }
    }
    this.syncOverlayUi(true);
  }

  // ---------------- overlay ----------------

  createOverlay(): BrowserWindow {
    if (this.overlay && !this.overlay.isDestroyed()) return this.overlay;
    const win = new BrowserWindow({
      width: OVERLAY_W,
      height: OVERLAY_H,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      roundedCorners: false,
      focusable: true,
      acceptFirstMouse: true,
      title: 'OpenSee',
      icon: resourcePath('icon.png'),
      webPreferences: securePrefs({ backgroundThrottling: false }),
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    try {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch {
      /* windows: no-op */
    }
    // Keep the OpenSee UI out of screenshots the model sees.
    try {
      win.setContentProtection(true);
    } catch {
      /* older Windows */
    }
    win.setIgnoreMouseEvents(true, { forward: true });
    this.positionOverlay(win);
    void win.loadFile(rendererIndexPath(), { hash: 'pill' });
    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return;
      try {
        win.showInactive();
      } catch {
        /* ignore */
      }
      this.overlayShown = true;
      this.syncOverlayUi(true);
    });
    win.on('closed', () => {
      if (this.overlay === win) this.overlay = null;
    });
    win.webContents.on('did-finish-load', () => {
      this.syncOverlayUi(true);
      // The renderer subscribes just after load; send the UI snapshot again once it is listening.
      const t = setTimeout(() => this.syncOverlayUi(true), 200);
      (t as { unref?: () => void }).unref?.();
    });
    this.overlay = win;
    this.startHitPolling();
    return win;
  }

  private positionOverlay(win: BrowserWindow): void {
    try {
      const d = screen.getPrimaryDisplay();
      const wa = d.workArea;
      const x = Math.round(wa.x + Math.max(0, (wa.width - OVERLAY_W) / 2));
      const y = Math.round(wa.y + 8);
      win.setBounds({ x, y, width: OVERLAY_W, height: OVERLAY_H });
    } catch {
      /* ignore */
    }
  }

  repositionOverlay(): void {
    if (this.overlay && !this.overlay.isDestroyed()) {
      this.positionOverlay(this.overlay);
      this.syncOverlayUi(true);
    }
    this.scheduleRingsRebuild();
    this.scheduleCursorRebuild();
  }

  /** Keep native window chrome (settings title bar) in step with the app theme. */
  setTheme(theme: 'light' | 'dark'): void {
    this.theme = theme === 'dark' ? 'dark' : 'light';
    const win = this.settingsWin;
    if (!win || win.isDestroyed()) return;
    const dark = this.theme === 'dark';
    try {
      win.setBackgroundColor(dark ? '#101010' : '#f5f3ef');
    } catch {
      /* ignore */
    }
    if (process.platform === 'win32') {
      try {
        win.setTitleBarOverlay({
          color: dark ? '#101010' : '#f5f3ef',
          symbolColor: dark ? '#f3f0ec' : '#191817',
          height: 42,
        });
      } catch {
        /* ignore */
      }
    }
  }

  private startHitPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => this.syncOverlayUi(false), HIT_POLL_MS);
    (this.pollTimer as { unref?: () => void }).unref?.();
  }

  private computeHit(): boolean {
    const win = this.overlay;
    if (!win || win.isDestroyed() || !this.overlayShown) return false;
    let p: { x: number; y: number };
    let b: Rectangle;
    try {
      p = screen.getCursorScreenPoint();
      b = win.getBounds();
    } catch {
      return false;
    }
    const rel = !this.expanded ? PILL_HIT : this.panelOpen ? PANEL_HIT : BAR_HIT;
    return (
      p.x >= b.x + rel.x && p.x <= b.x + rel.x + rel.width && p.y >= b.y + rel.y && p.y <= b.y + rel.y + rel.height
    );
  }

  private syncOverlayUi(force: boolean): void {
    const win = this.overlay;
    if (!win || win.isDestroyed()) return;
    const hit = this.computeHit();
    const ui: OverlayUiState = { expanded: this.expanded, panel: this.panelOpen, hit, visible: this.overlayShown };
    const changed =
      this.lastUi.expanded !== ui.expanded ||
      this.lastUi.panel !== ui.panel ||
      this.lastUi.hit !== ui.hit ||
      this.lastUi.visible !== ui.visible;
    if (!changed && !force) return;
    this.lastUi = ui;
    try {
      win.setIgnoreMouseEvents(!hit || !this.overlayShown, { forward: true });
    } catch {
      /* ignore */
    }
    this.sendTo(win, 'overlay:ui', ui);
  }

  isExpanded(): boolean {
    return this.expanded;
  }

  /** Track the active run so manual collapses can be respected until the next task. */
  noteRun(runId: string): void {
    if (runId !== this.currentRunId) {
      this.currentRunId = runId;
      this.manualCollapseRunId = '';
    }
  }

  /** True when the user tucked the pill away themselves during the current run. */
  wasManuallyCollapsed(): boolean {
    return Boolean(this.currentRunId) && this.manualCollapseRunId === this.currentRunId;
  }

  /** Show only the top bar (from the mascot icon). The full panel stays closed. */
  showBar(focusWindow = true): void {
    const win = this.overlay;
    if (!win || win.isDestroyed()) return;
    this.clearAutoCollapse();
    this.expanded = true;
    this.panelOpen = false;
    this.overlayShown = true;
    const settingsActive = Boolean(this.settingsWin && !this.settingsWin.isDestroyed());
    if (!settingsActive) {
      try {
        if (focusWindow) {
          win.show();
          win.focus();
        } else if (!win.isVisible()) {
          win.showInactive();
        }
      } catch {
        /* ignore */
      }
    }
    this.syncOverlayUi(true);
  }

  expandOverlay(focusInput = false, focusWindow = true): void {
    const win = this.overlay;
    if (!win || win.isDestroyed()) return;
    this.clearAutoCollapse();
    this.expanded = true;
    this.panelOpen = true;
    this.overlayShown = true;
    // While Settings is open the overlay stays hidden; it reappears when Settings closes.
    const settingsActive = Boolean(this.settingsWin && !this.settingsWin.isDestroyed());
    if (!settingsActive) {
      try {
        if (focusWindow) {
          win.show();
          win.focus();
        } else if (!win.isVisible()) {
          win.showInactive();
        }
      } catch {
        /* ignore */
      }
    }
    this.syncOverlayUi(true);
    if (focusInput && focusWindow && !settingsActive) this.sendTo(win, 'overlay:focus-input', null);
  }

  /** Stop any in-progress voice capture/listening in the overlay (e.g. after Esc Esc). */
  cancelVoice(): void {
    if (this.overlay && !this.overlay.isDestroyed()) this.sendTo(this.overlay, 'voice:cancel', null);
  }

  collapseOverlay(manual = true): void {
    const win = this.overlay;
    if (!win || win.isDestroyed()) return;
    this.endDrag();
    this.clearAutoCollapse();
    if (manual && this.currentRunId) this.manualCollapseRunId = this.currentRunId;
    this.expanded = false;
    this.panelOpen = false;
    this.syncOverlayUi(true);
    const wasFocused = (() => {
      try {
        return win.isFocused();
      } catch {
        return false;
      }
    })();
    if (wasFocused) {
      try {
        win.blur();
      } catch {
        /* ignore */
      }
      try {
        this.onRestoreFocus?.();
      } catch {
        /* ignore */
      }
    }
  }

  /** Toggle used by the global hotkey and tray click. */
  toggleOverlay(): void {
    if (!this.overlay || this.overlay.isDestroyed()) return;
    if (this.expanded) {
      this.collapseOverlay();
    } else {
      this.expandOverlay(true);
    }
  }

  /** Global voice hotkey / tray: reveal the overlay and start (or stop) listening there. */
  triggerVoice(): void {
    const win = this.overlay;
    if (!win || win.isDestroyed()) return;
    try {
      if (this.settingsWin && !this.settingsWin.isDestroyed()) this.hideSettings();
    } catch {
      /* ignore */
    }
    this.expandOverlay(false);
    this.sendTo(win, 'voice:toggle', null);
  }

  /** Start moving the overlay with the cursor (called from the renderer's drag handle). */
  beginDrag(): void {
    const win = this.overlay;
    if (!win || win.isDestroyed()) return;
    this.endDrag();
    try {
      this.dragOrigin = { cursor: screen.getCursorScreenPoint(), bounds: win.getBounds() };
    } catch {
      this.dragOrigin = null;
      return;
    }
    this.clearAutoCollapse();
    this.dragTimer = setInterval(() => {
      const w = this.overlay;
      const o = this.dragOrigin;
      if (!w || w.isDestroyed() || !o) {
        this.endDrag();
        return;
      }
      try {
        const p = screen.getCursorScreenPoint();
        w.setPosition(
          Math.round(o.bounds.x + p.x - o.cursor.x),
          Math.round(o.bounds.y + p.y - o.cursor.y),
        );
      } catch {
        this.endDrag();
      }
    }, 16);
    (this.dragTimer as { unref?: () => void }).unref?.();
  }

  endDrag(): void {
    if (this.dragTimer) {
      clearInterval(this.dragTimer);
      this.dragTimer = null;
    }
    this.dragOrigin = null;
    this.syncOverlayUi(true);
  }

  scheduleAutoCollapse(ms = AUTO_COLLAPSE_MS): void {
    this.clearAutoCollapse();
    this.autoCollapseTimer = setTimeout(() => {
      this.autoCollapseTimer = null;
      if (this.expanded) this.collapseOverlay(false);
    }, ms);
  }

  clearAutoCollapse(): void {
    if (this.autoCollapseTimer) {
      clearTimeout(this.autoCollapseTimer);
      this.autoCollapseTimer = null;
    }
  }

  // ---------------- ring windows ----------------

  createRings(): void {
    this.destroyRings();
    let displays: Display[] = [];
    try {
      displays = screen.getAllDisplays();
    } catch {
      displays = [];
    }
    for (const d of displays) this.createRingsForDisplay(d);
    this.broadcastRing();
  }

  private createRingsForDisplay(d: Display): void {
    const b = d.bounds;
    const t = RING_THICKNESS;
    for (const side of RING_SIDES) {
      let x = b.x;
      let y = b.y;
      let w = b.width;
      let h = t;
      if (side === 'bottom') {
        y = b.y + b.height - t;
      } else if (side === 'left') {
        w = t;
        h = b.height;
      } else if (side === 'right') {
        x = b.x + b.width - t;
        w = t;
        h = b.height;
      }
      let win: BrowserWindow;
      try {
        win = new BrowserWindow({
          x,
          y,
          width: Math.max(1, w),
          height: Math.max(1, h),
          frame: false,
          transparent: true,
          backgroundColor: '#00000000',
          resizable: false,
          movable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          focusable: false,
          skipTaskbar: true,
          alwaysOnTop: true,
          hasShadow: false,
          roundedCorners: false,
          show: false,
          enableLargerThanScreen: true,
          title: 'OpenSee Ring',
          webPreferences: securePrefs({ backgroundThrottling: false }),
        });
      } catch {
        continue;
      }
      try {
        win.setFocusable(false);
        win.setAlwaysOnTop(true, 'screen-saver');
        win.setIgnoreMouseEvents(true);
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
        try {
          win.setContentProtection(true);
        } catch {
          /* older Windows */
        }
      } catch {
        /* ignore */
      }
      void win.loadFile(rendererIndexPath(), { hash: `ring?side=${side}` });
      win.once('ready-to-show', () => {
        if (win.isDestroyed()) return;
        try {
          win.showInactive();
        } catch {
          /* ignore */
        }
        this.sendTo(win, 'ring:state', this.ringState);
      });
      win.on('closed', () => {
        this.rings = this.rings.filter((r) => r.win !== win);
      });
      this.rings.push({ displayId: d.id, side, win });
    }
  }

  private destroyRings(): void {
    const old = this.rings;
    this.rings = [];
    for (const r of old) {
      try {
        if (!r.win.isDestroyed()) r.win.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  private scheduleRingsRebuild(): void {
    if (this.ringRebuildTimer) clearTimeout(this.ringRebuildTimer);
    this.ringRebuildTimer = setTimeout(() => {
      this.ringRebuildTimer = null;
      this.createRings();
    }, 350);
  }

  setRing(state: RingState): void {
    if (this.ringState === state) return;
    this.ringState = state;
    this.broadcastRing();
  }

  private broadcastRing(): void {
    for (const r of this.rings) {
      if (!r.win.isDestroyed()) this.sendTo(r.win, 'ring:state', this.ringState);
    }
  }

  // ---------------- guide spotlight ----------------

  showGuide(g: GuideShow): void {
    if (!Number.isFinite(g.x) || !Number.isFinite(g.y)) return;
    let display: Display;
    try {
      display = screen.getDisplayNearestPoint({ x: Math.round(g.x), y: Math.round(g.y) });
    } catch {
      return;
    }
    let win = this.guideWin;
    if (!win || win.isDestroyed() || this.guideDisplayId !== display.id) {
      if (win && !win.isDestroyed()) {
        try {
          win.destroy();
        } catch {
          /* ignore */
        }
      }
      const b = display.bounds;
      try {
        win = new BrowserWindow({
          x: b.x,
          y: b.y,
          width: b.width,
          height: b.height,
          frame: false,
          transparent: true,
          backgroundColor: '#00000000',
          resizable: false,
          movable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          focusable: false,
          skipTaskbar: true,
          alwaysOnTop: true,
          hasShadow: false,
          roundedCorners: false,
          show: false,
          enableLargerThanScreen: true,
          title: 'OpenSee Guide',
          webPreferences: securePrefs({ backgroundThrottling: false }),
        });
      } catch {
        return;
      }
      try {
        win.setFocusable(false);
        win.setAlwaysOnTop(true, 'screen-saver');
        win.setIgnoreMouseEvents(true);
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
        win.setBounds(b);
        try {
          win.setContentProtection(true);
        } catch {
          /* older Windows */
        }
      } catch {
        /* ignore */
      }
      const created = win;
      created.once('ready-to-show', () => {
        if (created.isDestroyed()) return;
        try {
          created.showInactive();
        } catch {
          /* ignore */
        }
      });
      created.on('closed', () => {
        if (this.guideWin === created) {
          this.guideWin = null;
          this.guideDisplayId = null;
        }
      });
      void win.loadFile(rendererIndexPath(), { hash: 'guide' });
      this.guideWin = win;
      this.guideDisplayId = display.id;
      // Send after load completes (once ready-to-show + did-finish-load).
      const target = win;
      target.webContents.once('did-finish-load', () => {
        if (this.guideWin !== target || target.isDestroyed()) return;
        try {
          target.showInactive();
        } catch {
          /* ignore */
        }
        this.sendGuideTo(target, g, b);
      });
    } else {
      try {
        if (!win.isVisible()) win.showInactive();
      } catch {
        /* ignore */
      }
      this.sendGuideTo(win, g, display.bounds);
    }
    if (this.guideHideTimer) clearTimeout(this.guideHideTimer);
    this.guideHideTimer = setTimeout(() => {
      this.guideHideTimer = null;
      this.hideGuide();
    }, GUIDE_HIDE_MS);
  }

  private sendGuideTo(win: BrowserWindow, g: GuideShow, b: Rectangle): void {
    this.sendTo(win, 'guide:show', { x: Math.round(g.x - b.x), y: Math.round(g.y - b.y), label: g.label });
  }

  hideGuide(): void {
    if (this.guideHideTimer) {
      clearTimeout(this.guideHideTimer);
      this.guideHideTimer = null;
    }
    const win = this.guideWin;
    if (win && !win.isDestroyed()) {
      this.sendTo(win, 'guide:hide', null);
      try {
        win.hide();
      } catch {
        /* ignore */
      }
    }
  }

  // ---------------- agent cursor overlay ----------------

  /** True while ink annotations are visible on the desktop. */
  hasInk(): boolean {
    return this.inkScene.shapes.length > 0;
  }

  /**
   * Replace the annotations drawn on the per-display overlays. Annotations persist while the cursor
   * windows linger and are hidden from screenshots like all other overlay feedback.
   */
  setInk(scene: InkScene): void {
    this.inkScene =
      scene && Array.isArray(scene.shapes)
        ? { rev: Number.isFinite(scene.rev) ? Number(scene.rev) : 0, shapes: scene.shapes }
        : { rev: 0, shapes: [] };
    const hasInk = this.inkScene.shapes.length > 0;
    if (hasInk && this.cursorHideTimer) {
      clearTimeout(this.cursorHideTimer);
      this.cursorHideTimer = null;
    }
    if (hasInk) {
      // Make sure every display has a cursor overlay (annotate can run before any cursor event).
      try {
        this.prewarmCursor();
      } catch {
        /* ignore */
      }
    }
    for (const c of this.cursors) {
      if (c.win.isDestroyed()) continue;
      this.sendInk(c);
      if (hasInk) this.showCursorEntry(c);
    }
    if (!hasInk) this.hideCursor();
  }

  private inkBounds(b: Rectangle): InkBounds {
    return { x: b.x, y: b.y, width: b.width, height: b.height };
  }

  private sendInk(entry: CursorEntry): void {
    const payload: InkPayload = { scene: this.inkScene, bounds: this.inkBounds(entry.bounds) };
    this.sendTo(entry.win, 'ink:scene', payload);
  }

  /** Create the transparent per-display cursor windows ahead of the first agent action. */
  prewarmCursor(): void {
    let displays: Display[] = [];
    try {
      displays = screen.getAllDisplays();
    } catch {
      return;
    }
    if (!displays.length) return;
    this.destroyStaleCursors(displays);
    for (const d of displays) this.ensureCursorWindow(d);
  }

  private destroyStaleCursors(displays: Display[]): void {
    const ids = new Set(displays.map((d) => d.id));
    const keep: CursorEntry[] = [];
    for (const c of this.cursors) {
      if (!ids.has(c.displayId) || c.win.isDestroyed()) {
        try {
          if (!c.win.isDestroyed()) c.win.destroy();
        } catch {
          /* ignore */
        }
      } else {
        keep.push(c);
      }
    }
    this.cursors = keep;
  }

  private ensureCursorWindow(d: Display): CursorEntry | null {
    const b = d.bounds;
    const existing = this.cursors.find((c) => c.displayId === d.id && !c.win.isDestroyed());
    if (existing) {
      const moved =
        existing.bounds.x !== b.x ||
        existing.bounds.y !== b.y ||
        existing.bounds.width !== b.width ||
        existing.bounds.height !== b.height;
      try {
        const cur = existing.win.getBounds();
        if (cur.x !== b.x || cur.y !== b.y || cur.width !== b.width || cur.height !== b.height) {
          existing.win.setBounds(b);
        }
      } catch {
        /* ignore */
      }
      if (moved) {
        existing.bounds = b;
        // The overlay maps global-DIP ink through its display bounds, so resend after a move.
        if (existing.loaded) this.sendInk(existing);
      }
      return existing;
    }
    let win: BrowserWindow;
    try {
      win = new BrowserWindow({
        x: b.x,
        y: b.y,
        width: Math.max(1, b.width),
        height: Math.max(1, b.height),
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        focusable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        hasShadow: false,
        roundedCorners: false,
        show: false,
        enableLargerThanScreen: true,
        title: 'OpenSee Cursor',
        icon: resourcePath('icon.png'),
        webPreferences: securePrefs({ backgroundThrottling: false }),
      });
    } catch {
      return null;
    }
    try {
      win.setFocusable(false);
      win.setAlwaysOnTop(true, 'screen-saver');
      win.setIgnoreMouseEvents(true);
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      win.setBounds(b);
      // Keep the agent cursor feedback out of screenshots the helper hands to the model.
      try {
        win.setContentProtection(true);
      } catch {
        /* older Windows */
      }
    } catch {
      /* ignore */
    }
    const entry: CursorEntry = { displayId: d.id, win, bounds: b, loaded: false, queue: [] };
    win.webContents.on('did-finish-load', () => {
      entry.loaded = true;
      if (win.isDestroyed()) return;
      // Always (re)send the current ink scene: this window may have loaded after ink was drawn.
      this.sendInk(entry);
      const q = entry.queue.splice(0, entry.queue.length);
      if (!q.length && !this.hasInk()) return;
      this.showCursorEntry(entry);
      for (const ev of q) this.sendTo(win, 'cursor:event', ev);
    });
    win.on('closed', () => {
      this.cursors = this.cursors.filter((c) => c !== entry);
    });
    void win.loadFile(rendererIndexPath(), { hash: 'cursor' });
    this.cursors.push(entry);
    return entry;
  }

  private showCursorEntry(entry: CursorEntry): void {
    const win = entry.win;
    if (!win || win.isDestroyed()) return;
    try {
      if (!win.isVisible()) win.showInactive();
    } catch {
      /* ignore */
    }
  }

  private scheduleCursorHide(ms: number): void {
    if (this.cursorHideTimer) clearTimeout(this.cursorHideTimer);
    this.cursorHideTimer = setTimeout(() => {
      this.cursorHideTimer = null;
      this.hideCursor();
    }, ms);
  }

  /** Called with true while the agent pointer is shown, false when it goes idle. */
  setPointerHook(fn: (on: boolean) => void): void {
    this.pointerHook = fn;
  }

  private setAgentPointer(on: boolean): void {
    if (this.agentPointerOn === on) return;
    this.agentPointerOn = on;
    try {
      this.pointerHook?.(on);
    } catch {
      /* ignore */
    }
  }

  /** Route a helper cursor event (physical screen pixels) to the overlay window of its display. */
  handleCursorEvent(ev: Record<string, unknown>): void {
    const kind = String(ev?.kind || '');
    if (kind !== 'glide' && kind !== 'click' && kind !== 'typing' && kind !== 'typed' && kind !== 'label') return;
    this.setAgentPointer(true);
    const toDip = (x: unknown, y: unknown): { x: number; y: number } | null => {
      const fx = Number(x);
      const fy = Number(y);
      if (!Number.isFinite(fx) || !Number.isFinite(fy)) return null;
      try {
        const p = screen.screenToDipPoint({ x: Math.round(fx), y: Math.round(fy) });
        return { x: Math.round(p.x), y: Math.round(p.y) };
      } catch {
        return { x: Math.round(fx), y: Math.round(fy) };
      }
    };

    let display: Display;
    let local: CursorEvent;

    if (kind === 'glide') {
      const from = toDip(ev.fromX, ev.fromY);
      const to = toDip(ev.toX, ev.toY);
      if (!from || !to) return;
      try {
        display = screen.getDisplayNearestPoint({ x: to.x, y: to.y });
      } catch {
        return;
      }
      const b = display.bounds;
      local = {
        kind,
        fromX: from.x - b.x,
        fromY: from.y - b.y,
        toX: to.x - b.x,
        toY: to.y - b.y,
        x: to.x - b.x,
        y: to.y - b.y,
        durationMs: Math.max(0, Math.min(2000, Number(ev.durationMs) || 0)),
      };
    } else {
      const p = toDip(ev.x, ev.y);
      if (!p) return;
      try {
        display = screen.getDisplayNearestPoint({ x: p.x, y: p.y });
      } catch {
        return;
      }
      const b = display.bounds;
      const lx = p.x - b.x;
      const ly = p.y - b.y;
      if (kind === 'click') {
        local = {
          kind,
          x: lx,
          y: ly,
          button: typeof ev.button === 'string' ? ev.button : 'left',
          index: Number(ev.index) || 0,
          count: Number(ev.count) || Number(ev.clicks) || 1,
        };
      } else if (kind === 'typing') {
        const snippet = typeof ev.text === 'string' ? ev.text.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
        local = {
          kind,
          x: lx,
          y: ly,
          chars: Number(ev.chars) || 0,
          durationMs: Math.max(150, Math.min(8000, Number(ev.durationMs) || 800)),
          ...(snippet ? { text: snippet } : {}),
        };
      } else if (kind === 'label') {
        const text = typeof ev.text === 'string' ? ev.text.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
        if (!text) return;
        local = {
          kind,
          x: lx,
          y: ly,
          text,
          durationMs: Math.max(300, Math.min(4000, Number(ev.durationMs) || 1600)),
        };
      } else {
        local = { kind, x: lx, y: ly, chars: Number(ev.chars) || 0 };
      }
    }

    const entry = this.ensureCursorWindow(display);
    if (!entry) return;
    if (entry.loaded) {
      this.showCursorEntry(entry);
      this.sendTo(entry.win, 'cursor:event', local);
    } else {
      entry.queue.push(local);
    }
    const linger =
      kind === 'typing'
        ? Math.min(8000, Number(local.durationMs) || 800) + 900
        : kind === 'label'
          ? Math.min(4000, Number(local.durationMs) || 1600) + 500
          : kind === 'typed'
            ? 1500
            : 1700;
    this.scheduleCursorHide(linger);
  }

  hideCursor(): void {
    if (this.cursorHideTimer) {
      clearTimeout(this.cursorHideTimer);
      this.cursorHideTimer = null;
    }
    // The agent is idle (or waiting on the user): give the real pointer back even if ink remains.
    this.setAgentPointer(false);
    // Ink annotations stay on screen until cleared, replaced or a new task starts.
    if (this.hasInk()) return;
    for (const c of this.cursors) {
      try {
        if (!c.win.isDestroyed() && c.win.isVisible()) c.win.hide();
      } catch {
        /* ignore */
      }
    }
  }

  private scheduleCursorRebuild(): void {
    if (this.cursorRebuildTimer) clearTimeout(this.cursorRebuildTimer);
    this.cursorRebuildTimer = setTimeout(() => {
      this.cursorRebuildTimer = null;
      if (this.cursorHideTimer) {
        clearTimeout(this.cursorHideTimer);
        this.cursorHideTimer = null;
      }
      this.destroyAllCursors();
      // Ink belongs to the new display layout: setInk recreates the windows and shows them again.
      if (this.hasInk()) this.setInk(this.inkScene);
    }, 350);
  }

  private destroyAllCursors(): void {
    const old = this.cursors;
    this.cursors = [];
    for (const c of old) {
      try {
        if (!c.win.isDestroyed()) c.win.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  // ---------------- settings window ----------------

  isSettingsOpen(): boolean {
    return Boolean(this.settingsWin && !this.settingsWin.isDestroyed());
  }

  private hideOverlayForSettings(): void {
    this.endDrag();
    this.clearAutoCollapse();
    this.expanded = false;
    this.panelOpen = false;
    this.overlayShown = false;
    const ov = this.overlay;
    if (ov && !ov.isDestroyed()) {
      try {
        ov.hide();
      } catch {
        /* ignore */
      }
    }
    this.syncOverlayUi(true);
  }

  private showOverlayAfterSettings(): void {
    if (this.settingsWin && !this.settingsWin.isDestroyed()) return;
    const ov = this.overlay;
    if (!ov || ov.isDestroyed()) return;
    this.overlayShown = true;
    try {
      if (!ov.isVisible()) ov.showInactive();
    } catch {
      /* ignore */
    }
    this.syncOverlayUi(true);
  }

  openSettings(section?: string): BrowserWindow | null {
    if (this.settingsWin && !this.settingsWin.isDestroyed()) {
      const win = this.settingsWin;
      this.hideOverlayForSettings();
      try {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      } catch {
        /* ignore */
      }
      if (section) this.sendTo(win, 'settings:navigate', section);
      return win;
    }
    let win: BrowserWindow;
    const dark = this.theme === 'dark';
    try {
      win = new BrowserWindow({
        width: 1000,
        height: 700,
        minWidth: 900,
        minHeight: 600,
        show: false,
        title: 'OpenSee Settings',
        backgroundColor: dark ? '#101010' : '#f5f3ef',
        icon: resourcePath('icon.png'),
        autoHideMenuBar: true,
        titleBarStyle: 'hidden',
        ...(process.platform === 'win32'
          ? {
              titleBarOverlay: {
                color: dark ? '#101010' : '#f5f3ef',
                symbolColor: dark ? '#f3f0ec' : '#191817',
                height: 42,
              },
            }
          : {}),
        webPreferences: securePrefs(),
      });
    } catch {
      return null;
    }
    try {
      win.setMenuBarVisibility(false);
    } catch {
      /* ignore */
    }
    void win.loadFile(rendererIndexPath(), { hash: 'settings' });
    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return;
      try {
        win.show();
        win.focus();
      } catch {
        /* ignore */
      }
      if (section) this.sendTo(win, 'settings:navigate', section);
    });
    win.on('closed', () => {
      if (this.settingsWin === win) this.settingsWin = null;
      this.showOverlayAfterSettings();
    });
    this.settingsWin = win;
    this.hideOverlayForSettings();
    return win;
  }

  hideSettings(): void {
    const win = this.settingsWin;
    if (win && !win.isDestroyed()) {
      try {
        win.close();
      } catch {
        /* ignore */
      }
    }
  }

  // ---------------- messaging ----------------

  sendTo(win: BrowserWindow, channel: string, payload: unknown): void {
    try {
      if (!win.isDestroyed()) win.webContents.send(channel, payload);
    } catch {
      /* ignore */
    }
  }

  broadcastState(state: unknown): void {
    if (this.overlay && !this.overlay.isDestroyed()) this.sendTo(this.overlay, 'app:state', state);
    if (this.settingsWin && !this.settingsWin.isDestroyed()) this.sendTo(this.settingsWin, 'app:state', state);
  }

  dispose(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (this.guideHideTimer) clearTimeout(this.guideHideTimer);
    this.guideHideTimer = null;
    if (this.ringRebuildTimer) clearTimeout(this.ringRebuildTimer);
    this.ringRebuildTimer = null;
    this.clearAutoCollapse();
    this.destroyRings();
    if (this.cursorHideTimer) clearTimeout(this.cursorHideTimer);
    this.cursorHideTimer = null;
    if (this.cursorRebuildTimer) clearTimeout(this.cursorRebuildTimer);
    this.cursorRebuildTimer = null;
    this.destroyAllCursors();
    for (const w of [this.guideWin, this.settingsWin, this.overlay]) {
      try {
        if (w && !w.isDestroyed()) w.destroy();
      } catch {
        /* ignore */
      }
    }
    this.inkScene = { rev: 0, shapes: [] };
    this.guideWin = null;
    this.settingsWin = null;
    this.overlay = null;
  }
}
