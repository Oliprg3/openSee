// Pure text helpers for streaming spoken replies: split streamed assistant text into
// speakable sentence chunks, diff streaming snapshots, and compare spoken text for dedupe.

/** Light cleanup of assistant text before speaking (markdown, code fences, links). */
export function cleanSpeechText(text: string): string {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' code block ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // Drop markdown list bullets/numbers and horizontal rules at the start of lines.
    .replace(/^[ \t]*(?:[-*+•]|\d+[.)])[ \t]+/gm, '')
    .replace(/^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, ' ')
    .replace(/[*_#>|~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Normalized form for checking whether streamed speech already covered a final summary. */
export function speechNorm(text: string): string {
  const raw = String(text ?? '').toLowerCase();
  try {
    return raw.replace(/[^\p{L}\p{N}]+/gu, '');
  } catch {
    return raw.replace(/[^a-z0-9]+/g, '');
  }
}

/**
 * Diff two snapshots of a streaming text buffer. Handles append-only growth and the runner's
 * rolling tail cap (where the start of the old snapshot scrolls off), flagging a reset when the
 * snapshot belongs to a brand-new turn.
 */
export function diffStreamText(prev: string, next: string): { delta: string; reset: boolean } {
  const p = String(prev ?? '');
  const n = String(next ?? '');
  if (!n) return { delta: '', reset: false };
  if (!p) return { delta: n, reset: false };
  if (n === p) return { delta: '', reset: false };
  if (n.startsWith(p)) return { delta: n.slice(p.length), reset: false };
  if (p.startsWith(n)) return { delta: '', reset: false };
  // Rolling tail cap: the snapshot is p + delta truncated from the left, so a long suffix of p
  // (almost all of it) is a prefix of n. Find the longest such overlap without slicing per try.
  const max = Math.min(p.length, n.length);
  const first = n.charCodeAt(0);
  for (let k = max; k >= 24; k--) {
    const off = p.length - k;
    if (p.charCodeAt(off) !== first) continue;
    let ok = true;
    for (let i = 1; i < k; i++) {
      if (p.charCodeAt(off + i) !== n.charCodeAt(i)) {
        ok = false;
        break;
      }
    }
    if (ok) return { delta: n.slice(k), reset: false };
  }
  return { delta: n, reset: true };
}

export interface SpeakableSplit {
  /** Complete, cleaned sentences ready to be spoken now. */
  chunks: string[];
  /** Incomplete trailing text that should wait for more stream input. */
  rest: string;
}

const ABBREV = new Set([
  'mr',
  'mrs',
  'ms',
  'dr',
  'prof',
  'sr',
  'jr',
  'st',
  'vs',
  'etc',
  'no',
  'fig',
  'dept',
  'est',
  'approx',
  'inc',
  'ltd',
  'co',
  'jan',
  'feb',
  'mar',
  'apr',
  'jun',
  'jul',
  'aug',
  'sep',
  'sept',
  'oct',
  'nov',
  'dec',
]);

function isAbbreviation(word: string): boolean {
  const w = word.replace(/^[("'“‘[]+/, '').toLowerCase();
  if (!w) return false;
  if (ABBREV.has(w)) return true;
  if (/^[a-z]$/.test(w)) return true; // initials like "J."
  if (/^\d{1,2}$/.test(w)) return true; // list numbers like "1."
  return false;
}

/**
 * Pull complete sentences out of a growing text buffer. Boundaries are `.`, `!`, `?`, `…`
 * (optionally followed by closing quotes/brackets) or a newline, but only once whitespace
 * follows so decimals, domains and abbreviations are not split. Long run-on text is cut at a
 * word boundary after `maxChars` so speech never waits indefinitely for punctuation.
 */
export function splitSpeakable(buffer: string, maxChars = 220): SpeakableSplit {
  const text = String(buffer ?? '');
  const limit = Math.max(40, maxChars);
  const chunks: string[] = [];
  let start = 0;
  let i = 0;
  const n = text.length;
  const flush = (endExclusive: number, nextStart: number): void => {
    const clean = cleanSpeechText(text.slice(start, endExclusive));
    if (clean) chunks.push(clean);
    start = nextStart;
  };
  while (i < n) {
    const ch = text[i];
    if (ch === '\n') {
      flush(i, i + 1);
      i = start;
      continue;
    }
    if (i - start >= limit) {
      let cut = text.lastIndexOf(' ', i);
      if (cut <= start) cut = Math.min(n, start + limit);
      flush(cut, cut);
      while (start < n && /\s/.test(text[start])) start++;
      i = start;
      continue;
    }
    if (ch === '.' || ch === '!' || ch === '?' || ch === '…') {
      let j = i + 1;
      while (j < n && (text[j] === '.' || text[j] === '!' || text[j] === '?' || text[j] === '…')) j++;
      while (j < n && /["'”’)\]]/.test(text[j])) j++;
      if (j >= n) break; // wait for look-ahead (more text or flush)
      if (/\s/.test(text[j])) {
        let boundary = true;
        if (ch === '.' && j === i + 1) {
          const before = text.slice(start, i);
          const m = /([A-Za-z0-9]+)$/.exec(before);
          const word = m ? m[1] : '';
          if (word && isAbbreviation(word)) boundary = false;
          // Decimal like 3. 14 (unlikely after whitespace) or "No. 5": treat short numbers as abbreviations.
          if (/\d$/.test(before) && /^\d/.test(text.slice(j).trimStart())) boundary = false;
        }
        if (boundary) {
          flush(j, j);
          while (start < n && /\s/.test(text[start])) start++;
          i = start;
          continue;
        }
      }
    }
    i++;
  }
  return { chunks, rest: text.slice(start) };
}
