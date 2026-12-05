# bible-ui-craft — 设定集模型与界面返工 + 全站视觉质感、动效与流畅度治理

**Status:** in progress
**Accepted:** 2026-12-05 by user (maintainer)

Base branch: `bible-ui-craft` (branched from `main` at `fe28d659`).

## Why

The maintainer tested Novelive on a real light novel (Re:Zero Vol. 1) and hit two systemic failures:
1. **设定集 (Bible) model & UX breakdown**:
   - Volume synthesis writes every extracted entity with `status: 'candidate'`, and `bridgeBibleSources()` (`packages/creator/src/bible/editing/sources.ts:227-256`) turns *every single* non-conflicting `candidate` entry into a standalone pending proposal with raw machine IDs (`综合候选：character/new-character-x07cf208d70`) and hardcoded `op: 'update'`, even though production already uses clean candidates directly (`docs/bible.md:127`). Worse, `patch-entry.ts:185-186` forbids direct editing of `candidate` entries, while the UI shows 125 unvirtualized cards with no batch action and ~200+ IPC roundtrips per click.
   - The 设定集 page itself is locked inside `Page width="workbench"` (`1200px` centered) with huge wasted dark margins, 3 stacked nav columns squeezing the detail card, `.fields` squeezing prose into `minmax(180px, 1fr)` vertical strips, floating bare pencil icons on empty fields, bright inverted `候选` pills dominating every row, a fixed 460px modal overlay drawer occluding the header and detail card, and 12 identical wireframe `User` avatars instead of portraits/monograms.
2. **App-wide crude feel ("简陋") and lack of fluidity ("不流畅")**:
   - **Typography**: Only `@fontsource/noto-sans-sc/chinese-simplified-400.css` (and TC/JP 400) is loaded (`packages/ui/src/main.tsx:32-34`), so every 500/600/700 CJK heading/label is browser faux-bold; `.label-caps` applies `uppercase` and `0.12em` tracking to CJK; counts lack `tabular-nums`.
   - **Dark surfaces**: `--panel-70/75` over `#111114` yields ~1.07:1 lightness contrast with invisible shadows and pointless `backdrop-filter: blur(16px)` on opaque dark surfaces.
   - **Motion & navigation**: Bare `<Outlet>` hard-cuts pages with cold unmount/remount + spinner flashes (no View Transitions, no SWR cache, no shared sliding indicator); `DESIGN.md` lists motion prohibitions without positive choreography; exits use `--ease-out`; AgentPanel animates `width` with blur and UsagePage animates `height`; `transition: all` appears across primitives.
   - **Render cascades & smoothness**: High-frequency `production.snapshot` events mutate `snapshotPublished` in `AppShell` and rebuild `outletContext`, cascading full-app re-renders; `ChapterRow`, `Candidate`, `MessageParts`, and `SentenceList` lack memoization/virtualization; Runs page has 3 redundant 4s `setInterval` polls; images lack `decoding="async"` and aspect-ratio placeholders.

## Fixed Decisions

- **D1 Conflict-only review queue**: Only genuine conflicts (`result.conflicts` / `result.glossaryConflicts`) become pending proposals requiring creator action. Clean extracted entries remain `status: 'candidate'` (displayed quietly as `未核对`, no inverted bright chip) and are immediately usable and directly editable.
- **D2 Implicit confirmation on edit + batch confirmation**: Directly editing a non-conflicting `candidate` entry succeeds and promotes it to `confirmed` (write-protected against future re-synthesis overwrites). `bible.confirmBatch` confirms a list of entries in one atomic locked pass with a single `bible.changed` event.
- **D3 No N+1 proposal fan-out**: `bible.get` returns embedded pending proposals (with humanized display labels and accurate `op`), eliminating per-proposal `proposal.get` calls.
- **D4 Full-width Codex workbench for 设定集**: `Page width="full"`; segmented category tabs in a 64px header (deleting the 196px vertical category rail); 288px searchable index pane with chapter-cutoff stepper footer; single-column 68ch reading dossier with inline conflict comparison (`J/K/A/R`, `useOptimistic`, undo+reason toast) and hover-reveal zero-jump `EditableText` (`field-sizing: content`); contextual 320px aside (≥1360px); category-specific layouts for 地点, 关系, 时间线, 伏笔, 风格, 术语. Remove the legacy 460px modal candidate drawer.
- **D5 Real CJK weights & dark surface ladder**: Import Noto Sans SC/TC/JP 500 & 700 weights (already installed in `node_modules`), set `font-synthesis-weight: none`, fix CJK label tracking, add opaque dark surface ladder tokens (`--surface-canvas` / `--surface-sunken` / `--surface-raised` / `--surface-overlay`, `--hairline`, `--hairline-strong`, `--shadow-overlay`) and drop `backdrop-filter` on dark solid chrome.
- **D6 Positive motion system**: Add `--ease-enter`, `--ease-exit`, `--ease-move` and `--dur-press/exit/move/page/sheet` with single global `prefers-reduced-motion` override; View Transitions API for route transitions; shared `<SlidingIndicator>` for sidebar nav, tabs, and index selection; true edge-slide `Drawer`; replace spinner flashes with delayed skeletons + SWR cache.
- **D7 No new npm dependencies**: All required packages (`@fontsource/noto-sans-{sc,tc,jp}`, React 19 `useOptimistic`/`startTransition`, Electron 45 Chromium View Transitions & `field-sizing: content`) are already installed.
- **D8 i18n & docs**: Keep all 4 locales complete (`node tools/i18n/locales.ts extract` + fill `en`/`ja`/`zh-TW`; `tests/unit/m5-locales.test.ts` green). Update `DESIGN.md`, `docs/bible.md`, and `docs/ux.md` to match the new behavior.

## Task Map

| Task | Scope | Depends on |
|---|---|---|
| 01 `bible-model` | Conflict-only proposals, editable candidates (implicit confirm), `bible.confirmBatch`, embedded proposals in `bible.get`, readable labels/ops, `docs/bible.md` | — |
| 02 `design-motion-foundation` | `DESIGN.md`, CJK 500/700 weights + typography, dark surface ladder + drop dark blur, motion tokens, `<SlidingIndicator>`, View Transitions + SWR hook + `AppShell` context/snapshot isolation, `Drawer` slide, fix layout animations & `transition: all` | — |
| 04 `perf-smoothness` | `WorkProduction`/`ProductionPage` memo & tick cleanup, `Runs` redundant polling removal, `Library` card memo, `Editor` `SentenceList` memo/windowing, `Agent` streaming message memo, `library-store` referential stability, `decoding="async"` & skeletons on non-Bible pages | — |
| 03 `bible-workbench` | Complete 设定集 Codex workbench rework consuming 01 & 02, inline conflict diff + keyboard nav + optimistic resolve, reworked `EditableText`, per-category layouts, 4 locales, `docs/ux.md`, Bible e2e updates | 01, 02 |
| 05 `gate` | Full integration audit, `pnpm check`, full headless Playwright e2e suite, visual audit screenshots (dark + light, 1440 & 1920), fast-forward `bible-ui-craft-main` | 01, 02, 03, 04 |
