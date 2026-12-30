// Deterministic local planner: handles simple, predictable tasks without any AI call.
// Pure functions (testable). Returns null when the task needs the AI agent.
import { parseKeyCombo } from '../../shared/keys';

export interface FastAction {
  name: 'open' | 'type' | 'key' | 'wait';
  args: Record<string, unknown>;
}

const MAX_STEPS = 5;

function cleanTarget(raw: string): string | null {
  let t = raw.trim().replace(/^["'“”]+|["'“”.]+$/g, '').trim();
  t = t.replace(/^(?:the|my)\s+/i, '');
  if (!t) return null;
  if (/^(?:a|an)\s/i.test(t)) return null;
  // "the file in notepad", "this text to ..." — too complex for the fast path.
  if (/\s(?:in|to|from|for|with|that|which|using|about|into)\s/i.test(t)) return null;
  if (t.length > 120) return null;
  if (t.split(/\s+/).length > 4) return null;
  // Bare domains and URLs open in the browser.
  if (/^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?$/i.test(t)) return `https://${t}`;
  return t;
}

const QUICK_COMMS_RE =
  /\b(telegram|whatsapp|instagram|insta|gmail|outlook|email|e-mail|mail|dm|direct message|text message|message|reply|compose|send)\b/i;

/** True when the task is a quick chat or email action that should use the fastest path. */
export function isQuickCommsTask(task: string): boolean {
  const t = String(task ?? '').trim();
  if (!t) return false;
  if (/\b(telegram|whatsapp|instagram|insta|gmail|outlook|mail app|webmail)\b/i.test(t)) return true;
  if (/\b(e-?mail|message|text|dm|reply|compose)\b/i.test(t) && /\b(to|saying|say|about|subject|send|write|reply)\b/i.test(t)) return true;
  return /\bsend\b/i.test(t) && /\b(message|text|mail)\b/i.test(t) && QUICK_COMMS_RE.test(t);
}

function parseEmail(s: string): FastAction | null {
  // Only explicit email addresses can be turned into a mailto link without AI.
  const m = /^(?:send\s+(?:an?\s+)?(?:e-?mail|mail)|e-?mail|mail)\s+(?:to\s+)?([^\s,]+@[^\s,]+)(.*)$/i.exec(s);
  if (!m) return null;
  const to = m[1].trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return null;
  const rest = m[2].trim().replace(/^[,;:]+/, '').trim();
  const q: string[] = [];
  let subject = '';
  let body = rest;
  if (rest) {
    const sm = /^(?:about|with\s+subject|subject)\s+(.+?)(?=\s+(?:saying|body|that\s+says)\s+|$)/i.exec(rest);
    if (sm) {
      subject = sm[1].trim();
      body = rest.slice(sm[0].length).trim().replace(/^(?:saying|body|that\s+says)\s*/i, '').trim();
    } else {
      body = rest.replace(/^(?:saying|body|that\s+says|:)\s*/i, '').trim();
    }
  }
  if (subject) q.push(`subject=${encodeURIComponent(subject)}`);
  if (body) q.push(`body=${encodeURIComponent(body)}`);
  const query = q.length ? `?${q.join('&')}` : '';
  return { name: 'open', args: { target: `mailto:${to}${query}` } };
}

const SEARCH_URL = 'https://www.google.com/search?q=';
const SEARCH_PREFIX_RE = /^(?:search\s+(?:(?:google|the\s+web|online)\s+)?for|look\s+up|lookup|google)\s+(.+)$/i;

/** Normalize a spoken/typed search phrase into a safe query, or null when it is too messy. */
function cleanSearchQuery(raw: string): string | null {
  let q = raw
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/[.!;,]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (q.length < 2 || q.length > 120) return null;
  if (/[\r\n\t\\<>]/.test(q)) return null;
  if (q.includes('/')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(q)) return null;
  if (/^www\./i.test(q)) return null;
  return q;
}

/** Plan a deterministic web search ("search for …", "google …", "look up …"), else null. */
function parseSearch(s: string): FastAction | null {
  const m = SEARCH_PREFIX_RE.exec(s);
  if (!m) return null;
  const q = cleanSearchQuery(m[1]);
  if (!q) return null;
  // A bare "google X" needs at least two words; reject one-word lookups like "google x".
  const bareGoogle = /^google\b/i.test(s);
  if (bareGoogle && q.split(/\s+/).length < 2) return null;
  return { name: 'open', args: { target: `${SEARCH_URL}${encodeURIComponent(q)}` } };
}

// A trailing "and click …" / "and summarize …" turns a search phrase into a multi-step task.
const FOLLOW_ON_COMMAND_RE =
  /;|\bthen\b|\band\s+(?:click|tap|press|type|open|launch|start|go\s+to|goto|visit|close|scroll|drag|move|select|copy|paste|cut|save|hit|refresh|reload|wait|finish|summari[sz]e|compare|explain|tell|show|give|list|choose|pick|find|analy[sz]e|read|review|report|recommend|rank|write|answer|translate|send|book|buy|order)\b/i;

// Site scoped searches resolve straight to the site's own results page (no AI call).
const SITE_SEARCH_BASES: Record<string, string> = {
  youtube: 'https://www.youtube.com/results?search_query=',
  amazon: 'https://www.amazon.com/s?k=',
  wikipedia: 'https://en.wikipedia.org/w/index.php?search=',
  wiki: 'https://en.wikipedia.org/w/index.php?search=',
  github: 'https://github.com/search?q=',
  reddit: 'https://www.reddit.com/search/?q=',
  maps: 'https://www.google.com/maps/search/?api=1&query=',
  'google maps': 'https://www.google.com/maps/search/?api=1&query=',
};
const SITE_NAMES = 'google\\s+maps|youtube|amazon|wikipedia|wiki|github|reddit|maps';
const SITE_SEARCH_RE = new RegExp(`^(?:search\\s+(${SITE_NAMES})\\s+for|(${SITE_NAMES})\\s+search\\s+for)\\s+(.+)$`, 'i');
const SEARCH_ON_SITE_RE = new RegExp(`^search\\s+for\\s+(.+?)\\s+on\\s+(${SITE_NAMES})$`, 'i');
const MAPS_DIRECTIONS_RE = /^(?:directions?(?:\s+to)?|(?:google\s+)?maps?(?:\s+for|\s+of)?|map\s+of)\s+(.+)$/i;

/** Map a site name to its search-results URL builder. */
export function siteSearchBase(site: string): string | null {
  return SITE_SEARCH_BASES[String(site ?? '').toLowerCase().replace(/\s+/g, ' ').trim()] || null;
}

/** Plan a site-scoped search ("search youtube for cats", "search for cats on amazon"), else null. */
function parseSiteSearch(s: string): FastAction | null {
  const a = SITE_SEARCH_RE.exec(s);
  if (a) {
    const base = siteSearchBase(a[1] || a[2]);
    const q = cleanSearchQuery(a[3]);
    return base && q ? { name: 'open', args: { target: `${base}${encodeURIComponent(q)}` } } : null;
  }
  const b = SEARCH_ON_SITE_RE.exec(s);
  if (b) {
    const base = siteSearchBase(b[2]);
    const q = cleanSearchQuery(b[1]);
    return base && q ? { name: 'open', args: { target: `${base}${encodeURIComponent(q)}` } } : null;
  }
  return null;
}

/** Plan map lookups / directions ("directions to Rome", "map of Paris"), else null. */
function parseMaps(s: string): FastAction | null {
  const m = MAPS_DIRECTIONS_RE.exec(s);
  if (!m) return null;
  const q = cleanSearchQuery(m[1]);
  if (!q) return null;
  return { name: 'open', args: { target: `${SITE_SEARCH_BASES.maps}${encodeURIComponent(q)}` } };
}

// Single-step clipboard / editing / browser shortcuts that need no screen reading.
const SHORTCUT_KEYS: Array<[RegExp, string]> = [
  [/^save(?:\s+(?:it|changes|the\s+(?:document|page)))?$/i, 'ctrl+s'],
  [/^copy(?:\s+(?:this|that|it|the\s+selection|text))?$/i, 'ctrl+c'],
  [/^paste(?:\s+(?:this|that|it|here|text))?$/i, 'ctrl+v'],
  [/^cut(?:\s+(?:this|that|it|the\s+selection|text))?$/i, 'ctrl+x'],
  [/^select\s+all(?:\s+text)?$/i, 'ctrl+a'],
  [/^undo(?:\s+(?:that|this|it|the\s+last\s+change))?$/i, 'ctrl+z'],
  [/^redo(?:\s+(?:that|this|it))?$/i, 'ctrl+y'],
  [/^(?:refresh|reload)(?:\s+(?:the\s+)?(?:page|browser|screen))?$/i, 'f5'],
  [/^(?:open\s+(?:a\s+)?)?new\s+tab$/i, 'ctrl+t'],
  [/^close\s+(?:this\s+|the\s+|current\s+)?tab$/i, 'ctrl+w'],
  [/^(?:next\s+window|switch\s+(?:window|app|application))$/i, 'alt+tab'],
  [/^close\s+(?:this\s+|the\s+|current\s+)?window$/i, 'alt+f4'],
  [/^(?:go\s+)?back$/i, 'alt+left'],
  [/^(?:go\s+)?forward$/i, 'alt+right'],
];

function parseShortcut(s: string): FastAction | null {
  for (const [re, combo] of SHORTCUT_KEYS) {
    if (re.test(s)) return { name: 'key', args: { combo } };
  }
  return null;
}

const KEY_REPEAT_RE = /^(?:press|hit|tap)\s+(.+?)\s+(?:(\d+)\s+times|twice)$/i;

/** Plan a single direct command (key press, typing, opening, searching, shortcut), else null. */
function parseSegment(seg: string): FastAction | null {
  const s = seg.trim().replace(/[.!?]+$/g, '').trim();
  if (!s) return null;

  const email = parseEmail(s);
  if (email) return email;

  // Site-scoped searches / maps must win over a generic web search ("search for X on youtube").
  const siteSearch = parseSiteSearch(s);
  if (siteSearch) return siteSearch;
  const maps = parseMaps(s);
  if (maps) return maps;

  // Web searches are deterministic: build the search URL locally instead of asking a model.
  const search = parseSearch(s);
  if (search) return search;

  const shortcut = parseShortcut(s);
  if (shortcut) return shortcut;

  const open = /^(?:open|launch|start|go to|goto|visit|browse to)\s+(.+)$/i.exec(s);
  if (open) {
    const target = cleanTarget(open[1]);
    return target ? { name: 'open', args: { target } } : null;
  }

  const type = /^(?:type|write|enter|say)\s+(.+)$/i.exec(s);
  if (type) {
    let text = type[1].trim();
    // Strip one pair of surrounding quotes when the model/user quoted the text.
    const m = /^(["'])([\s\S]*)\1$/.exec(text);
    if (m) text = m[2];
    if (!text) return null;
    return { name: 'type', args: { text } };
  }

  const repeated = KEY_REPEAT_RE.exec(s);
  if (repeated) {
    const combo = repeated[1].trim().replace(/^the\s+/i, '').replace(/\s+key$/i, '').trim();
    const count = repeated[2] ? Number(repeated[2]) : 2;
    if (!combo || !Number.isFinite(count) || count < 1) return null;
    const parsed = parseKeyCombo(combo);
    if (parsed.error || !parsed.vks.length) return null;
    const n = Math.max(1, Math.min(25, Math.round(count)));
    return n > 1 ? { name: 'key', args: { combo, repeat: n } } : { name: 'key', args: { combo } };
  }

  const key = /^(?:press|hit|tap)\s+(.+)$/i.exec(s);
  if (key) {
    const combo = key[1].trim().replace(/^the\s+/i, '').replace(/\s+key$/i, '').trim();
    if (!combo) return null;
    const parsed = parseKeyCombo(combo);
    if (parsed.error || !parsed.vks.length) return null;
    return { name: 'key', args: { combo } };
  }

  const wait = /^wait(?:\s+for)?(?:\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?)?)?$/i.exec(s);
  if (wait) {
    const n = wait[1] ? Number(wait[1]) : 800;
    const unit = (wait[2] || 'ms').toLowerCase().startsWith('s') ? 1000 : 1;
    const ms = Math.max(200, Math.min(3000, Math.round(n * unit)));
    return { name: 'wait', args: { ms } };
  }

  return null;
}

/** Turn a simple task into an ordered list of tool actions, or null when AI is needed. */
export function planFastTask(task: string): FastAction[] | null {
  const raw = String(task ?? '').trim();
  if (!raw || raw.length > 160) return null;
  if (/[?]/.test(raw)) return null;
  // A search phrase can legitimately contain "and" or commas ("cheap flights, hotels and cars"),
  // so try the whole request as one search before splitting it into multiple actions.
  if (/^(?:search\b|look\s+up\b|lookup\b|google\s|maps?\b|directions?\b)/i.test(raw) && !FOLLOW_ON_COMMAND_RE.test(raw)) {
    const cleaned = raw.replace(/[.!]+$/g, '').trim();
    const site = parseSiteSearch(cleaned);
    if (site) return [site];
    const maps = parseMaps(cleaned);
    if (maps) return [maps];
    const whole = parseSearch(cleaned);
    if (whole) return [whole];
  }
  const parts = raw
    .split(/\s*(?:;|,|\band then\b|\bthen\b|\band\b)\s*/i)
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length || parts.length > MAX_STEPS) return null;
  const actions: FastAction[] = [];
  for (const part of parts) {
    const a = parseSegment(part);
    if (!a) return null;
    actions.push(a);
  }
  return actions;
}

const DIRECT_ACTION_RE =
  /^(?:double[-\s]?click|right[-\s]?click|click|tap|press|type|enter|open|launch|start|go\s+to|goto|visit|close|scroll|drag|move|select|copy|paste|cut|save|hit|refresh|reload)\b/i;
const CONNECTOR_RE = /\b(?:and|then|after|before|while)\b|[;,]/i;
const EXPLORATORY_RE =
  /\b(?:what|why|how|which|where|who|tell\s+me|explain|summari[sz]e|compare|analy[sz]e|choose|decide|plan|figure|research|find|inspect|review|read|search)\b/i;

/** A short single command with one direct verb ("click the Send button") needs no heavy model. */
function isSingleDirectAction(t: string): boolean {
  if (CONNECTOR_RE.test(t)) return false;
  if (t.split(/\s+/).length > 10) return false;
  if (!DIRECT_ACTION_RE.test(t)) return false;
  return !EXPLORATORY_RE.test(t);
}

/**
 * Estimate task difficulty for model routing: 'low' for short, direct tasks and
 * 'high' for multi-step, visual or reasoning-heavy tasks.
 */
export function taskComplexity(task: string): 'low' | 'high' {
  const t = String(task ?? '').trim();
  if (!t) return 'low';
  // Messaging and email tasks must be fast: send them to the fast model when one is set.
  if (isQuickCommsTask(t) && t.length <= 200) return 'low';
  if (t.length > 90 || t.split(/\s+/).length > 16) return 'high';
  if (isSingleDirectAction(t)) return 'low';
  if (
    /\b(then|after|before|scroll|drag|search|find|summari[sz]e|explain|compare|choose|select|fill|form|dialog|menu|settings|tab|browser|download|upload|install|login|log in|sign in|click|double|right-click|inspect|read|tell me|what|why|how|draw|paint|edit|move|resize|create|delete|send|reply|email|message)\b/i.test(
      t,
    )
  ) {
    return 'high';
  }
  return 'low';
}
