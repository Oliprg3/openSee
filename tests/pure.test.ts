import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildOpencodeConfig,
  extractOpencodeError,
  friendlyOpenCodeFailure,
  parseOpencodeLine,
  quoteForCmd,
  resolveOpenCode,
  writeOpencodeConfig,
} from '../src/main/engine/opencode';
import { applyIntegration, ensureEngineConfig, parseJsonc, readIntegration } from '../src/main/integration';
import { isAppMainCommandLine } from '../src/main/instance';
import { parseOpencodeModels, parseOpencodeVersion } from '../src/main/opencode-status';
import { buildGuideInstruction, buildSystemPrompt, buildTaskPrompt } from '../src/main/prompt';
import { sanitizeSettings } from '../src/main/store';
import { describeCombo, parseKeyCombo } from '../src/shared/keys';
import { PROVIDER_PRESETS, pickPreferredModel, presetById } from '../src/shared/providers';
import {
  assessActionRisk,
  assessClickRisk,
  assessKeyRisk,
  confirmAllKey,
  matchRiskyText,
  normalizeCombo,
  normalizeTarget,
} from '../src/shared/risk';
import { OPENCODE_TOOL_PREFIX, stripToolPrefix, TOOL_DEFS, TOOL_NAMES } from '../src/shared/tools';
import { DEFAULT_SETTINGS, type Settings } from '../src/shared/types';

