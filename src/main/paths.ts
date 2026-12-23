import { app } from 'electron';
import path from 'node:path';

export function isPackaged(): boolean {
  return app.isPackaged;
}

/** Path to a file shipped in resources/ (dev: <repo>/resources, packaged: <resources>/...). */
export function resourcePath(...parts: string[]): string {
  if (app.isPackaged) return path.join(process.resourcesPath, ...parts);
  return path.join(app.getAppPath(), 'resources', ...parts);
}

export function helperExePath(): string {
  return resourcePath('bin', 'openSee.Desktop.exe');
}

export function mcpServerPath(): string {
  if (app.isPackaged) return path.join(process.resourcesPath, 'mcp', 'mcp-server.cjs');
  return path.join(app.getAppPath(), 'dist-electron', 'mcp-server.cjs');
}

export function rendererIndexPath(): string {
  return path.join(app.getAppPath(), 'dist-renderer', 'index.html');
}

export function preloadPath(): string {
  return path.join(app.getAppPath(), 'dist-electron', 'preload.cjs');
}

export function exePath(): string {
  return process.execPath;
}

/** Where every engine run happens. Keeps a generated opencode.json out of the user's folders. */
export function workspaceDir(): string {
  return path.join(app.getPath('userData'), 'workspace');
}

export function userDataFile(name: string): string {
  return path.join(app.getPath('userData'), name);
}

export function globalOpencodeConfigPath(): string {
  const home = process.env.USERPROFILE || app.getPath('home');
  return path.join(home, '.config', 'opencode', 'opencode.json');
}
