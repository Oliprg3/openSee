// Direct engine: drives any OpenAI-compatible or Anthropic provider through a tool-calling loop
// using the shared tool catalog and executor (executeTool). No OpenCode process involved.
import { MUTATING_TOOLS, stripToolPrefix, TOOL_DEFS } from '../../shared/tools';
import type { Mode, ToolCall } from '../../shared/types';
import { buildTaskPrompt } from '../prompt';
import { chat, LlmError, type LlmContentPart, type LlmMessage, type ResolvedProvider } from '../providers';
import { errorMessage, isStopError, type ToolRun } from '../tool-run';
import { captureInitialScreen, executeTool } from '../tools';

export interface DirectEngineCtx {
  checkpoint(): Promise<void>;
  isStopped(): boolean;
  isFinished(): boolean;
  onStop(cb: () => void): void;
  setActivity(text: string): void;
  /** A streaming text delta from the model (shown live in the panel). */
  streamDelta(delta: string): void;
  /** The current model turn finished streaming. */
  endStream(): void;
  addAssistantText(text: string, partId?: string): void;
  /** Latency of one model turn in milliseconds. */
  recordModel?(ms: number): void;
  /** Latency of tool execution in milliseconds. */
  recordTool?(ms: number): void;
}

export interface DirectRunOptions {
  provider: ResolvedProvider;
  model: string;
  task: string;
  mode: Mode;
  systemPrompt: string;
  maxSteps: number;
  run: ToolRun;
  /** Earlier conversation for a follow-up task (will be cloned and sanitized). */
  history?: LlmMessage[];
  /** Short recap of earlier turns to prepend to the task prompt (used by OpenCode). */
  recap?: string;
}

export interface DirectRunResult {
  finalText: string;
  /** Full conversation (history + this run) so the next follow-up can continue from it. */
  messages: LlmMessage[];
}

const STEP_TIMEOUT_MS = 180_000;
/** How many of the most recent screenshots stay in the conversation history. */
const KEEP_IMAGES = 1;
/** Old tool results keep only a short text summary, so the prompt stays small and fast. */
const KEEP_FULL_TOOL_TEXT = 2;
const OLD_TOOL_TEXT_CHARS = 220;
/** Most messages kept for follow-up context. */
const MAX_HISTORY_MESSAGES = 40;
/** Text that describes an action instead of taking it — nudged once to actually call the tool. */
const NARRATION_RE =
  /^(I'll|I will|Let me|Now I'll|Now let me|Clicking|Opening|Typing|Searching|Navigating|Pressing|Drawing|Scrolling|Next,? I'll|First,? I'll|Okay,? I'll|Alright,? I'll|I'm going to|I am going to)\b/i;

function cloneMessages(messages: LlmMessage[]): LlmMessage[] {
  try {
    return structuredClone(messages);
  } catch {
    try {
      return JSON.parse(JSON.stringify(messages)) as LlmMessage[];
    } catch {
      return [];
    }
  }
}

/**
 * Normalize a stored conversation for reuse as follow-up context: keep user turns and complete
 * assistant/tool groups, drop dangling tool calls, end on an assistant message, and trim to a
 * small number of messages starting at a user turn.
 */
export function sanitizeHistory(history: LlmMessage[], maxMessages = MAX_HISTORY_MESSAGES): LlmMessage[] {
  const raw = Array.isArray(history) ? history : [];
  const valid: LlmMessage[] = [];
  let i = 0;
  while (i < raw.length) {
    const m = raw[i];
    if (!m || typeof m !== 'object') {
      i++;
      continue;
    }
    if (m.role === 'user') {
      if (typeof m.content === 'string' || Array.isArray(m.content)) valid.push(m);
      i++;
      continue;
    }
    if (m.role === 'assistant') {
      const calls = Array.isArray(m.toolCalls) ? m.toolCalls.filter((c) => c && c.id) : [];
      let j = i + 1;
      const toolMsgs: Array<Extract<LlmMessage, { role: 'tool' }>> = [];
      while (j < raw.length && raw[j] && (raw[j] as LlmMessage).role === 'tool') {
        toolMsgs.push(raw[j] as Extract<LlmMessage, { role: 'tool' }>);
        j++;
      }
      if (calls.length) {
        const ids = new Set(calls.map((c) => c.id));
        const answered = new Set(toolMsgs.filter((tm) => ids.has(tm.toolCallId)).map((tm) => tm.toolCallId));
        if (calls.every((c) => answered.has(c.id))) {
          valid.push({ ...m, content: typeof m.content === 'string' ? m.content : '', toolCalls: calls });
          for (const tm of toolMsgs) if (ids.has(tm.toolCallId)) valid.push(tm);
        }
      } else if (typeof m.content === 'string' && m.content.trim()) {
        valid.push({ ...m, content: m.content, toolCalls: [] });
      }
      i = j;
      continue;
    }
    // Stray tool results (or unknown roles) are dropped.
    i++;
  }
  // The stored history must end with a complete assistant message (a new user turn follows it).
  while (valid.length) {
    const last = valid[valid.length - 1];
    if (last.role === 'tool') {
      valid.pop();
      continue;
    }
    if (last.role === 'assistant' && (!last.toolCalls || last.toolCalls.length === 0)) break;
    valid.pop();
  }
  if (valid.length <= maxMessages) return valid;
  let start = valid.length - maxMessages;
  while (start < valid.length && valid[start].role !== 'user') start++;
  if (start >= valid.length) start = valid.length - 1;
  const trimmed = valid.slice(start);
  while (trimmed.length) {
    const last = trimmed[trimmed.length - 1];
    if (last.role === 'assistant' && (!last.toolCalls || last.toolCalls.length === 0)) break;
    trimmed.pop();
  }
  return trimmed;
}

/** Tools whose result returns a fresh screenshot of the screen. */
function producesScreenshot(rawName: string): boolean {
  const n = stripToolPrefix(String(rawName || '').trim());
  return n === 'look' || n === 'wait' || n === 'batch' || MUTATING_TOOLS.has(n);
}

/** Tools that change the screen (safe to run without a follow-up shot when a later call takes one). */
function isVisualAction(rawName: string): boolean {
  const n = stripToolPrefix(String(rawName || '').trim());
  return n === 'wait' || n === 'batch' || MUTATING_TOOLS.has(n);
}

/** Trim text of old tool results (UIA trees, logs) to a compact summary. Returns count changed. */
export function compactOldToolText(messages: LlmMessage[], keep = KEEP_FULL_TOOL_TEXT, maxChars = OLD_TOOL_TEXT_CHARS): number {
  let seen = 0;
  let changed = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'tool') continue;
    seen++;
    if (seen > keep && m.text.length > maxChars) {
      m.text = m.text.slice(0, maxChars - 1) + '…';
      changed++;
    }
  }
  return changed;
}

