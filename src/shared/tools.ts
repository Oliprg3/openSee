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
      'Look at the screen. Takes a fresh screenshot of the whole desktop and, unless includeUi is false, ' +
      'reads the accessibility tree of the foreground window. Returns the screenshot image plus the screen ' +
      'size, cursor position, foreground window, and UI elements. Each UI element line shows @ (x,y) — the ' +
      'CENTER point to click in this screenshot. Coordinates for click/drag/scroll/type always refer to the most recent screenshot.',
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
      'Zoom into a region of the most recent screenshot to read small text, icons, toolbar buttons or controls ' +
      'clearly. Pass x, y, w, h in pixels of the latest screenshot (a small box around what you want to inspect). ' +
      'Returns a magnified high-resolution screenshot of just that region plus its accessibility tree. ' +
      'After zoom, x/y coordinates for other tools refer to the ZOOMED image until the next action or look.',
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
      'Click at pixel (x,y) of the most recent screenshot. For anything listed in the UI elements, pass the ' +
      'element\'s @ (x,y) center directly (clicks near a control\'s center snap to its exact center). Always give ' +
      'a short "target" describing what you are clicking (e.g. "Send button" or "File menu") — it is used for ' +
      'safety checks and the activity log. Use clicks: 2 for a double-click, button: "right" for a context menu. ' +
      'Returns a fresh screenshot after the UI settles.',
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
      'Type text with the keyboard into the focused field. Supports newlines, tabs, accents and Unicode. ' +
      'Pass x,y to click that field first. Use clear:true to select-all and replace what is already in the field, ' +
      'and submit:true to press Enter right after typing (send a message, run a search). Long text is pasted ' +
      'automatically. Returns a fresh screenshot.',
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
      'Press a key, shortcut or short key sequence, e.g. "enter", "ctrl+s", "alt+tab", "esc", "f5", "ctrl+shift+t", ' +
      '"ctrl+l", "alt+f4", "ctrl+a". Set repeat to press it several times (e.g. combo "down", repeat: 3). For a sequence in ' +
      'one call use a comma: "ctrl+a, delete" or "down, down, enter". Give a short "target" describing what it ' +
      'affects when relevant (e.g. "Send message" for Enter in a chat box). Returns a fresh screenshot after the UI settles.',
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
      'Draw with the mouse on screen (Paint, a whiteboard, a canvas app, etc.). Pass one or more shapes in pixel ' +
      'coordinates of the most recent screenshot, drawn in order in one smooth motion: "stroke" (freehand path ' +
      'through points, smoothed into curves), "line" (two points), "rect" or "ellipse" (a bounding box x,y,w,h), ' +
      'and "text" (a short on-screen label shown near x,y while drawing — not painted into the canvas). Select the ' +
      'right drawing tool in the app first (e.g. click the brush). To paint a picture in Paint, use paint instead. ' +
      'Returns a fresh screenshot.',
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
      'Paint a full-color picture in Paint (or the current drawing canvas) from a small picture script. OpenSee ' +
      'renders the shapes to a crisp colored image IN CODE and pastes it into Paint, so you never click colors ' +
      'or brush sizes. Use this for ANY picture or scene (a dragon, a spaceship, a castle, a dog…): write all ' +
      'shapes in ONE call in 0..1 unit coordinates (x=0 is left edge, x=1 is right edge, y=0 is top, y=1 is bottom). ' +
      'Order matters: background first, then big shapes, then details. Colors: hex ("#e03131") or names (red, green, ' +
      'blue, skyblue, yellow, orange, purple, pink, brown, tan, gray, black, white…). Draw the background with ' +
      '"background" or a "gradient" {top, bottom}. Shapes: "rect" (x,y,w,h), "ellipse" (x,y,w,h or cx,cy,rx,ry), ' +
      '"circle" (cx,cy,r), "polygon" (points + fill), "stroke"/"path" (points + stroke + width), "line" ' +
      '(x1,y1,x2,y2), "arc" (cx,cy,r or rx,ry + from,to in degrees, 0=right, 90=down). Each shape takes fill, ' +
      'stroke (outline color), width (outline thickness as a fraction of the short side, default 0.012) and alpha ' +
      '(0..1). "color" sets fill for closed shapes and stroke for lines. It opens Paint and finds its canvas by ' +
      'itself. Returns a fresh screenshot.',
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
      'Draw ink annotations OVER the user\'s screen for the user to see: circle a control, point an arrow at something, ' +
      'box a region, write a short caption, or number steps. The marks float above every app, never block the mouse or ' +
      'keyboard, and are hidden from your own screenshots. Coordinates are pixels of the most recent screenshot. By ' +
      'default shapes are added to the annotations already shown; clear:true removes them all, and clear:true or ' +
      'replace:true with shapes replaces everything with just these. Marks stay on screen until cleared, replaced, or ' +
      'a new task starts. Returns immediately with no screenshot. Use draw instead to paint inside a drawing app.',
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
      'The right way to open any app, file, folder or URL on the computer. Pass a plain name ("Chrome", ' +
      '"Calculator", "Paint", "Notepad", "Settings", "Task Manager", "Spotify"), a URL ("https://example.com" ' +
      'or "example.com"), or a full path ("C:\\\\Users\\\\me\\\\Documents\\\\report.pdf"). It resolves Start Menu ' +
      'shortcuts, Store/UWP apps and common app aliases by itself, launches the app, and waits for its window ' +
      'to appear before returning a fresh screenshot. Never use the Run dialog or press Win+R to open apps.',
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
      'Run several actions in ONE call as an ordered JSON list. Use it to batch predictable steps (for example: ' +
      'click a field, type text, press enter) without extra model turns. Only the final action returns a screenshot. ' +
      'Each step is {"tool": "click|drag|scroll|type|key|draw|open|wait", "args": { ...same args as that tool... }}.',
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
      'Ask the human user a question and wait for their answer. Use this when something is ambiguous, when you ' +
      'need information only the user has (login, verification code, which option to choose), or before doing ' +
      'something you are unsure about. Provide short options when a multiple-choice answer fits.',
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
