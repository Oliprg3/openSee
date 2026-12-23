// One-off: converts the old dark/blue "midnight glass" theme in src/renderer/styles.css
// to the clean white "paper" theme (white surfaces, near-black text, coral brand accent).
// Run: node scripts/retheme.mjs
import { readFileSync, writeFileSync } from 'node:fs';

const file = new URL('../src/renderer/styles.css', import.meta.url);
let css = readFileSync(file, 'utf8');

// 1) Indigo / sky rgba accent families -> neutral near-black at ~85% of the alpha.
css = css.replace(
  /rgba\((?:129, 140, 248|148, 163, 255|165, 180, 252|199, 210, 254|56, 189, 248|125, 211, 252|14, 165, 233|186, 230, 253|99, 179, 237|99, 102, 241|49, 46, 129|79, 70, 229|56, 132, 248), ([\d.]+)\)/g,
  (_m, a) => `rgba(24, 24, 27, ${(parseFloat(a) * 0.85).toFixed(3)})`,
);

// 2) White overlay/border alphas (on the old dark theme) -> black hairlines on white.
css = css.replace(
  /rgba\(255, 255, 255, (0\.0\d+|0\.1\d*|0\.2)\)/g,
  (_m, a) => `rgba(0, 0, 0, ${(parseFloat(a) * 0.8).toFixed(3)})`,
);

// 3) Solid dark panel backgrounds (alpha >= 0.6) -> white surfaces.
css = css.replace(/rgba\((\d{1,2}), (\d{1,2}), (\d{1,2}), (0\.[6-9]\d*|1(?:\.0+)?)\)/g, (m, r, g, b, a) => {
  if (+r > 40 || +g > 40 || +b > 40) return m;
  return `rgba(255, 255, 255, ${a})`;
});

// 4) Exact hex mappings.
const hex = new Map([
  // primary text
  ...['#dbe4ff', '#eef2ff', '#f8faff', '#e0e7ff', '#f0f4ff', '#f4f7ff', '#f5f7ff', '#f1f5ff', '#f2f5ff', '#edf1ff',
    '#e6ecff', '#e8edff', '#e8eeff', '#e9eeff', '#e2e9ff', '#d3dcf3', '#dce5fa', '#cdd7ee', '#c7d2e8', '#c7d2fe',
    '#c3cfea', '#c3cde4', '#b9c3dc', '#b6c3e2', '#b6c4e2', '#b3c0dd'].map((h) => [h.toLowerCase(), '#18181b']),
  // muted text
  ...['#93a3c4', '#8a97b8', '#8f9cbd', '#93a0be', '#9aa7c5', '#aab6d3', '#a9b6d4', '#a7b3cf', '#9fb0d4',
    '#97a4c4', '#8ea0c7', '#8fa0c4', '#909dbb', '#8c99b8', '#8e9bb9', '#8b97b5', '#8b98b8', '#8896b6',
    '#8794b4', '#8693b3', '#8592b2', '#808eac', '#7f8cab', '#7c8aaa', '#7683a3', '#7c89a8', '#6b7898',
    '#657293', '#6f7c9b'].map((h) => [h.toLowerCase(), '#6b7280']),
  // blue accents -> near-black (buttons / selected states become crisp black-on-white)
  ...['#a5b4fc', '#818cf8', '#60a5fa', '#93c5fd', '#bfdbfe', '#dbeafe', '#38bdf8', '#6366f1', '#4f8ff7',
    '#4f46e5', '#4338ca', '#1e1b4b', '#a9b6d4'].map((h) => [h.toLowerCase(), '#18181b']),
  // running/accent tones -> crab coral brand color
  ['#7dd3fc', '#e0574b'],
  ['#bae6fd', '#fbd3ce'],
  ['#e0f2fe', '#fdeae7'],
  // rose light text -> solid rose
  ['#fda4af', '#e11d48'],
  ['#fecdd3', '#e11d48'],
  ['#ffe4e6', '#fecdd3'],
  ['#4c0519', '#e11d48'],
  ['#451a03', '#b45309'],
  // dark neutrals -> light neutral
  ['#070910', '#f4f4f5'],
  ['#0b0e17', '#f4f4f5'],
  ['#0f1424', '#f4f4f5'],
]);
for (const [from, to] of hex) {
  css = css.split(from).join(to);
}

writeFileSync(file, css);
console.log('styles.css rethemed to white.');
