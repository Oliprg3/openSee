// Optional integration with the user's global OpenCode config (~/.config/opencode/opencode.json):
// adds/removes an `opensee` MCP server entry so any OpenCode session on this machine can use openSee's
// tools while the desktop app is running (the MCP server falls back to reading %APPDATA%\openSee\bridge.json).
import fs from 'node:fs';
import path from 'node:path';
import type { IntegrationStatus } from '../shared/types';

/** Strip // and /* *\/ comments outside strings, plus trailing commas, then parse. */
export function parseJsonc(text: string): any {
  const src = (text || '').replace(/^\uFEFF/, '');
  let out = '';
  let inStr = false;
  let esc = false;
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      i++;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      i++;
      continue;
    }
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  const trimmed = out.trim();
  if (!trimmed) return {};
  return JSON.parse(trimmed.replace(/,\s*([}\]])/g, '$1'));
}

export function integrationEntry(exe: string, mcpPath: string): Record<string, unknown> {
  return {
    type: 'local',
    command: [exe, mcpPath],
    environment: { ELECTRON_RUN_AS_NODE: '1' },
    enabled: true,
    codemode: false,
  };
}

/** The openSee agent definition used by the OpenCode engine (shared global config). */
export function opencodeAgentEntry(systemPrompt: string): Record<string, unknown> {
  return {
    description: 'openSee desktop operator — sees the screen and controls mouse and keyboard.',
    mode: 'primary',
    system: systemPrompt,
    permissions: [
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'mcp__opensee__*', resource: '*', effect: 'allow' },
    ],
  };
}

/**
 * OpenCode 2 runs one shared background service for the whole machine. That service reads project
 * config (including agents) from its own starting folder, not from openSee's workspace folder, so
 * `opencode run --agent opensee` fails with “Agent not found” unless the agent is in the global
 * config. Merge the agent and the openSee MCP entry there, keeping all other settings intact.
 */
export function ensureEngineConfig(
  configPath: string,
  exe: string,
  mcpPath: string,
  systemPrompt: string,
): IntegrationStatus {
  let cfg: any = {};
  if (fs.existsSync(configPath)) {
    try {
      cfg = parseJsonc(fs.readFileSync(configPath, 'utf8'));
    } catch (e) {
      return {
        connected: false,
        configPath,
        error: `Could not parse ${configPath}: ${(e as Error).message}`,
      };
    }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      return { connected: false, configPath, error: `${configPath} does not contain a JSON object.` };
    }
  }
  const before = JSON.stringify(cfg);
  if (!cfg.mcp || typeof cfg.mcp !== 'object') cfg.mcp = {};
  if (!cfg.mcp.servers || typeof cfg.mcp.servers !== 'object') cfg.mcp.servers = {};
  const existingMcp =
    cfg.mcp.servers.opensee && typeof cfg.mcp.servers.opensee === 'object' ? cfg.mcp.servers.opensee : {};
  cfg.mcp.servers.opensee = { ...existingMcp, ...integrationEntry(exe, mcpPath) };
  if (!cfg.agents || typeof cfg.agents !== 'object' || Array.isArray(cfg.agents)) cfg.agents = {};
  cfg.agents.opensee = { ...(cfg.agents.opensee && typeof cfg.agents.opensee === 'object' ? cfg.agents.opensee : {}), ...opencodeAgentEntry(systemPrompt) };
  if (JSON.stringify(cfg) === before) return readIntegration(configPath);
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const tmp = `${configPath}.opensee.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, configPath);
  } catch (e) {
    return { connected: false, configPath, error: `Could not write ${configPath}: ${(e as Error).message}` };
  }
  return readIntegration(configPath);
}

export function readIntegration(configPath: string): IntegrationStatus {
  if (!fs.existsSync(configPath)) return { connected: false, configPath };
  try {
    const cfg = parseJsonc(fs.readFileSync(configPath, 'utf8'));
    const entry = cfg?.mcp?.servers?.opensee;
    const connected = Boolean(
      entry &&
        typeof entry === 'object' &&
        Array.isArray(entry.command) &&
        entry.command.some((c: unknown) => typeof c === 'string' && /mcp-server\.c?js/i.test(c)),
    );
    return { connected, configPath };
  } catch (e) {
    return { connected: false, configPath, error: `Could not read ${configPath}: ${(e as Error).message}` };
  }
}

export function applyIntegration(
  configPath: string,
  exe: string,
  mcpPath: string,
  connect: boolean,
): IntegrationStatus {
  let cfg: any = {};
  if (fs.existsSync(configPath)) {
    try {
      cfg = parseJsonc(fs.readFileSync(configPath, 'utf8'));
    } catch (e) {
      return {
        connected: false,
        configPath,
        error: `Could not parse ${configPath} — fix or remove it first, then try again. (${(e as Error).message})`,
      };
    }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      return { connected: false, configPath, error: `${configPath} does not contain a JSON object.` };
    }
  }
  if (!cfg.mcp || typeof cfg.mcp !== 'object') cfg.mcp = {};
  if (!cfg.mcp.servers || typeof cfg.mcp.servers !== 'object') cfg.mcp.servers = {};
  if (connect) {
    const existing =
      cfg.mcp.servers.opensee && typeof cfg.mcp.servers.opensee === 'object' ? cfg.mcp.servers.opensee : {};
    cfg.mcp.servers.opensee = { ...existing, ...integrationEntry(exe, mcpPath) };
  } else {
    delete cfg.mcp.servers.opensee;
  }
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const tmp = `${configPath}.opensee.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, configPath);
  } catch (e) {
    return { connected: false, configPath, error: `Could not write ${configPath}: ${(e as Error).message}` };
  }
  return readIntegration(configPath);
}
