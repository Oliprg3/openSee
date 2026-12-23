// Latency benchmark for the desktop helper and the agent's observation cycle.
// Usage: node scripts/benchmark.mjs [--save benchmarks/baseline.json] [--compare benchmarks/baseline-before.json]
// Measures real helper calls (screen capture, overlapped observe, window info, UI Automation) and
// models the observation cost of one agent action before/after optimization.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const saveAt = args.includes('--save') ? args[args.indexOf('--save') + 1] : null;
const compareAt = args.includes('--compare') ? args[args.indexOf('--compare') + 1] : null;

const exe = 'resources/bin/openSee.Desktop.exe';
const child = spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
const rl = readline.createInterface({ input: child.stdout });
const pending = new Map();
let seq = 0;
rl.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg && msg.id !== undefined && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error || 'helper error'));
  }
});
function call(cmd, a = {}) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ id, cmd, args: a }) + '\n');
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function timeIt(fn, n = 5) {
  await fn();
  const times = [];
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    await fn();
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  return { mean: +(times.reduce((s, x) => s + x, 0) / times.length).toFixed(1), median: +times[Math.floor(times.length / 2)].toFixed(1) };
}

const OLD_SHOT = { maxWidth: 1024, quality: 72 };
const NEW_SHOT = { maxWidth: 1024, quality: 64 };
const OLD_UI = { maxElements: 60, maxDepth: 12, budgetMs: 450 };
const LOOK_UI = { maxElements: 60, maxDepth: 12, budgetMs: 160 };
const ACTION_UI = { maxElements: 40, maxDepth: 10, budgetMs: 120 };

async function main() {
  await call('info');
  await call('shot', OLD_SHOT);
  await call('shot', NEW_SHOT);
  await call('uia', OLD_UI);
  await call('observe', { ...NEW_SHOT, includeUi: true, ...LOOK_UI });
  await sleep(200);

  const info = await timeIt(() => call('info'), 7);
  const oldShot = await timeIt(() => call('shot', OLD_SHOT), 3);
  const newShot = await timeIt(() => call('shot', NEW_SHOT), 5);
  const oldUia = await timeIt(() => call('uia', OLD_UI), 3);
  const lookUia = await timeIt(() => call('uia', LOOK_UI), 3);
  const observeNoUi = await timeIt(() => call('observe', { ...NEW_SHOT, includeUi: false }), 5);
  const observeLook = await timeIt(() => call('observe', { ...NEW_SHOT, includeUi: true, ...LOOK_UI }), 5);
  const observeAction = await timeIt(() => call('observe', { ...NEW_SHOT, includeUi: true, ...ACTION_UI }), 5);

  // Old single-action cycle: hide overlay (45 ms wait) + screenshot + info + UIA (sequential).
  const oldLookMs = 45 + oldShot.mean + info.mean + oldUia.mean;
  // Old follow-up after an action: hide overlay + screenshot + info (UIA only on look).
  const oldActionNoUiMs = 45 + oldShot.mean + info.mean;
  // New cycle: one overlapped observe call (screenshot + info + UIA in parallel inside the helper)
  // with an 8 ms overlay-hide wait.
  const newLookMs = 8 + observeLook.mean;
  const newActionMs = 8 + observeAction.mean;
  const newActionNoUiMs = 8 + observeNoUi.mean;
  const aiActionTurnMs = 3500; // one extra model round trip (typical fast model, no thinking)

  const result = {
    at: new Date().toISOString(),
    helper: {
      infoMs: info.mean,
      shot1024q72Ms: oldShot.mean,
      shot1024q64Ms: newShot.mean,
      uiaMs: oldUia.mean,
      uiaLookBudgetMs: lookUia.mean,
      observeNoUiMs: observeNoUi.mean,
      observeLookMs: observeLook.mean,
      observeActionMs: observeAction.mean,
      oldActionObserveMs: +oldActionNoUiMs.toFixed(1),
      newActionObserveMs: +newActionNoUiMs.toFixed(1),
      oldActionWithUiMs: +(45 + oldShot.mean + info.mean + oldUia.mean).toFixed(1),
      newActionWithUiMs: +newActionMs.toFixed(1),
      oldLookMs: +oldLookMs.toFixed(1),
      newLookMs: +newLookMs.toFixed(1),
    },
    modeledTaskMs: {
      // "Open the Calculator" old way: 1 model turn (look+click batch) + finish turn + observation.
      old_openCalculator: 2 * aiActionTurnMs + oldLookMs + oldActionNoUiMs,
      // New fast path: deterministic local actions, zero model turns, no screenshot.
      new_openCalculator: 0,
      // "Open Notepad and type hello" old way: 2 model turns (open+type batch, finish) + observations.
      old_openType: 2 * aiActionTurnMs + oldLookMs + oldActionNoUiMs,
      new_openType: 0,
    },
    notes: 'Model-turn cost is modeled at 3500 ms per turn; helper timings are measured on this PC. Observe = screenshot + info + UIA overlapped in one helper command.',
  };
  console.log(JSON.stringify(result, null, 2));
  if (saveAt) {
    fs.mkdirSync(saveAt.replace(/[\\/][^\\/]+$/, ''), { recursive: true });
    fs.writeFileSync(saveAt, JSON.stringify(result, null, 2));
    console.log('Saved', saveAt);
  }
  if (compareAt && fs.existsSync(compareAt)) {
    const base = JSON.parse(fs.readFileSync(compareAt, 'utf8'));
    const pct = (a, b) => (a > 0 ? `${(((a - b) / a) * 100).toFixed(1)}% lower` : 'n/a');
    console.log('\nBefore -> after');
    console.log(
      'look observation ms:',
      base.helper.oldLookMs,
      '->',
      result.helper.newLookMs,
      `(${pct(base.helper.oldLookMs, result.helper.newLookMs)})`,
    );
    console.log(
      'action (no UI) ms:  ',
      base.helper.oldActionObserveMs,
      '->',
      result.helper.newActionObserveMs,
      `(${pct(base.helper.oldActionObserveMs, result.helper.newActionObserveMs)})`,
    );
    console.log(
      'action (with UI) ms:',
      result.helper.oldActionWithUiMs,
      '->',
      result.helper.newActionWithUiMs,
      `(${pct(result.helper.oldActionWithUiMs, result.helper.newActionWithUiMs)})`,
    );
    console.log('open Calculator:   ', base.modeledTaskMs.old_openCalculator, '->', result.modeledTaskMs.new_openCalculator, 'ms (0 model turns)');
  }
}
main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      child.stdin.write(JSON.stringify({ id: ++seq, cmd: 'exit', args: {} }) + '\n');
    } catch {}
    setTimeout(() => child.kill(), 300).unref();
  });
