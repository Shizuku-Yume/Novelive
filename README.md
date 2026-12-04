<div align="center">
  <img src="./apps/desktop/assets/icons/linux/256x256.png" width="96" height="96" alt="Novelive" />
  <h1>Novelive</h1>
  <p>Turn novels into playable visual novels with character sprites, backgrounds, CGs, and stage direction, or open shared <code>.novelive</code> stories offline.</p>

  <p>
    <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
  </p>

  <p>
    <a href="https://github.com/Shizuku-Yume/Novelive/releases">
      <img src="https://img.shields.io/github/v/release/Shizuku-Yume/Novelive?include_prereleases&style=flat-square&label=Release" alt="Release" />
    </a>
    <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4a5568?style=flat-square" alt="Platforms" />
    <img src="https://img.shields.io/badge/Electron-45-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron" />
    <img src="https://img.shields.io/badge/React-19-20232A?style=flat-square&logo=react&logoColor=61DAFB" alt="React" />
    <img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
    <a href="./LICENSE">
      <img src="https://img.shields.io/badge/License-AGPL--3.0-blue?style=flat-square" alt="License" />
    </a>
  </p>

  <p>
    <a href="#what-it-does">What It Does</a> ·
    <a href="#getting-started">Getting Started</a> ·
    <a href="#features">Features</a> ·
    <a href="#creation-workflow">Creation Workflow</a> ·
    <a href="#tech-stack">Tech Stack</a> ·
    <a href="#local-development-and-packaging">Local Development and Packaging</a>
  </p>
</div>

When reading a favorite novel, it's easy to picture the characters standing right there, speaking their lines. Novelive is a desktop app built to turn that feeling into a playable visual novel. Import a book and **Novelive Agent** handles the script adaptation and artwork while you step in at two quick checkpoints, or open a shared `.novelive` package and start reading right away.

## What It Does

- **Create**: Import a novel and let Novelive Agent build out character sprites, backgrounds, CGs, scripts, and stage direction, pausing twice for your sign-off. You can refine any scene afterward in the built-in editor.
- **Play**: Open shared `.novelive` story packages offline with no setup or API keys required.

The interface supports English, Simplified Chinese, Traditional Chinese, and Japanese, with Light, Dark, and System themes.

## Getting Started

