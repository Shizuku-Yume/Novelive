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

When reading a favorite novel, it's easy to picture the characters standing right there, speaking their lines. Novelive is a desktop app built to turn that feeling into a playable visual novel. Adapt a book with the **Novelive Agent** crew and playtest each chapter as it's published, or open a shared `.novelive` package and read offline.

## What It Does

- **Create**: Import a novel, try a short passage first, then let the crew produce the script, character sprites, backgrounds, CGs, and stage direction. Choose which steps need your approval and refine scenes in the built-in editor.
- **Play**: Open shared `.novelive` story packages offline with no setup or API keys required.
- **Enter the story**: Play a character from the book or one of your own and change what happens next. This needs a language model.

The interface supports English, Simplified Chinese, Traditional Chinese, and Japanese, with Light, Dark, and System themes.

## Getting Started

Download the installer for your platform from [GitHub Releases](https://github.com/Shizuku-Yume/Novelive/releases) (Windows x64, macOS Apple Silicon, or Linux x64). On the welcome screen, choose your interface language, then select **Create** or **Just play**. You can also select **Skip setup**.

### Play a Story

Double-click a `.novelive` file or choose **Library → Import package**. Select **Install in library**, then **Install package**. Novelive keeps a local copy, so moving or deleting the original file won't interrupt playback.

### Adapt Your Own Novel

1. Open **Settings → Models and providers**. Add your providers and API keys under **Providers**, then assign models under **Role models**.
2. In **Library → New work**, import your manuscript and choose a **Workflow** preset. To check the result before committing, select **Preview Sample**: pick a passage, read it as text, and add artwork if you like. Writing, artwork, and full production each use model quota.
3. Select **Start production** and track chapters in **Studio**. Your workflow determines which steps pause for review. To adjust it for this work, open **Work settings → Production stages**.
4. Playtest published chapters while the crew works on the rest: open **Script**, choose **Live preview**, then go full screen. While playtesting, use **Ask the crew** to discuss a line or request a change. **Review playback** in Studio points you to lines where the staging may be off.
5. In **Studio**, select **Export & share** to create a `.novelive` package.

Once you open an existing project in Novelive 0.4.0, you can no longer open it in 0.3.8. See the [changelog](./CHANGELOG.md) for details.

## Features

### Offline `.novelive` Player

- **Ready out of the box**: Requires no API keys or configuration. Double-click a file or import it in-app with an isolated local copy.
- **Expressive visual stage**: Renders layered backgrounds, transparent character sprites, CGs, foregrounds, camera movement, particles, and visual filters.
- **Music and ambience**: Scenes can play the creator's music and rain, wind, crowd, fire, or night insects, all offline. Turn ambience on in playback settings.
- **Rich text presentation**: Distinguishes dialogue, inner monologue, narration, and captions, with custom text styles, ruby annotations, pauses, and adjustable pacing.
- **Enter the story**: In your own projects or installed packages, play as a character from the book or one you create, start from any scene, and change what happens next. Branch from an earlier line, speak to someone privately, or turn a storyline into a side story. Requires a language model.
- **Comfortable reading and saves**: Includes autoplay, skip-read, backlog jump-back, hide UI, font size and speed controls, quick saves, manual saves, cross-chapter rollback, and chapter replay. When you update a package, saves that still match a line carry over. Unmatched saves are kept separately and can't be loaded in the new version.

### Novelive Agent Adaptation

- **Broad format support and series hierarchy**: Imports TXT, EPUB, Markdown, DOCX, and text-based PDF files. Projects follow a Series → Volume → Work → Chapter structure so sequels can share characters and worldbuilding.
- **Crew conversations**: In Studio, select any of the seven crew roles to open a chat: Producer, Archivist, Writer, Reviewer, Director, Painter, or Art supervisor.
- **Organized visual assets**: Keeps character outfits, expressions, locations, and CGs structured, with built-in local HD upscaling and background removal so character sprites sit cleanly on stage.
- **Script editor and conversational refinement**: Edit lines, narration, expressions, and text styling directly, save writing rules, jump between the script and source text, or ask the crew to rewrite a scene or redraw an illustration. Rules the crew suggests apply only after you approve them.
- **Staging and review**: In **Live preview**, select lines and tell the director what looks wrong. Choose which new images to draw, confirm the count and compare the result with the original before adding it to your draft. **Review playback** lets you work through several findings in order.
- **Background production and flexible export**: Supports work queues, system tray background operation, sleep prevention, and crash recovery. Export by work, volume, or entire series as `.novelive` (source text is optional and off by default). To edit a supported package, import it as a **Separate project**.

### Models & Usage

- **Multiple AI providers**: Connect OpenAI-compatible, OpenAI Responses, and Anthropic providers, fetch and test models, and match model metadata automatically.
- **Role-based assignment**: Assign different models to crew roles or specific production steps as needed.
- **Local key security and usage**: API keys are stored encrypted locally and masked in the interface. **Usage** shows requests, tokens, cache reads, and images by work, chapter, model, or role. **Book usage** in Studio adds up one work's images, rejected candidates, and tokens per production step. Neither shows prices; check your provider for charges.

## Creation Workflow

```mermaid
flowchart LR
  A["Import Book"] --> B["Choose Workflow"]
  B --> C["Studio<br/>Production & Review"]
  C <--> D["Crew Conversations"]
  C --> E["Playtest Published Chapters"]
  E --> F["Refine Scenes"]
  F --> C
  C --> G["Export .novelive<br/>Work / Volume / Series"]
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

- [Changelog](./CHANGELOG.md) (new entries: English first, then Simplified Chinese)
- [Work Format](./docs/work-format.md) (Chinese): the `.novelive` package and script language

## License

Licensed under the [GNU Affero General Public License v3.0 (GNU AGPL-3.0)](./LICENSE).
