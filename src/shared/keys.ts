// Keyboard shortcut parsing → Windows virtual-key codes (for SendInput in the desktop helper).

const MODIFIERS: Record<string, number> = {
  ctrl: 0x11,
  shift: 0x10,
  alt: 0x12,
  win: 0x5b,
};

const NAMED_KEYS: Record<string, number> = {
  enter: 0x0d,
  return: 0x0d,
  esc: 0x1b,
  escape: 0x1b,
  tab: 0x09,
  space: 0x20,
  spacebar: 0x20,
  backspace: 0x08,
  delete: 0x2e,
  del: 0x2e,
  insert: 0x2d,
  ins: 0x2d,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pgup: 0x21,
  pagedown: 0x22,
  pgdn: 0x22,
  pagedn: 0x22,
  up: 0x26,
  arrowup: 0x26,
  down: 0x28,
  arrowdown: 0x28,
  left: 0x25,
  arrowleft: 0x25,
  right: 0x27,
  arrowright: 0x27,
  capslock: 0x14,
  printscreen: 0x2c,
  prtsc: 0x2c,
  pause: 0x13,
  numlock: 0x90,
  scrolllock: 0x91,
  apps: 0x5d,
  contextmenu: 0x5d,
  menu: 0x5d,
  minus: 0xbd,
  equals: 0xbb,
  plus: 0xbb,
  comma: 0xbc,
  period: 0xbe,
  slash: 0xbf,
  semicolon: 0xba,
  quote: 0xde,
  bracketleft: 0xdb,
  backslash: 0xdc,
  bracketright: 0xdd,
  backquote: 0xc0,
  grave: 0xc0,
  multiply: 0x6a,
  add: 0x6b,
  subtract: 0x6d,
  decimal: 0x6e,
  divide: 0x6f,
};

const PUNCTUATION: Record<string, number> = {
  '-': 0xbd,
  '=': 0xbb,
  ',': 0xbc,
  '.': 0xbe,
  '/': 0xbf,
  ';': 0xba,
  "'": 0xde,
  '[': 0xdb,
  '\\': 0xdc,
  ']': 0xdd,
  '`': 0xc0,
  '+': 0xbb,
};

export interface ParsedCombo {
  vks: number[];
  error?: string;
}

function keyToVk(name: string): number | null {
  if (name in NAMED_KEYS) return NAMED_KEYS[name];
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(name)) return 0x70 + (parseInt(name.slice(1), 10) - 1);
  if (/^[a-z]$/.test(name)) return name.toUpperCase().charCodeAt(0);
  if (/^[0-9]$/.test(name)) return 0x30 + parseInt(name, 10);
  if (name in PUNCTUATION) return PUNCTUATION[name];
  // Numpad digits: num0..num9
  if (/^num[0-9]$/.test(name)) return 0x60 + parseInt(name.slice(3), 10);
  return null;
}

/**
 * Parse shortcuts like "enter", "ctrl+shift+s", "alt+tab", "f5", "win+r", "ctrl++".
 * Modifier keys are ordered before the main key so combos press correctly.
 */
export function parseKeyCombo(combo: string): ParsedCombo {
  if (typeof combo !== 'string' || !combo.trim()) return { vks: [], error: 'Empty key combo' };
  let raw = combo.trim().toLowerCase().replace(/\s+/g, '');
  // Support "ctrl++" (plus key) by protecting a trailing "++".
  const tokens: string[] = [];
  if (raw.endsWith('++')) {
    raw = raw.slice(0, -2);
    tokens.push(...raw.split('+').filter(Boolean));
    tokens.push('+');
  } else {
    tokens.push(...raw.split('+').filter(Boolean));
  }
  const order = ['ctrl', 'alt', 'shift', 'win'];
  const modNames = new Set<string>();
  const keys: number[] = [];
  for (const tok of tokens) {
    let t = tok;
    if (t === 'control') t = 'ctrl';
    else if (t === 'cmd' || t === 'command' || t === 'meta' || t === 'super') t = 'win';
    if (t in MODIFIERS) {
      modNames.add(t);
      continue;
    }
    const vk = keyToVk(t);
    if (vk == null) return { vks: [], error: `Unknown key "${tok}" in "${combo}"` };
    keys.push(vk);
  }
  // Modifiers are pressed first in canonical order, then the main key(s).
  const mods = order.filter((m) => modNames.has(m)).map((m) => MODIFIERS[m]);
  const vks = [...mods, ...keys];
  if (vks.length === 0) return { vks: [], error: `Unknown key combo "${combo}"` };
  return { vks };
}

/**
 * Split a key sequence like "ctrl+a, delete", "down; down; enter" or "ctrl+k then esc"
 * into individual combos. Commas that belong to a key name (for example "ctrl+,") stay intact.
 */
export function splitKeySequence(sequence: string): string[] {
  const raw = typeof sequence === 'string' ? sequence.trim() : '';
  if (!raw) return [];
  const parts: string[] = [];
  let cur = '';
  const flush = () => {
    const t = cur.trim();
    if (t) parts.push(t);
    cur = '';
  };
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === ';') {
      flush();
      continue;
    }
    if (ch === ',') {
      let prev = i - 1;
      while (prev >= 0 && /\s/.test(raw[prev])) prev--;
      let next = i + 1;
      while (next < raw.length && /\s/.test(raw[next])) next++;
      const adjacentPlus = (prev >= 0 && raw[prev] === '+') || (next < raw.length && raw[next] === '+');
      if (!adjacentPlus && prev >= 0) {
        flush();
        continue;
      }
      cur += ch;
      continue;
    }
    if ((ch === 't' || ch === 'T') && raw.slice(i, i + 4).toLowerCase() === 'then') {
      const before = i === 0 ? '' : raw[i - 1];
      const after = i + 4 >= raw.length ? '' : raw[i + 4];
      if (!/[a-z0-9+]/i.test(before) && !/[a-z0-9+]/i.test(after) && cur.trim()) {
        flush();
        i += 3;
        continue;
      }
    }
    cur += ch;
  }
  flush();
  return parts;
}

export function describeCombo(combo: string): string {
  return combo
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/control/g, 'Ctrl')
    .replace(/\bctrl\b/g, 'Ctrl')
    .replace(/\bshift\b/g, 'Shift')
    .replace(/\balt\b/g, 'Alt')
    .replace(/\bwin\b/g, 'Win')
    .replace(/\benter\b/g, 'Enter')
    .replace(/\besc\b/g, 'Esc')
    .replace(/\btab\b/g, 'Tab')
    .replace(/\b([a-z])\b/g, (m) => m.toUpperCase());
}