const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'opensee-test-'));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  while (tmpDirs.length) {
    try {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('risk assessment', () => {
  it('matches risky words case-insensitively and normalizes whitespace', () => {
    expect(matchRiskyText('Delete account')).toBe('delete');
    expect(matchRiskyText('  Place   Order  now')).toBe('place order');
    expect(matchRiskyText('Publish post')).toBe('publish');
    expect(matchRiskyText('Save draft')).toBeNull();
    expect(matchRiskyText('')).toBeNull();
    // Word boundaries: "payload" and "unsubscribed" should not match "pay"/"subscribe".
    expect(matchRiskyText('payload')).toBeNull();
    expect(matchRiskyText('unsubscribed')).toBeNull();
  });

  it('normalizeTarget collapses whitespace and caps length', () => {
    expect(normalizeTarget('  a   b  ')).toBe('a b');
    expect(normalizeTarget('x'.repeat(200)).length).toBe(120);
    expect(normalizeTarget(null)).toBe('');
  });

  it('assessClickRisk uses target and accessibility name', () => {
    const r = assessClickRisk({ target: 'Send message' });
    expect(r).toMatchObject({ risky: true, key: 'click:send', label: 'Send message' });
    expect(r.reason).toContain('"send"');

    const byElement = assessClickRisk({}, { elementName: 'Purchase now' });
    expect(byElement).toMatchObject({ risky: true, label: 'Purchase now', key: 'click:purchase' });

    const safe = assessClickRisk({ target: 'Next page' });
    expect(safe.risky).toBe(false);
  });

  it('normalizeCombo canonicalizes modifiers and aliases', () => {
    expect(normalizeCombo('Shift + Control + S')).toBe('ctrl+shift+s');
    expect(normalizeCombo('Return')).toBe('enter');
    expect(normalizeCombo('cmd+del')).toBe('win+delete');
    expect(normalizeCombo('Escape')).toBe('esc');
  });

  it('assessKeyRisk flags risky shortcuts', () => {
    expect(assessKeyRisk({ combo: 'alt+f4' })).toMatchObject({ risky: true, key: 'key:alt+f4' });
    expect(assessKeyRisk({ combo: 'Shift+Delete' }).reason).toContain('permanently deletes');
    expect(assessKeyRisk({ combo: 'win+l' }).reason).toContain('locks the screen');
    expect(assessKeyRisk({ combo: 'ctrl+shift+delete' }).risky).toBe(true);
    expect(assessKeyRisk({ combo: 'ctrl+c' }).risky).toBe(false);
  });

  it('assessKeyRisk flags Enter/Delete on consequential targets', () => {
    const r = assessKeyRisk({ combo: 'enter', target: 'Confirm payment' });
    expect(r).toMatchObject({ risky: true, key: 'key:enter:confirm', label: 'Confirm payment' });
    expect(r.reason).toContain('may "confirm"');

    const viaFocused = assessKeyRisk({ combo: 'backspace' }, { focusedName: 'Delete file' });
    expect(viaFocused.risky).toBe(true);

    expect(assessKeyRisk({ combo: 'backspace', target: 'Search box' }).risky).toBe(false);
    expect(assessKeyRisk({ combo: 'ctrl+a', target: 'Delete file' }).risky).toBe(false);
  });

  it('assessActionRisk only gates click and key', () => {
    expect(assessActionRisk('type', { text: 'delete' }).risky).toBe(false);
    expect(assessActionRisk('click', { target: 'Delete' }).risky).toBe(true);
    expect(assessActionRisk('key', { combo: 'alt+f4' }).risky).toBe(true);
  });

  it('confirmAllKey produces stable keys per tool + target', () => {
    const a = confirmAllKey('click', { target: 'Save Changes!' });
    const b = confirmAllKey('click', { target: 'save changes' });
    expect(a.key).toBe('click:save-changes');
    expect(b.key).toBe(a.key);
    expect(a.label).toBe('Save Changes!');
    expect(confirmAllKey('type', { text: 'hello world' }).label).toBe('type "hello world"');
    expect(confirmAllKey('scroll', { direction: 'down' }).label).toBe('scroll down');
    expect(confirmAllKey('key', { combo: 'Control+Shift+S' }).key).toBe('key:ctrl-shift-s');
  });
});

describe('key combos', () => {
  it('parses named keys, letters, digits, function keys and punctuation', () => {
    expect(parseKeyCombo('enter').vks).toEqual([0x0d]);
    expect(parseKeyCombo('return').vks).toEqual([0x0d]);
    expect(parseKeyCombo('F5').vks).toEqual([0x74]);
    expect(parseKeyCombo('f12').vks).toEqual([0x7b]);
    expect(parseKeyCombo('f24').vks).toEqual([0x87]);
    expect(parseKeyCombo('a').vks).toEqual([0x41]);
    expect(parseKeyCombo('7').vks).toEqual([0x37]);
    expect(parseKeyCombo('page down').vks).toEqual([0x22]);
  });

  it('orders modifiers canonically before the main key and dedupes them', () => {
    expect(parseKeyCombo('shift+ctrl+s').vks).toEqual([0x11, 0x10, 0x53]);
    expect(parseKeyCombo('alt+ctrl+shift+win+x').vks).toEqual([0x11, 0x12, 0x10, 0x5b, 0x58]);
    expect(parseKeyCombo('ctrl+ctrl+a').vks).toEqual([0x11, 0x41]);
    expect(parseKeyCombo('control+esc').vks).toEqual([0x11, 0x1b]);
    expect(parseKeyCombo('cmd+space').vks).toEqual([0x5b, 0x20]);
  });

  it('handles ctrl++ for the plus key', () => {
    expect(parseKeyCombo('ctrl++').vks).toEqual([0x11, 0xbb]);
    expect(parseKeyCombo('ctrl+plus').vks).toEqual([0x11, 0xbb]);
  });

  it('reports errors for empty or unknown input', () => {
    expect(parseKeyCombo('').error).toMatch(/Empty/);
    expect(parseKeyCombo('   ').error).toMatch(/Empty/);
    expect(parseKeyCombo('ctrl+banana').error).toContain('Unknown key "banana"');
    expect(parseKeyCombo('ctrl+banana').vks).toEqual([]);
  });

  it('describes combos for display', () => {
    expect(describeCombo('ctrl+shift+s')).toBe('Ctrl+Shift+S');
    expect(describeCombo('alt+enter')).toBe('Alt+Enter');
    expect(describeCombo('control+esc')).toBe('Ctrl+Esc');
  });
});

describe('OpenCode engine config & parsing', () => {
  const baseOpts = {
    model: 'opencode/nemotron-3.5-super-vl-free',
    task: 'Do the thing',
    mode: 'act' as const,
    workspaceDir: '',
    mcpServerPath: 'C:\\openSee\\resources\\mcp\\mcp-server.cjs',
    electronExe: 'C:\\openSee\\openSee.exe',
    bridgeUrl: 'http://127.0.0.1:5555',
    bridgeToken: 'tok123',
    systemPrompt: 'SYSTEM PROMPT',
  };

  it('builds an isolated agent that denies everything except openSee MCP tools', () => {
    const cfg = buildOpencodeConfig(baseOpts) as any;
    expect(cfg.default_agent).toBe('opensee');
    const agent = cfg.agents.opensee;
    expect(agent.mode).toBe('primary');
    expect(agent.system).toBe('SYSTEM PROMPT');
    expect(agent.permissions).toEqual([
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'mcp__opensee__*', resource: '*', effect: 'allow' },
    ]);
    const srv = cfg.mcp.servers.opensee;
    expect(srv.type).toBe('local');
    expect(srv.command).toEqual([baseOpts.electronExe, baseOpts.mcpServerPath]);
    expect(srv.environment).toEqual({
      ELECTRON_RUN_AS_NODE: '1',
      OPENSEE_BRIDGE_URL: 'http://127.0.0.1:5555',
      OPENSEE_BRIDGE_TOKEN: 'tok123',
    });
    expect(srv.codemode).toBe(false);
  });

  it('writeOpencodeConfig writes valid JSON into the workspace', () => {
    const dir = tmpDir();
    const file = writeOpencodeConfig({ ...baseOpts, workspaceDir: path.join(dir, 'ws') });
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(parsed.agents.opensee.system).toBe('SYSTEM PROMPT');
  });

  it('parseOpencodeLine accepts JSON objects only', () => {
    expect(parseOpencodeLine('{"type":"text","text":"hi"}')).toEqual({ type: 'text', text: 'hi' });
    expect(parseOpencodeLine('  {"a":1}  ')).toEqual({ a: 1 });
    expect(parseOpencodeLine('plain log line')).toBeNull();
    expect(parseOpencodeLine('{not json')).toBeNull();
    expect(parseOpencodeLine('"just a string"')).toBeNull();
    expect(parseOpencodeLine('[1,2,3]')).toBeNull();
    expect(parseOpencodeLine('')).toBeNull();
  });

  it('extractOpencodeError digs out friendly messages and hides image data', () => {
    expect(extractOpencodeError('boom')).toBe('boom');
    expect(extractOpencodeError(null)).toBe('');
    expect(extractOpencodeError({ data: { message: 'Model not found' } })).toBe('Model not found');
    expect(extractOpencodeError({ message: 'Rate limited' })).toBe('Rate limited');
    expect(extractOpencodeError({ error: { message: 'Bad key' } })).toBe('Bad key');
    expect(extractOpencodeError({ value: 'Value text' })).toBe('Value text');
    expect(extractOpencodeError({ name: 'ProviderError' })).toBe('ProviderError');
    const img =
      'failed: data:image/jpeg;base64,' + 'A'.repeat(500) + ' end';
    const cleaned = extractOpencodeError(new Error(img));
    expect(cleaned).toContain('[image]');
    expect(cleaned).not.toContain('AAAA');
    expect(extractOpencodeError({ message: 'x'.repeat(1000) }).length).toBe(400);
  });

  it('quoteForCmd flattens newlines and escapes quotes', () => {
    expect(quoteForCmd('hello world')).toBe('"hello world"');
    expect(quoteForCmd('a\nb')).toBe('"a b"');
    expect(quoteForCmd('say "hi"')).toBe('"say \\"hi\\""');
  });

  it('resolveOpenCode handles exe, cmd, ps1 and missing paths', () => {
    const dir = tmpDir();
    const exe = path.join(dir, 'opencode.exe');
    fs.writeFileSync(exe, 'x');
    expect(resolveOpenCode(exe)).toEqual({ command: exe, args: [], viaCmd: false });
    expect(resolveOpenCode(path.join(dir, 'missing.exe'))).toBeNull();

    const cmd = path.join(dir, 'bin', 'opencode.cmd');
    fs.mkdirSync(path.dirname(cmd), { recursive: true });
    fs.writeFileSync(cmd, '@echo off');
    const cmdSpec = resolveOpenCode(cmd)!;
    expect(cmdSpec.viaCmd).toBe(true);
    expect(cmdSpec.command.toLowerCase()).toMatch(/cmd\.exe$/);
    expect(cmdSpec.args[cmdSpec.args.length - 1]).toBe(cmd);

    // A sibling opencode.exe in node_modules is preferred over the cmd shim.
    const sibling = path.join(dir, 'bin', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
    fs.mkdirSync(path.dirname(sibling), { recursive: true });
    fs.writeFileSync(sibling, 'x');
    expect(resolveOpenCode(cmd)).toEqual({ command: sibling, args: [], viaCmd: false });

    const ps1 = path.join(dir, 'ps', 'opencode.ps1');
    fs.mkdirSync(path.dirname(ps1), { recursive: true });
    fs.writeFileSync(ps1, '# ps');
    const psSpec = resolveOpenCode(ps1)!;
    expect(psSpec.command).toBe('powershell.exe');
    expect(psSpec.args).toContain(ps1);
  });
});

describe('OpenCode status parsing', () => {
  it('parseOpencodeVersion reads versions with or without ANSI codes', () => {
    expect(parseOpencodeVersion('opencode v2.2.5')).toBe('2.2.5');
    expect(parseOpencodeVersion('\x1b[32mopencode\x1b[0m 1.10.0-beta.1')).toBe('1.10.0-beta.1');
    expect(parseOpencodeVersion('custom build')).toBe('custom build');
    expect(parseOpencodeVersion('')).toBe('');
  });

  it('parseOpencodeModels keeps provider/model lines, dedupes and sorts', () => {
    const raw = [
      '\x1b[1mopencode/nemotron-3.5-super-vl-free\x1b[0m',
      'opencode/big-pickle',
      'opencode/big-pickle',
      'Some heading with spaces',
      '',
      'openrouter/anthropic/claude-sonnet-4.5',
      'not a model line',
      'weird$chars/model',
    ].join('\n');
    expect(parseOpencodeModels(raw)).toEqual([
      'opencode/big-pickle',
      'opencode/nemotron-3.5-super-vl-free',
      'openrouter/anthropic/claude-sonnet-4.5',
    ]);
  });
});

describe('OpenCode global integration + JSONC', () => {
  it('parseJsonc strips comments and trailing commas but keeps strings intact', () => {
    const src = `{
      // line comment
      "$schema": "https://opencode.ai/config.json",
      /* block
         comment */
      "url": "https://example.com//not-a-comment",
      "text": "a /* b */ c",
      "list": [1, 2, 3,],
    }`;
    const cfg = parseJsonc(src);
    expect(cfg.$schema).toBe('https://opencode.ai/config.json');
    expect(cfg.url).toBe('https://example.com//not-a-comment');
    expect(cfg.text).toBe('a /* b */ c');
    expect(cfg.list).toEqual([1, 2, 3]);
    expect(parseJsonc('\uFEFF{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonc('   ')).toEqual({});
  });

  it('applyIntegration connects, keeps other config, and disconnects cleanly', () => {
    const dir = tmpDir();
    const cfgPath = path.join(dir, 'opencode', 'opencode.json');
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(
      cfgPath,
      '{\n  // my config\n  "model": "opencode/big-pickle",\n  "mcp": { "servers": { "other": { "type": "local", "command": ["x"] } } },\n}\n',
      'utf8',
    );
    expect(readIntegration(cfgPath).connected).toBe(false);

    const res = applyIntegration(cfgPath, 'C:\\openSee\\openSee.exe', 'C:\\openSee\\resources\\mcp\\mcp-server.cjs', true);
    expect(res.connected).toBe(true);
    const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    expect(saved.model).toBe('opencode/big-pickle');
    expect(saved.mcp.servers.other.command).toEqual(['x']);
    expect(saved.mcp.servers.opensee.command).toEqual(['C:\\openSee\\openSee.exe', 'C:\\openSee\\resources\\mcp\\mcp-server.cjs']);
    expect(saved.mcp.servers.opensee.environment).toEqual({ ELECTRON_RUN_AS_NODE: '1' });
    expect(readIntegration(cfgPath).connected).toBe(true);

    const off = applyIntegration(cfgPath, 'C:\\openSee\\openSee.exe', 'C:\\openSee\\resources\\mcp\\mcp-server.cjs', false);
    expect(off.connected).toBe(false);
    const after = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    expect(after.mcp.servers.opensee).toBeUndefined();
    expect(after.mcp.servers.other).toBeDefined();
  });

  it('ensureEngineConfig adds the openSee agent and MCP entry while keeping user settings', () => {
    const dir = tmpDir();
    const cfgPath = path.join(dir, 'opencode', 'opencode.json');
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify({ model: 'opencode/big-pickle', agents: { build: { mode: 'primary' } }, mcp: { servers: { other: { type: 'local' } } } }), 'utf8');
    const res = ensureEngineConfig(cfgPath, 'C:\\openSee\\openSee.exe', 'C:\\openSee\\mcp-server.cjs', 'PROMPT');
    expect(res.connected).toBe(true);
    const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    expect(saved.model).toBe('opencode/big-pickle');
    expect(saved.agents.build.mode).toBe('primary');
    expect(saved.agents.opensee.mode).toBe('primary');
    expect(saved.agents.opensee.system).toBe('PROMPT');
    expect(saved.agents.opensee.permissions).toEqual([
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'mcp__opensee__*', resource: '*', effect: 'allow' },
    ]);
    expect(saved.mcp.servers.other).toBeDefined();
    expect(saved.mcp.servers.opensee.command[0]).toBe('C:\\openSee\\openSee.exe');
    // A second call with the same data must not rewrite the file.
    const first = fs.statSync(cfgPath).mtimeMs;
    ensureEngineConfig(cfgPath, 'C:\\openSee\\openSee.exe', 'C:\\openSee\\mcp-server.cjs', 'PROMPT');
    expect(fs.statSync(cfgPath).mtimeMs).toBe(first);
  });

  it('applyIntegration reports parse errors without clobbering the file', () => {
    const dir = tmpDir();
    const cfgPath = path.join(dir, 'opencode.json');
    fs.writeFileSync(cfgPath, '{ broken json', 'utf8');
    const res = applyIntegration(cfgPath, 'exe', 'mcp-server.cjs', true);
    expect(res.connected).toBe(false);
    expect(res.error).toContain('Could not parse');
    expect(fs.readFileSync(cfgPath, 'utf8')).toBe('{ broken json');
  });
});

describe('settings sanitizing', () => {
  const base: Settings = { ...DEFAULT_SETTINGS };

  it('accepts valid values and clamps maxSteps', () => {
    const s = sanitizeSettings(
      { engine: 'direct', defaultMode: 'guide', providerId: 'p1', model: ' gpt-4o ', opencodeModel: '  opencode/x  ', maxSteps: 999, confirmRisky: false, onboarded: true },
      base,
    );
    expect(s.engine).toBe('direct');
    expect(s.defaultMode).toBe('guide');
    expect(s.providerId).toBe('p1');
    expect(s.model).toBe(' gpt-4o ');
    expect(s.opencodeModel).toBe('opencode/x');
    expect(s.maxSteps).toBe(80);
    expect(s.confirmRisky).toBe(false);
    expect(s.onboarded).toBe(true);
  });

  it('ignores invalid values and keeps the base', () => {
    const s = sanitizeSettings(
      {
        engine: 'nope' as never,
        defaultMode: 'turbo' as never,
        maxSteps: 1,
        opencodeModel: '   ',
        confirmAll: 'yes' as never,
        opencodePath: '  C:\\oc\\opencode.exe  ',
      },
      base,
    );
    expect(s.engine).toBe(base.engine);
    expect(s.defaultMode).toBe(base.defaultMode);
    expect(s.maxSteps).toBe(5);
    expect(s.opencodeModel).toBe(base.opencodeModel);
    expect(s.confirmAll).toBe(base.confirmAll);
    expect(s.opencodePath).toBe('C:\\oc\\opencode.exe');
    expect(sanitizeSettings(undefined, base)).toEqual(base);
  });

  it('defaults to the light theme and accepts only light/dark', () => {
    expect(base.theme).toBe('light');
    expect(sanitizeSettings({ theme: 'dark' }, base).theme).toBe('dark');
    expect(sanitizeSettings({ theme: 'light' }, { ...base, theme: 'dark' }).theme).toBe('light');
    expect(sanitizeSettings({ theme: 'neon' as never }, base).theme).toBe('light');
  });
});

describe('preferred provider models', () => {
  it('picks a real vision chat model instead of alphabetical preview entries', () => {
    const gemini = ['antigravity-preview-05-2026', 'aqa', 'gemini-2.5-flash', 'gemini-2.5-pro'];
    expect(pickPreferredModel('gemini', gemini)).toBe('gemini-2.5-flash');
    expect(pickPreferredModel('openai', ['o3-mini', 'gpt-4o', 'gpt-4o-mini'])).toBe('gpt-4o-mini');
    expect(pickPreferredModel('openrouter', ['openai/gpt-4o-mini', 'google/gemini-2.5-flash'])).toBe(
      'google/gemini-2.5-flash',
    );
  });

  it('skips non-chat models when falling back', () => {
    expect(pickPreferredModel('custom', ['text-embedding-004', 'tts-1', 'gemini-2.5-flash-image', 'gemini-2.5-pro'])).toBe(
      'gemini-2.5-pro',
    );
    expect(pickPreferredModel('custom', [])).toBe('');
  });
});

describe('friendly OpenCode failures', () => {
  it('explains the free usage limit with next steps', () => {
    const msg = friendlyOpenCodeFailure(1, 'Free usage limit reached. Try again later.');
    expect(msg).toContain('free model limit');
    expect(msg).toContain('Direct API');
    expect(msg).not.toContain('exited with code');
  });

  it('explains auth and model errors, and keeps a generic fallback', () => {
    expect(friendlyOpenCodeFailure(1, '401 unauthorized')).toContain('auth login');
    expect(friendlyOpenCodeFailure(1, 'model not found')).toContain('could not use that model');
    const generic = friendlyOpenCodeFailure(1, 'boom');
    expect(generic).toContain('exited with code 1');
    expect(generic).toContain('boom');
  });
});

describe('prompts & tool catalog', () => {
  it('system prompt names tools with the given prefix', () => {
    const raw = buildSystemPrompt('');
    expect(raw).toContain('look');
    expect(raw).toContain('finish');
    expect(raw).not.toContain('opensee_look');
    const oc = buildSystemPrompt(OPENCODE_TOOL_PREFIX);
    expect(oc).toContain('mcp__opensee__look');
    expect(oc).toContain('mcp__opensee__finish');
  });

  it('task prompts describe the mode', () => {
    expect(buildTaskPrompt('Open Notepad', 'act')).toContain('Open Notepad');
    expect(buildTaskPrompt('Open Notepad', 'dry').toLowerCase()).toContain('dry');
    expect(buildTaskPrompt('Open Notepad', 'guide').toLowerCase()).toContain('guide');
    expect(buildGuideInstruction('type', 'Search box')).toBeTruthy();
  });

  it('stripToolPrefix normalizes MCP tool names', () => {
    expect(stripToolPrefix('mcp__opensee__look')).toBe('look');
    expect(stripToolPrefix('opensee_click')).toBe('click');
    expect(stripToolPrefix('mcp__other__finish')).toBe('finish');
    expect(stripToolPrefix('drag')).toBe('drag');
    expect(stripToolPrefix('look')).toBe('look');
  });

  it('tool catalog has unique names and required fields', () => {
    expect(new Set(TOOL_NAMES).size).toBe(TOOL_NAMES.length);
    for (const t of TOOL_DEFS) {
      expect(t.description.length).toBeGreaterThan(10);
      expect(t.inputSchema).toMatchObject({ type: 'object' });
    }
    expect(TOOL_NAMES).toEqual(['look', 'zoom', 'click', 'drag', 'scroll', 'type', 'key', 'draw', 'paint', 'annotate', 'open', 'batch', 'wait', 'ask', 'finish']);
  });

  it('is a structured action guide that opens apps with the open tool and never Win+R', () => {
    const raw = buildSystemPrompt('');
    const lower = raw.toLowerCase();
    expect(raw).toContain('# TOOLS');
    expect(raw).toContain('# ACTION GUIDE');
    expect(raw).toContain('## 1. First move and speed');
    expect(raw).toContain('## 2. Opening apps, files, folders and URLs');
    expect(raw).toContain('## 3. Clicking accurately');
    expect(raw).toContain('BATCH ACTIONS');
    // Every mention of Win+R is a prohibition.
    const hits = [...raw.matchAll(/win\+r/gi)];
    expect(hits.length).toBeGreaterThan(0);
    for (const m of hits) {
      const before = raw.slice(Math.max(0, (m.index ?? 0) - 30), m.index ?? 0).toLowerCase();
      expect(before).toContain('never');
    }
    expect(lower).toContain('never use the run dialog');
    // Coordinates are documented as element centers.
    expect(raw).toContain('@ (x,y) is the exact CENTER');
    expect(raw).toContain('Never do box math');
    // Prefixed variant names the prefixed tools too.
    const oc = buildSystemPrompt('opensee_');
    expect(oc).toContain('opensee_open');
    expect(oc).toContain('NEVER use the Run dialog (Win+R)');
  });

  it('tool descriptions steer app launching to open and away from Win+R', () => {
    const def = (name: string) => TOOL_DEFS.find((t) => t.name === name)!;
    expect(def('open').description).toContain('Never use the Run dialog or press Win+R');
    expect(def('open').description.toLowerCase()).toContain('start menu');
    expect(def('key').description.toLowerCase()).not.toContain('win+r');
    expect(def('key').description).toContain('ctrl+l');
    expect(def('click').description).toContain('@ (x,y)');
    expect(def('click').description).toContain('snap');
    expect(def('look').description).toContain('CENTER point');
  });

  it('provider presets cover the promised providers', () => {
    const ids = PROVIDER_PRESETS.map((p) => p.id);
    for (const id of ['openrouter', 'openai', 'anthropic', 'gemini', 'groq', 'deepseek', 'xai', 'mistral', 'ollama', 'lmstudio', 'custom']) {
      expect(ids).toContain(id);
    }
    expect(presetById('anthropic')?.kind).toBe('anthropic');
    expect(presetById('ollama')?.baseUrl).toContain('127.0.0.1');
    expect(presetById('nope')).toBeUndefined();
  });
});

describe('instance guard process classification', () => {
  const exe = 'C:\\Users\\OMEN\\AppData\\Local\\Programs\\openSee\\openSee.exe';
  const mcp = 'C:\\Users\\OMEN\\AppData\\Local\\Programs\\openSee\\resources\\mcp\\mcp-server.cjs';

  it('recognizes the real app main process', () => {
    expect(isAppMainCommandLine(`"${exe}" `)).toBe(true);
    expect(isAppMainCommandLine(`"${exe}" --hidden`)).toBe(true);
    // Folder names that merely resemble the helper's file name still count as an app process.
    expect(isAppMainCommandLine('"C:\\apps\\mcp-server\\openSee.exe"')).toBe(true);
  });

  it('never mistakes Chromium children for an app instance', () => {
    expect(isAppMainCommandLine(`"${exe}" --type=gpu-process --user-data-dir="C:\\Users\\OMEN\\AppData\\Roaming\\openSee"`)).toBe(false);
    expect(isAppMainCommandLine(`"${exe}" --type=renderer --app-path="C:\\x"`)).toBe(false);
    expect(isAppMainCommandLine(`"${exe}" --type=utility --utility-sub-type=network.mojom.NetworkService`)).toBe(false);
  });

  it('never mistakes the OpenCode MCP server (electron-as-node) for an app instance', () => {
    expect(isAppMainCommandLine(`${exe} ${mcp}`)).toBe(false);
    expect(isAppMainCommandLine(`"${exe}" "${mcp}"`)).toBe(false);
    expect(isAppMainCommandLine(`"${exe}" "D:\\openSee\\dist-electron\\mcp-server.cjs"`)).toBe(false);
    expect(isAppMainCommandLine(`openSee.exe mcp-server.js`)).toBe(false);
    expect(isAppMainCommandLine('')).toBe(false);
    expect(isAppMainCommandLine('   ')).toBe(false);
  });
});
