// Risk assessment for actions an agent wants to perform. Used for ask-before-risky-actions
// and for "approve every action" mode. Pure functions, shared by direct and OpenCode engines.

import type { RiskAssessment, RiskContext } from './risk-types';
import { splitKeySequence } from './keys';
export type { RiskAssessment, RiskContext } from './risk-types';

const RISKY_WORDS = [
  'send',
  'submit',
  'delete',
  'remove',
  'erase',
  'discard',
  'trash',
  'pay',
  'payment',
  'purchase',
  'buy',
  'checkout',
  'order',
  'place order',
  'transfer',
  'withdraw',
  'deposit',
  'donate',
  'publish',
  'post',
  'tweet',
  'share',
  'upload',
  'install',
  'uninstall',
  'format',
  'factory reset',
  'reset',
  'shutdown',
  'shut down',
  'restart',
  'sign out',
  'log out',
  'logout',
  'deactivate',
  'subscribe',
  'unsubscribe',
  'confirm',
  'approve',
  'accept',
  'agree',
  'allow',
  'grant',
  'decline',
  'block',
  'report',
  'book',
  'reserve',
  'overwrite',
  'permanently',
  'close account',
  'cancel subscription',
  'reply all',
  'save changes',
  'pay now',
];

const RISKY_PATTERN = new RegExp(
  '\\b(' +
    RISKY_WORDS.slice()
      .sort((a, b) => b.length - a.length)
      .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+'))
      .join('|') +
    ')\\b',
  'i',
);

// Shortcut combos that are consequential on their own.
const RISKY_COMBOS: Record<string, string> = {
  'alt+f4': 'closes the active window (unsaved work may be lost)',
  'shift+delete': 'permanently deletes without using the Recycle Bin',
  'ctrl+shift+delete': 'clears browsing data',
  'win+l': 'locks the screen',
};

export function normalizeTarget(target: unknown): string {
  return typeof target === 'string' ? target.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
}

export function matchRiskyText(text: string): string | null {
  if (!text) return null;
  const m = text.match(RISKY_PATTERN);
  return m ? m[0].toLowerCase().replace(/\s+/g, ' ') : null;
}

export function assessClickRisk(args: Record<string, unknown>, ctx?: RiskContext): RiskAssessment {
  const target = normalizeTarget(args.target);
  const element = ctx?.elementName || '';
  const haystack = [target, element].filter(Boolean).join(' ');
  const word = matchRiskyText(haystack);
  if (word) {
    const label = target || element || 'this element';
    return {
      risky: true,
      reason: `"${word}" looks like a consequential or hard-to-undo action`,
      key: `click:${word}`,
      label,
    };
  }
  return { risky: false, reason: '', key: '', label: target };
}

export function normalizeCombo(combo: string): string {
  const parts = combo
    .toLowerCase()
    .replace(/\s+/g, '')
    .split('+')
    .filter(Boolean)
    .map((p) => {
      if (p === 'control') return 'ctrl';
      if (p === 'cmd' || p === 'command' || p === 'meta' || p === 'super') return 'win';
      if (p === 'return') return 'enter';
      if (p === 'escape') return 'esc';
      if (p === 'del') return 'delete';
      return p;
    });
  // canonical modifier order
  const order = ['ctrl', 'alt', 'shift', 'win'];
  const mods = parts.filter((p) => order.includes(p)).sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const keys = parts.filter((p) => !order.includes(p));
  return [...mods, ...keys].join('+');
}

export function assessKeyRisk(args: Record<string, unknown>, ctx?: RiskContext): RiskAssessment {
  const raw = typeof args.combo === 'string' ? args.combo : '';
  const target = normalizeTarget(args.target);
  const parts = splitKeySequence(raw);
  const combos = (parts.length ? parts : [raw]).map((c) => normalizeCombo(c)).filter(Boolean);
  for (const combo of combos) {
    if (RISKY_COMBOS[combo]) {
      return {
        risky: true,
        reason: `"${combo}" ${RISKY_COMBOS[combo]}`,
        key: `key:${combo}`,
        label: target || combo,
      };
    }
  }
  const keys = combos.reduce<string[]>((all, c) => all.concat(c.split('+')), []);
  if (keys.includes('enter') || keys.includes('delete') || keys.includes('backspace')) {
    const haystack = [target, ctx?.focusedName || ''].filter(Boolean).join(' ');
    const word = matchRiskyText(haystack);
    if (word) {
      const label = combos.join(', ');
      return {
        risky: true,
        reason: `pressing "${label}" may "${word}"`,
        key: `key:${label}:${word}`,
        label: target || label,
      };
    }
  }
  return { risky: false, reason: '', key: '', label: target || combos.join(', ') || raw };
}

export function assessActionRisk(
  tool: string,
  args: Record<string, unknown>,
  ctx?: RiskContext,
): RiskAssessment {
  if (tool === 'click') return assessClickRisk(args, ctx);
  if (tool === 'key') return assessKeyRisk(args, ctx);
  return { risky: false, reason: '', key: '', label: normalizeTarget(args.target) };
}

/** Key for "approve every action" mode, grouping repeats of the same target. */
export function confirmAllKey(tool: string, args: Record<string, unknown>): RiskAssessment {
  const label =
    normalizeTarget(args.target) ||
    (typeof args.combo === 'string' ? normalizeCombo(args.combo) : '') ||
    (typeof args.text === 'string' ? `type "${args.text.slice(0, 32)}"` : '') ||
    (typeof args.direction === 'string' ? `scroll ${args.direction}` : '') ||
    (typeof args.target === 'string' ? args.target.slice(0, 40) : '') ||
    tool;
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return {
    risky: true,
    reason: 'You asked OpenSee to approve every action before it happens',
    key: `${tool}:${slug}`,
    label,
  };
}