/** Drop images from older tool results so long runs stay fast and cheap. Returns count dropped. */
export function pruneImages(messages: LlmMessage[], keep = KEEP_IMAGES): number {
  let seen = 0;
  let dropped = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'tool' || !m.image) continue;
    seen++;
    if (seen > keep) {
      delete m.image;
      if (!m.text.includes('older screenshot omitted')) {
        m.text = `${m.text} (older screenshot omitted — call look for a fresh one)`;
      }
      dropped++;
    }
  }
  return dropped;
}

const FOLLOW_UP_NOTE =
  '\n\nThis is a follow-up to the earlier conversation above. Continue from the current screen state and reuse what you already did; do not redo finished steps.';
const NARRATION_NUDGE =
  'You described what you are about to do but did not call any tool. Do it now by calling the tool directly ' +
  '(for example click, type, key, draw, batch, or finish if the task is really complete). Do not just describe it.';
const INITIAL_SCREEN_NOTE =
  '\n\nThe current screen is attached below (fresh screenshot + UI elements). You can act right now; call look only if you need a newer view.';

/**
 * Remove bulky/stale screenshots from a finished conversation before storing it for follow-ups:
 * tool images are dropped (a short note is added) and the initial user message keeps only its text.
 */
export function stripHistoryImages(messages: LlmMessage[]): LlmMessage[] {
  const out: LlmMessage[] = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      if (!m.image) {
        out.push(m);
        continue;
      }
      const { image: _image, ...rest } = m;
      const text = rest.text.includes('screenshot omitted')
        ? rest.text
        : `${rest.text} (screenshot omitted — a fresh one is attached to the next task)`;
      out.push({ ...rest, text });
      continue;
    }
    if (m.role === 'user' && Array.isArray(m.content)) {
      const text = m.content
        .filter((p): p is Extract<LlmContentPart, { type: 'text' }> => p.type === 'text')
        .map((p) => p.text)
        .join('\n\n')
        .replace(INITIAL_SCREEN_NOTE, '');
      out.push({ role: 'user', content: text || 'Task' });
      continue;
    }
    out.push(m);
  }
  return out;
}

