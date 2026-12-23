// One-off follow-up patches for the white retheme (surfaces the first pass skipped).
import { readFileSync, writeFileSync } from 'node:fs';
const file = new URL('../src/renderer/styles.css', import.meta.url);
let css = readFileSync(file, 'utf8');

const pairs = [
  [':focus-visible { outline: 2px solid rgba(255, 255, 255, 0.637); outline-offset: 2px; }',
   ':focus-visible { outline: 2px solid rgba(224, 87, 75, 0.8); outline-offset: 2px; }'],
  ['color: #18181b;\r\n  background: linear-gradient(180deg, rgba(24, 24, 27, 0.340), rgba(24, 24, 27, 0.221));\r\n  border-color: rgba(24, 24, 27, 0.272);',
   'color: #fff;\r\n  background: #18181b;\r\n  border-color: #18181b;'],
  ['.chipLight { background: rgba(24, 24, 27, 0.102); border-color: rgba(24, 24, 27, 0.238); color: #fbd3ce; }',
   '.chipLight { background: rgba(224, 87, 75, 0.12); border-color: rgba(224, 87, 75, 0.35); color: #e0574b; }'],
  ['.chipLight:hover { background: rgba(24, 24, 27, 0.187); border-color: rgba(24, 24, 27, 0.425); color: #fdeae7; }',
   '.chipLight:hover { background: rgba(224, 87, 75, 0.18); border-color: rgba(224, 87, 75, 0.5); color: #c7402f; }'],
  ['background: linear-gradient(90deg, rgba(24, 24, 27, 0.187), rgba(24, 24, 27, 0.068));\r\n  border-color: rgba(24, 24, 27, 0.221);',
   'background: rgba(24, 24, 27, 0.055);\r\n  border-color: rgba(24, 24, 27, 0.221);'],
  ['background: linear-gradient(180deg, rgba(24, 30, 54, 0.82), rgba(255, 255, 255, 0.78));',
   'background: rgba(255, 255, 255, 0.92);'],
  ['background: linear-gradient(180deg, rgba(24, 24, 27, 0.119), rgba(24, 24, 27, 0.043) 55%, rgba(255, 255, 255, 0.7));',
   'background: rgba(24, 24, 27, 0.045);'],
  ['background: linear-gradient(180deg, rgba(24, 24, 27, 0.128), rgba(255, 255, 255, 0.7));',
   'background: rgba(24, 24, 27, 0.05);'],
  ['background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.680), rgba(24, 24, 27, 0.595), transparent);',
   'background: linear-gradient(90deg, transparent, rgba(224, 87, 75, 0.7), rgba(224, 87, 75, 0.45), transparent);'],
  ['background: linear-gradient(90deg, transparent, rgba(24, 24, 27, 0.595), rgba(24, 24, 27, 0.510), transparent);',
   'background: linear-gradient(90deg, transparent, rgba(224, 87, 75, 0.75), rgba(224, 87, 75, 0.55), transparent);'],
];
for (const [from, to] of pairs) {
  if (!css.includes(from)) console.warn('NOT FOUND:', from.slice(0, 70).replace(/\r?\n/g, '\\n'));
  css = css.split(from).join(to);
}
writeFileSync(file, css);
console.log('patched.');
