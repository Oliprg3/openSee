// System tray icon + menu for OpenSee.
import { Menu, Tray, app, nativeImage, type MenuItemConstructorOptions } from 'electron';
import fs from 'node:fs';
import { resourcePath } from './paths';
import type { Runner } from './runner';

export interface TrayActions {
  toggleOverlay(): void;
  openSettings(): void;
  voice(): void;
  voiceLabel(): string;
}

export class TrayController {
  private tray: Tray | null = null;
  private lastSignature = '';

  constructor(
    private readonly runner: Runner,
    private readonly actions: TrayActions,
  ) {}

  create(): void {
    if (this.tray) return;
    let iconPath = resourcePath('tray.png');
    if (!fs.existsSync(iconPath)) iconPath = resourcePath('icon.png');
    let img = nativeImage.createFromPath(iconPath);
    if (img.isEmpty()) {
      img = nativeImage.createFromPath(resourcePath('icon.png'));
    }
    if (img.isEmpty()) img = nativeImage.createEmpty();
    try {
      this.tray = new Tray(img);
    } catch {
      this.tray = null;
      return;
    }
    this.tray.setToolTip('OpenSee — see it. Say it. Done.');
    this.tray.on('click', () => this.actions.toggleOverlay());
    this.tray.on('double-click', () => this.actions.openSettings());
    this.refresh(true);
  }

  refresh(force = false): void {
    const tray = this.tray;
    if (!tray) return;
    const run = this.runner.run;
    const status = run.status;
    const active = this.runner.isActive();
    const signature = `${status}:${active}:${run.task.slice(0, 24)}`;
    if (!force && signature === this.lastSignature) return;
    this.lastSignature = signature;
    const items: MenuItemConstructorOptions[] = [
      { label: 'Open OpenSee', click: () => this.actions.toggleOverlay() },
      {
        label:
          this.actions.voiceLabel() === 'Off'
            ? 'Voice command'
            : `Voice command (${this.actions.voiceLabel()})`,
        click: () => this.actions.voice(),
      },
      { label: 'Settings…', click: () => this.actions.openSettings() },
      { type: 'separator' },
    ];
    if (active) {
      if (status === 'paused') {
        items.push({ label: 'Resume task', click: () => this.runner.resume() });
      } else if (status === 'running') {
        items.push({ label: 'Pause task', click: () => this.runner.pause('user') });
      }
      items.push({ label: 'Stop task', click: () => this.runner.stop() });
      items.push({ type: 'separator' });
    }
    items.push({
      label: 'Quit OpenSee',
      click: () => {
        app.quit();
      },
    });
    try {
      tray.setContextMenu(Menu.buildFromTemplate(items));
    } catch {
      /* ignore */
    }
    try {
      tray.setToolTip(
        active
          ? `OpenSee — ${status === 'paused' ? 'paused' : status === 'awaiting' ? 'waiting for you' : 'working…'}`
          : 'OpenSee — see it. Say it. Done.',
      );
    } catch {
      /* ignore */
    }
  }

  destroy(): void {
    try {
      this.tray?.destroy();
    } catch {
      /* ignore */
    }
    this.tray = null;
  }
}
