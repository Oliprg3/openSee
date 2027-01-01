// Tool catalog shared by the direct engine (OpenAI / Anthropic function calling) and the
// MCP stdio server (OpenCode engine). Pure data: safe to import from Node and renderer-free code.

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const TOOL_DEFS: ToolDef[] = [
  {
    name: 'look',
    description:
      'Fresh full screenshot + foreground accessibility tree (unless includeUi is false), with screen size, ' +
      'cursor and UI elements. Each element line shows @ (x,y), the CENTER point to click in this screenshot. ' +
      'Coordinates for all tools refer to the most recent screenshot.',
    inputSchema: {
      type: 'object',
      properties: {
        includeUi: {
          type: 'boolean',
          description: 'Include the accessibility tree of the foreground window. Default true.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'zoom',
    description:
      'Magnify a region (x,y,w,h in latest-screenshot pixels) to read small text or icons; returns the zoomed ' +
      'image + UI tree. Coordinates refer to the ZOOMED image until the next action or look.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'Left edge of the region in the latest screenshot.' },
        y: { type: 'number', description: 'Top edge of the region in the latest screenshot.' },
        w: { type: 'number', description: 'Width of the region in screenshot pixels.' },
        h: { type: 'number', description: 'Height of the region in screenshot pixels.' },
      },
      required: ['x', 'y', 'w', 'h'],
      additionalProperties: false,
    },
  },
  {
    name: 'click',
    description:
      'Click (x,y) in the latest screenshot; pass a listed element\'s @ (x,y) center directly (clicks near a ' +
      'center snap to it). Give a short "target" for safety checks and the activity log. clicks:2 double-click, ' +
      'button:"right" context menu. Returns a fresh screenshot.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'X pixel in the most recent screenshot.' },
        y: { type: 'number', description: 'Y pixel in the most recent screenshot.' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button (default left).' },
        clicks: { type: 'integer', minimum: 1, maximum: 3, description: 'Number of clicks (default 1).' },
        target: { type: 'string', description: 'Short human description of what is being clicked.' },
      },
      required: ['x', 'y', 'target'],
      additionalProperties: false,
    },
  },
  {
    name: 'drag',
    description:
      'Drag the mouse from (fromX, fromY) to (toX, toY) in the most recent screenshot. Useful for selecting ' +
      'text, moving sliders, resizing panels or moving files. Returns a fresh screenshot.',
    inputSchema: {
      type: 'object',
      properties: {
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        durationMs: { type: 'integer', minimum: 80, maximum: 3000, description: 'How long the drag takes (default 320).' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        target: { type: 'string', description: 'Short description of what is being dragged.' },
      },
      required: ['fromX', 'fromY', 'toX', 'toY'],
      additionalProperties: false,
    },
  },
  {
    name: 'scroll',
    description:
      'Scroll the mouse wheel at (x,y) in the most recent screenshot (defaults to the current cursor position). ' +
      'Returns a fresh screenshot.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'integer', minimum: 1, maximum: 15, description: 'Wheel notches (default 3).' },
      },
      required: ['direction'],
      additionalProperties: false,
    },
  },
  {
    name: 'type',
    description:
      'Type text into the focused field (supports Unicode/newlines); pass x,y to click the field first. ' +
      'clear:true replaces existing text, submit:true presses Enter. Long text is pasted automatically. ' +
      'Returns a fresh screenshot.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The exact text to type.' },
        x: { type: 'number', description: 'Optional X pixel to click before typing.' },
        y: { type: 'number', description: 'Optional Y pixel to click before typing.' },
        target: { type: 'string', description: 'Optional short description of the field.' },
        clear: { type: 'boolean', description: 'Select all and delete existing content before typing (default false).' },
        submit: { type: 'boolean', description: 'Press Enter after typing to submit/search (default false).' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'key',
    description:
      'Press a key, shortcut or comma-separated sequence, e.g. "enter", "ctrl+s", "ctrl+l", "alt+tab", ' +
      '"ctrl+a, delete". repeat presses it several times. Optional "target" describes what it affects. ' +
      'Returns a fresh screenshot.',
    inputSchema: {
      type: 'object',
      properties: {
        combo: { type: 'string', description: 'Key, shortcut or comma-separated sequence like "enter", "ctrl+s", "ctrl+a, delete".' },
        repeat: { type: 'integer', minimum: 1, maximum: 25, description: 'How many times to press (default 1).' },
        target: { type: 'string', description: 'What this key press affects.' },
      },
      required: ['combo'],
      additionalProperties: false,
    },
  },
  {
    name: 'draw',
    description:
      'Draw with the mouse in a drawing app using latest-screenshot pixels. Shapes in order: "stroke" (freehand ' +
      'smoothed path), "line", "rect"/"ellipse" (x,y,w,h), "text" (label shown near x,y, not painted). Select ' +
      'the tool/brush/color in the app first. For a picture in Paint, use paint instead. Returns a fresh screenshot.',
    inputSchema: {
      type: 'object',
      properties: {
        shapes: {
          type: 'array',
          description: 'Shapes to draw, in order.',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['stroke', 'line', 'rect', 'ellipse', 'text'] },
              points: {
                type: 'array',
                description: 'For stroke: the path points. For line: start and end. For rect/ellipse: two opposite corners.',
                items: {
                  type: 'object',
                  properties: { x: { type: 'number' }, y: { type: 'number' } },
                  required: ['x', 'y'],
                },
              },
              x: { type: 'number', description: 'For rect/ellipse/text: X position (left or anchor).' },
              y: { type: 'number', description: 'For rect/ellipse/text: Y position (top or anchor).' },
              w: { type: 'number', description: 'For rect/ellipse: width.' },
              h: { type: 'number', description: 'For rect/ellipse: height.' },
              text: { type: 'string', description: 'For text: the label to show.' },
              smooth: { type: 'boolean', description: 'Smooth curves through stroke points (default true for stroke).' },
              closed: { type: 'boolean', description: 'Close the shape back to its start (rect/ellipse are always closed).' },
            },
            required: ['type'],
          },
        },
        target: { type: 'string', description: 'Short description of what is being drawn.' },
      },
      required: ['shapes'],
      additionalProperties: false,
    },
  },
  {
    name: 'paint',
    description:
      'Render a full-color picture IN CODE and paste it into Paint — no clicking colors or brush sizes. Use for ' +
      'ANY picture or scene. Write all shapes in ONE call in 0..1 coordinates (0,0 top-left; 1,1 bottom-right), ' +
      'background first, then big shapes, then details. Colors: hex or names (red, blue, skyblue, yellow, ' +
      'orange, purple, pink, brown, tan, gray, black, white…). "background" or "gradient" {top,bottom} sets the ' +
      'backdrop. Shapes: "rect" (x,y,w,h), "ellipse" (x,y,w,h or cx,cy,rx,ry), "circle" (cx,cy,r), "polygon" ' +
      '(points), "stroke"/"path" (points), "line" (x1,y1,x2,y2), "arc" (cx,cy,r/rx,ry + from,to degrees, ' +
      '0=right, 90=down). Shape options: fill, stroke, width (fraction of short side, default 0.012), alpha ' +
      '(0..1), color (fill for closed shapes, stroke for lines). Opens Paint and finds its canvas automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        background: { type: 'string', description: 'Background color (hex or name). Default white.' },
        gradient: {
          description: 'Background vertical gradient: {top: "#8fd3ff", bottom: "#eaf7ff"} or [top, bottom].',
          oneOf: [
            { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 2 },
            {
              type: 'object',
              properties: { top: { type: 'string' }, bottom: { type: 'string' } },
              required: ['top', 'bottom'],
              additionalProperties: false,
            },
          ],
        },
        shapes: {
          type: 'array',
          description:
            'Picture shapes in drawing order, in 0..1 unit coordinates. Example: {"type":"polygon","points":[[0.2,0.8],[0.5,0.2],[0.8,0.8]],"fill":"red","stroke":"darkred"}.',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['rect', 'ellipse', 'circle', 'polygon', 'stroke', 'path', 'line', 'arc'] },
              x: { type: 'number' },
              y: { type: 'number' },
              w: { type: 'number' },
              h: { type: 'number' },
              cx: { type: 'number' },
              cy: { type: 'number' },
              r: { type: 'number', description: 'circle: radius as a fraction of the width. arc: radius.' },
              rx: { type: 'number' },
              ry: { type: 'number' },
              x1: { type: 'number' },
              y1: { type: 'number' },
              x2: { type: 'number' },
              y2: { type: 'number' },
              points: {
                type: 'array',
                description: 'polygon/stroke/path: points as [x,y] pairs or {x,y} objects, in 0..1 units.',
                items: {
                  oneOf: [
                    { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
                    { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'] },
                  ],
                },
              },
              from: { type: 'number', description: 'arc start angle in degrees (0 = right, 90 = down).' },
              to: { type: 'number', description: 'arc end angle in degrees.' },
              fill: { type: 'string', description: 'Fill color (hex or name).' },
              stroke: { type: 'string', description: 'Outline / line color (hex or name).' },
              color: { type: 'string', description: 'Fill for closed shapes, stroke for lines and strokes.' },
              width: { type: 'number', description: 'Outline or stroke thickness as a fraction of the short side (default 0.012).' },
              alpha: { type: 'number', description: 'Opacity 0..1 (default 1).' },
              closed: { type: 'boolean', description: 'polygon/stroke: close the path back to its start.' },
            },
            required: ['type'],
          },
        },
        target: { type: 'string', description: 'What the picture shows, e.g. "a red dragon".' },
      },
      required: ['shapes'],
      additionalProperties: false,
    },
  },
  {
    name: 'annotate',
    description:
      'Draw ink OVER the user\'s screen: circle, arrow, box, caption or numbered marker. Marks float above every ' +
      'app, never block input, and are hidden from screenshots. Coordinates are latest-screenshot pixels. Shapes ' +
      'add by default; clear:true removes all, replace:true (or clear:true with shapes) redraws. Marks stay until ' +
      'cleared, replaced, or a new task starts. Returns immediately, no screenshot. Use draw inside a drawing app.',
    inputSchema: {
      type: 'object',
      properties: {
        shapes: {
          type: 'array',
          description: 'Annotations to draw, in order.',
          items: {
            type: 'object',
            properties: {
              type: {
                type: 'string',
                enum: ['circle', 'ellipse', 'rect', 'arrow', 'line', 'path', 'text', 'marker'],
                description:
                  'circle/ellipse around a region, rect box, arrow pointing at a target, line, path freehand stroke, ' +
                  'text caption near a point, marker numbered badge.',
              },
              x: { type: 'number', description: 'rect/circle: left edge of the bounding box. text/marker: anchor point x.' },
              y: { type: 'number', description: 'rect/circle: top edge of the bounding box. text/marker: anchor point y.' },
              w: { type: 'number', description: 'rect/circle: bounding box width in screenshot pixels.' },
              h: { type: 'number', description: 'rect/circle: bounding box height in screenshot pixels.' },
              cx: { type: 'number', description: 'circle: center x (instead of x + w).' },
              cy: { type: 'number', description: 'circle: center y (instead of y + h).' },
              r: { type: 'number', description: 'circle: radius (with cx, cy) for a perfect circle.' },
              rx: { type: 'number', description: 'circle: horizontal radius (with cx, cy).' },
              ry: { type: 'number', description: 'circle: vertical radius (with cx, cy).' },
              fromX: { type: 'number', description: 'arrow/line: start x.' },
              fromY: { type: 'number', description: 'arrow/line: start y.' },
              toX: { type: 'number', description: 'arrow/line: end x — the arrowhead points here.' },
              toY: { type: 'number', description: 'arrow/line: end y — the arrowhead points here.' },
              points: {
                type: 'array',
                description:
                  'path: the points {x, y} to connect in order (at least 2). circle/rect: two opposite corners. arrow/line: start and end.',
                items: {
                  type: 'object',
                  properties: { x: { type: 'number' }, y: { type: 'number' } },
                  required: ['x', 'y'],
                },
              },
              closed: { type: 'boolean', description: 'path: connect the last point back to the first.' },
              text: { type: 'string', description: 'text: the caption to show (keep it to a few words).' },
              label: {
                type: 'string',
                description: 'circle/rect/arrow/line/path: optional short caption chip shown beside the shape.',
              },
              n: { type: 'integer', minimum: 1, maximum: 999, description: 'marker: explicit number; omit to auto-number 1, 2, 3…' },
              color: {
                type: 'string',
                enum: ['coral', 'aqua', 'amber', 'violet', 'white', 'ink'],
                description: 'Ink color for this shape (default coral).',
              },
            },
            required: ['type'],
          },
        },
        color: {
          type: 'string',
          enum: ['coral', 'aqua', 'amber', 'violet', 'white', 'ink'],
          description: 'Default ink color for shapes that do not set their own (default coral).',
        },
        clear: {
          type: 'boolean',
          description: 'Remove all existing annotations first. With no shapes, just clears the screen.',
        },
        replace: { type: 'boolean', description: 'Remove existing annotations before drawing these shapes.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'open',
    description:
      'Open any app, file, folder or URL: plain name ("Chrome", "Calculator", "Paint", "Notepad"), URL or full ' +
      'path. Resolves Start Menu shortcuts, Store/UWP apps and aliases, launches, waits for the window, and ' +
      'returns a fresh screenshot. Never use the Run dialog or press Win+R to open apps.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'App name, file/folder path or URL to open (plain names like "Chrome" work).' },
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'batch',
    description:
      'Run predictable steps in ONE call as an ordered JSON list, without extra model turns. Only the last ' +
      'action returns a screenshot. Each step: {"tool": "click|drag|scroll|type|key|draw|open|wait", "args": {...}}.',
    inputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: 'Ordered list of actions to run.',
          items: {
            type: 'object',
            properties: {
              tool: { type: 'string', enum: ['click', 'drag', 'scroll', 'type', 'key', 'draw', 'open', 'wait'] },
              args: { type: 'object', description: 'Arguments for that tool.' },
            },
            required: ['tool', 'args'],
          },
        },
      },
      required: ['steps'],
      additionalProperties: false,
    },
  },
  {
    name: 'wait',
    description: 'Wait briefly for the screen to settle (e.g. an app is opening or a page is loading). Default 800 ms.',
    inputSchema: {
      type: 'object',
      properties: {
        ms: { type: 'integer', minimum: 200, maximum: 5000, description: 'Milliseconds to wait (default 800).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ask',
    description:
      'Ask the user a question and wait for their answer when something is ambiguous or needs information only ' +
      'they have (login, verification code, choice). Provide short options for multiple-choice answers.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Clear, short question for the user.' },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of suggested answers.',
        },
      },
      required: ['question'],
      additionalProperties: false,
    },
  },
  {
    name: 'finish',
    description:
      'End the task. Call this when the task is complete, blocked, or impossible. "summary" is shown to the ' +
      'user: a short, concrete description of what happened (or the answer to their question). You can put ' +
      'finish as the LAST call in the same reply as your final action(s) — they run first and finish ends the run.',
    inputSchema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Short summary of the result for the user.' },
        status: {
          type: 'string',
          enum: ['done', 'blocked', 'failed'],
          description: 'done (default), blocked (needs the user), or failed.',
        },
      },
      required: ['summary'],
      additionalProperties: false,
    },
  },
];

export const TOOL_NAMES = TOOL_DEFS.map((t) => t.name);
export const MUTATING_TOOLS = new Set(['click', 'drag', 'scroll', 'type', 'key', 'draw', 'paint', 'open']);
export const OPENCODE_TOOL_PREFIX = 'mcp__opensee__';

/** Normalize OpenCode's MCP tool naming (mcp__opensee__look) back to the raw tool name (look). */
export function stripToolPrefix(name: string): string {
  if (name.startsWith(OPENCODE_TOOL_PREFIX)) return name.slice(OPENCODE_TOOL_PREFIX.length);
  if (name.startsWith('opensee_')) return name.slice('opensee_'.length);
  if (name.startsWith('mcp__')) {
    const i = name.indexOf('__', 5);
    if (i > 0) return name.slice(i + 2);
  }
  return name;
}

/** Anthropic-style tool definitions. */
export function toAnthropicTools(): Array<{ name: string; description: string; input_schema: Record<string, unknown> }> {
  return TOOL_DEFS.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
}

/** OpenAI-style function definitions. */
export function toOpenAiTools(): Array<{ type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }> {
  return TOOL_DEFS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
}
