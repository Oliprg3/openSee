# openSee

A fast, minimalist Windows desktop agent overlay: **See it. Say it. Done.**

openSee watches your screen, understands plain-language tasks, and acts on your desktop — clicking, typing, scrolling, drawing, opening apps and the web — while staying out of the way as a lightweight always-on-top overlay.

## Setup

openSee runs from source. You need Windows 10/11 (x64), Node.js 20+ and npm, PowerShell, and the .NET Framework `csc.exe` (it ships with Windows).

```powershell
git clone https://github.com/Oliprg3/openSee.git
cd openSee
npm install
npm run build:helper
npm start
```

`npm run build:helper` compiles the C# desktop helper. `npm start` builds the app and opens it.

### Connect a model

On the first launch, open **Settings** and pick one engine:

- **Direct engine** — **Settings > Models & Providers**, then add a provider. Enter its base URL (for example `https://api.openai.com/v1` or `https://api.anthropic.com`) and your API key. Then pick a model.
- **OpenCode engine** (default) — install the OpenCode command line: `npm i -g opencode-ai`. Then pick a model in **Settings > OpenCode**.

### Use it

- `Ctrl+Shift+Space` — open or close the overlay.
- Type a task in the overlay. Choose **Act**, **Dry run** or **Guide**.
- `Ctrl+Alt+V` — start or stop voice input.
- `Ctrl+Shift+Q` — quit openSee.

### Build your own `.exe` (optional)

```powershell
npm run dist
```

The installer and the portable build go into `release/`. The build is not code-signed. If Windows SmartScreen warns you, choose **More info > Run anyway**.

## Features

- **Two engines** — a built-in Direct engine (any OpenAI-compatible or Anthropic provider) and the OpenCode engine.
- **Act / Dry run / Guide** — let openSee act, preview a plan without touching anything, or highlight exactly where to click.
- **Risk & ask gates** — risky actions wait for approval; openSee can pause and ask you a question mid-task.
- **Pause / resume / stop**, follow-up sessions, history and settings.
- **Voice / hands-free** input and a global hotkey.
- **Fast local actions** — simple, deterministic tasks (open an app, type, press keys, web search, mailto) run locally with zero model calls.
- **On-screen ink annotations** that float above every app, never block input and stay out of screenshots.
- **Screenshot privacy** — openSee hides its own windows before every capture.

## Requirements

- Windows 10/11 (x64)
- Node.js 20+ and npm
- .NET Framework `csc.exe` (ships with Windows) to build the desktop helper
- PowerShell (for the helper build script)

## Scripts

| Command | What it does |
| --- | --- |
| `npm run build:helper` | Compiles the C# desktop helper into `resources/bin/` |
| `npm run build` | Helper + main/preload/MCP bundles + renderer |
| `npm run typecheck` | TypeScript check (no emit) |
| `npm test` | Vitest unit test suite |
| `npm run dev` / `npm start` | Build and launch the Electron app |
| `npm run benchmark` | Helper latency benchmark (run after `build:helper`) |
| `npm run dist` | Package Windows NSIS + portable builds into `release/` |

## Latency design

openSee is built to feel immediate on **every** model, including after switching models:

- **Overlapped observation** — the C# helper's `observe` command captures the screenshot on one thread while walking the UI Automation tree on an MTA worker against the same precomputed geometry, then overlays window info. One helper round trip replaces `shot` + `uia` + `info`.
- **Lighter default screenshots** — 1024 px / quality 64 for look and action follow-ups; zoom crops stay sharp at 1280 px / quality 85.
- **Tighter UIA budgets** — 60 elements / depth 12 / 160 ms for `look`, 40 / 10 / 120 ms after actions; single-read property collection.
- **Faster helper timing** — shorter cursor, click, type, key, drag and draw pacing, cached JPEG encoder, bilinear downscaling, immediate foreground polling.
- **Forced tool calling with learned fallback** — providers that support it must return a tool call (`tool_choice: "required"` / `{ type: "any" }`); a rejection is remembered per provider+model and falls back to `auto` for the rest of the session.
- **Lowest reasoning effort with a fallback ladder** — each model family asks for its lowest effort (or none), steps down / omits it when rejected, and remembers the accepted level. Unknown models are probed at `low`. OpenRouter gets `reasoning.exclude` + `sort: "latency"`; Anthropic gets prompt caching and `output_config.effort`.
- **Connection pre-warm** — a best-effort `OPTIONS` request warms DNS/TLS/keep-alive while the first screenshot is captured.
- **Smart routing + deterministic fast path** — short single direct commands and quick messaging route to the fast model; simple open/type/key/search/email tasks skip the model entirely.
- **Batched model output** — `finish` in the same reply as the last action, `batch` tool, compact UI trees with element centers.

Run `node scripts/benchmark.mjs --compare benchmarks/baseline-before.json` to reproduce the helper-level measurements (see `benchmarks/`).

## Architecture

```
src/
  main/            Electron main process
    engine/        direct agent loop, OpenCode engine, deterministic fast path
    providers/     OpenAI-compatible + Anthropic clients, effort ladder, pre-warm
    tools.ts       tool executor shared by Direct engine and MCP bridge
    runner.ts      per-run orchestration, proxy helper (focus/hide/observe), routing
    helper.ts      JSON-over-stdio client for the desktop helper
    main.ts        wiring: store, windows, tray, hotkey, voice, IPC
  preload/         context-isolated renderer bridge
  renderer/        React UI (overlay, settings, guide, ink, cursor, ring)
  shared/          types, tool schemas, keys, risk rules, ink model
  mcp/             MCP server bridging OpenCode engine tools to the app
helper/Desktop.cs  C# desktop helper (capture, UIA, input, windows, open)
tests/             Vitest tests with pure fakes (no Electron or real desktop needed)
scripts/           helper build, node bundle, icons, benchmark
```

## Tests

```powershell
npm run typecheck
npm test
```

## License

MIT