Download the installer for your platform from [GitHub Releases](https://github.com/Shizuku-Yume/Novelive/releases) (Windows x64, macOS Apple Silicon, or Linux x64). On first launch, the welcome screen lets you choose between **Create** and **Play**.

### Play a Story

Double-click a `.novelive` file or import it inside the app. Novelive keeps an isolated local copy, so moving or deleting the original file won't interrupt playback.

### Adapt Your Own Novel

1. Open **Settings → Models**, add your model providers, and assign models to roles.
2. Create a project and import your manuscript, reviewing the book info and chapter splits if needed.
3. The agent reads through the book to build a story bible and glossary per volume, then pauses at **Checkpoint 1** for you to confirm key visuals and main character designs.
4. Once Chapter 1 is ready, it pauses at **Checkpoint 2** so you can playtest it before clicking **Continue production**.
5. Remaining chapters finish in the background. Edit any scene whenever you like, then export your work as a `.novelive` package.

## Features

### Offline `.novelive` Player

- **Ready out of the box**: Requires no API keys or configuration. Double-click a file or import it in-app with an isolated local copy.
- **Expressive visual stage**: Renders layered backgrounds, transparent character sprites, CGs, foregrounds, camera movement, particles, and visual filters.
- **Rich text presentation**: Distinguishes dialogue, inner monologue, narration, and captions, with custom text styles, ruby annotations, pauses, and adjustable pacing.
- **Comfortable reading and saves**: Includes autoplay, skip-read, backlog jump-back, hide UI, font size and speed controls, quick save, save slots, cross-chapter rollback, chapter replay, and automatic save migration when updating a package.

### Novelive Agent Adaptation

- **Broad format support and series hierarchy**: Imports TXT, EPUB, Markdown, DOCX, and text-based PDF files. Projects follow a Series → Volume → Work → Chapter structure so sequels can share characters and worldbuilding.
- **Full-book understanding with two stops**: Previews every chapter and builds a per-volume story bible and glossary, pausing only for main character designs and key visuals, then again for a playable Chapter 1 preview before finishing the rest in the background.
- **Organized visual assets**: Keeps character outfits, expressions, locations, and CGs structured, with built-in local HD upscaling and background removal so character sprites sit cleanly on stage.
- **Script editor and conversational refinement**: Edit lines, narration, expressions, and text styling directly, save writing rules, jump between the script and source text, or ask the Agent to rewrite a scene or redraw an illustration.
- **Background production and flexible export**: Supports work queues, system tray background operation, sleep prevention, and crash recovery. Export by work, volume, or entire series as `.novelive` (source text is excluded by default, with an option to include it), and re-import exported packages anytime for editing.

### Models & Usage

- **Multiple AI providers**: Connect OpenAI-compatible, OpenAI Responses, and Anthropic providers, fetch and test models, and match model metadata automatically.
- **Role-based assignment**: Assign different models to core creative roles or specific production steps as needed.
- **Local key security and cost tracking**: API keys are stored encrypted locally and masked in the interface. The Usage view tracks token consumption and estimated cost per work, stage, and model.

## Creation Workflow

```mermaid
flowchart LR
  A["Import Book<br/>TXT / EPUB / MD / DOCX / PDF"] --> B["Full-Book Preview<br/>Per-Volume Bible & Glossary"]
  B --> C["Checkpoint 1<br/>Key Visuals & Main Characters"]
  C --> D["Produce Chapter 1<br/>Script & Visual Assets"]
  D --> E["Checkpoint 2<br/>Playtest Chapter 1"]
  E --> F["Background Production<br/>Remaining Chapters"]
  F --> G["Editor Refinement<br/>Scene Rewrites & Redraws"]
  G --> H["Export .novelive<br/>Work / Volume / Series"]
```

## Tech Stack

| Area | Stack |
| --- | --- |
| Desktop & Build | Electron 45, electron-vite 6, Vite 7, electron-builder 26, electron-updater |
| Frontend UI | React 19, TypeScript 5.9, React Router 6, CSS Modules, lucide-react, i18next / react-i18next, Fontsource (bundled offline fonts) |
| Stage & Editor | PixiJS 8 (`pixi-filters`), CodeMirror 6, `@assistant-ui/react`, Streamdown |
| Agent & Model Runtime | `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-schema`, OpenAI SDK, `js-tiktoken` |
| Vision & Local Inference | `sharp` (libvips), `upscayl-ncnn` (`ncnn-vulkan` with Real-ESRGAN Anime / AnimeVideoV3 / 4x-NMKD-YandereNeo), ONNX Runtime (`onnxruntime-node` + U²-NetP) |
| Storage, Parsing & Packaging | `node:sqlite` (Node 24 built-in), `yauzl` / `yazl` (streaming `.novelive` packages), `pdfjs-dist` / `parse5` / `saxes` / `mdast-util-from-markdown` / `@zip.js/zip.js` |
| Tooling & Testing | pnpm 12 Workspaces, Biome, Stylelint, Vitest, Playwright |

## Local Development and Packaging

### Prerequisites

- Node.js `24.22.3`
- pnpm `12.21.0`
- On Linux, `patchelf` (≥ `0.19`) and `binutils` are required for `tools/patch-sharp.mjs` during `postinstall`.
- On Linux, the E2E suite additionally needs `xvfb`, `x11-utils` (`xprop` / `xdpyinfo`) and `openbox`: minimize / maximize / input focus are window-manager-mediated, and on a bare Xvfb server they are silent no-ops whose assertions time out. The test displays use a 1920x1080 virtual screen, which must be larger than every window size asserted in the suite (a frameless window exactly covering the screen gets shrunk by one pixel per axis).

### Commands

```bash
# Install dependencies
pnpm install --frozen-lockfile

# Start Electron dev mode
pnpm dev

# Start browser dev mode via WebSocket bridge
pnpm dev:web

# Build the desktop app
pnpm build

# Run typecheck, Biome / Stylelint, and the Vitest suite
pnpm check

# Run checks in offline replay mode
NL_REPLAY=strict pnpm check

# Build and run Playwright E2E tests
pnpm test:e2e

# Fetch local upscayl-ncnn binaries for dev if testing upscaling
# (packaging scripts fetch them automatically)
node tools/upscale/fetch.mjs
```

Build native installers on the target OS:

```bash
pnpm --filter @novelive/desktop run package:linux
pnpm --filter @novelive/desktop run package:windows
pnpm --filter @novelive/desktop run package:macos
```

### Repository Structure

| Path | Responsibility |
| --- | --- |
| `apps/desktop` | Electron main process, preload, tray notifications, auto-update, and packaging config |
| `packages/ui` | Shared React UI, player controls, and multi-language localization |
| `packages/creator` | Novelive Agent creation pipeline, model routing, scheduling, and local vision pipeline |
| `packages/player` | PixiJS 8 visual novel stage renderer |
| `packages/format` | `.novelive` package format, `.nvs` script parser, and streaming codec |
| `tools/` | Dev bridge, icon/license/upscale scripts, packaging, and evaluation tools |

## Documentation

The changelog and architecture/design documents below are currently written in Chinese:

- [Changelog](./CHANGELOG.md) (Chinese)
- [Product Overview](./docs/product.md) (Chinese)
- [UX & Flows](./docs/ux.md) (Chinese)
- [Creation Pipeline](./docs/creation-pipeline.md) (Chinese)
- [Visual Pipeline](./docs/visuals.md) (Chinese)
- [Work Format & Projects](./docs/work-format.md) (Chinese)
- [Story Bible & Glossary](./docs/bible.md) (Chinese)
- [Player](./docs/player.md) (Chinese)
- [Architecture](./docs/architecture.md) (Chinese)
- [Agent Runtime](./docs/agent-runtime.md) (Chinese)

## License

Licensed under the [GNU Affero General Public License v3.0 (GNU AGPL-3.0)](./LICENSE).