export async function runDirectEngine(ctx: DirectEngineCtx, opts: DirectRunOptions): Promise<DirectRunResult> {
  const { run } = opts;
  const rawTaskPrompt = buildTaskPrompt(opts.task, opts.mode);
  const recap = (opts.recap || '').trim();
  const taskPrompt = recap ? `${recap}\n\n${rawTaskPrompt}` : rawTaskPrompt;
  const history = opts.history?.length ? sanitizeHistory(cloneMessages(opts.history)) : [];
  const followUpNote = history.length ? FOLLOW_UP_NOTE : '';
  const promptContent = `${taskPrompt}${followUpNote}`;
  let firstContent: LlmMessage & { role: 'user' } = { role: 'user', content: promptContent } as LlmMessage & { role: 'user' };
  // Fast start: attach the current screen to the first message so the first model turn can act.
  if (!ctx.isStopped()) {
    try {
      ctx.setActivity('Looking at the screen…');
      const initial = await captureInitialScreen(run);
      if (initial.image) {
        firstContent = {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `${promptContent}${INITIAL_SCREEN_NOTE}`,
            },
            { type: 'image', data: initial.image.data, mime: initial.image.mime },
          ],
        };
      }
    } catch {
      /* first look failed — the model can still call look itself */
    }
  }
  const messages: LlmMessage[] = [...history, firstContent];
  let finalText = '';
  let toolTurns = 0;
  let nudges = 0;
  let stopController: AbortController | null = null;
  ctx.onStop(() => {
    try {
      stopController?.abort();
    } catch {
      /* ignore */
    }
  });

  for (let step = 0; step < opts.maxSteps; step++) {
    if (ctx.isStopped() || ctx.isFinished()) return { finalText, messages };
    await ctx.checkpoint();
    pruneImages(messages);
    compactOldToolText(messages);
    ctx.setActivity('Thinking…');

    const controller = new AbortController();
    stopController = controller;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }, STEP_TIMEOUT_MS);

    let response;
    const modelStarted = Date.now();
    try {
      response = await chat({
        provider: opts.provider,
        model: opts.model,
        system: opts.systemPrompt,
        messages,
        tools: TOOL_DEFS,
        signal: controller.signal,
        onText: (delta) => {
          if (!ctx.isStopped()) ctx.streamDelta(delta);
        },
      });
    } catch (e) {
      ctx.endStream();
      stopController = null;
      if (ctx.isStopped()) return { finalText, messages };
      if (timedOut) {
        throw new LlmError(
          `${opts.provider.label} took too long to respond (over ${Math.round(STEP_TIMEOUT_MS / 1000)} s). ` +
            `Try again, pick a faster model, or use a lighter request.`,
        );
      }
      if (isStopError(e)) return { finalText, messages };
      if ((e as { name?: string } | null)?.name === 'AbortError') return { finalText, messages };
      throw e;
    } finally {
      clearTimeout(timer);
      stopController = null;
    }

    ctx.endStream();
    ctx.recordModel?.(Date.now() - modelStarted);
    if (ctx.isStopped()) return { finalText, messages };

    const text = (response.text || '').trim();
    const calls: ToolCall[] = Array.isArray(response.toolCalls) ? response.toolCalls : [];

    if (!calls.length) {
      // Sometimes a model replies "Let me click…" as plain text with no tool call after it already acted.
      // Nudge it once (in-memory only, never shown as an answer) to actually perform the next action.
      if (toolTurns > 0 && nudges === 0 && NARRATION_RE.test(text) && step + 1 < opts.maxSteps) {
        nudges++;
        messages.push({ role: 'assistant', content: response.text || '', toolCalls: [] });
        messages.push({ role: 'user', content: NARRATION_NUDGE });
        continue;
      }
      if (text) {
        finalText = text;
        ctx.addAssistantText(text);
      }
      messages.push({ role: 'assistant', content: response.text || '', toolCalls: [] });
      // The model answered without calling a tool — treat that as the final answer.
      if (!ctx.isFinished() && !ctx.isStopped()) {
        run.finish(text || 'The model returned an empty response.', text ? 'done' : 'failed');
      }
      return { finalText, messages };
    }

    if (text) {
      finalText = text;
      ctx.addAssistantText(text);
    }
    messages.push({ role: 'assistant', content: response.text || '', toolCalls: calls });
    toolTurns++;

    // Batching: a turn may contain many tool calls. They run in order, like one macro.
    // Intermediate actions skip their follow-up screenshot — the last visual call returns it.
    // When `finish` is in the same reply, no screenshot is needed at all: the run ends after it.
    let lastVisual = -1;
    for (let i = 0; i < calls.length; i++) {
      if (producesScreenshot(calls[i].name)) lastVisual = i;
    }
    const finishAt = calls.findIndex((c) => stripToolPrefix(String(c.name || '').trim()) === 'finish');
    if (finishAt >= 0) lastVisual = Math.max(lastVisual, finishAt);
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i];
      if (ctx.isStopped()) return { finalText, messages };
      if (ctx.isFinished()) break;
      await ctx.checkpoint();
      const skipShot = i < lastVisual && isVisualAction(call.name);
      let result;
      const toolStarted = Date.now();
      try {
        result = await executeTool(run, call.name, call.args, { skipShot });
      } catch (e) {
        if (isStopError(e) || ctx.isStopped()) return { finalText, messages };
        result = { text: `Error: ${errorMessage(e)}`, isError: true };
      }
      ctx.recordTool?.(Date.now() - toolStarted);
      if (ctx.isStopped()) return { finalText, messages };
      messages.push({
        role: 'tool',
        toolCallId: call.id,
        name: call.name,
        text: result.text,
        ...(result.image ? { image: result.image } : {}),
      });
    }
  }

  if (!ctx.isFinished() && !ctx.isStopped()) {
    run.finish(`Reached the step limit (${opts.maxSteps}) before the task was finished.`, 'blocked');
  }
  return { finalText, messages };
}
