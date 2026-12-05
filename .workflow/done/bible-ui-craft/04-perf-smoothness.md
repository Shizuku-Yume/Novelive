# 04: Frontend smoothness, render-cascade fixes, virtualization, and skeleton loading

Effort: bible-ui-craft
Blocked by: none
Check: `pnpm typecheck && pnpm lint && pnpm vitest run tests/unit/ui-library-store.test.ts tests/unit/ui-library-queue-state.test.ts tests/unit/ui-preparation-panel.test.ts tests/unit/ui-agent-message-status.test.ts tests/unit/ui-agent-send.test.ts tests/unit/ui-trace-panel.test.ts tests/unit/m5-locales.test.ts && pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/bible-ui-craft-2026-12-05/headless npx playwright test tests/e2e/m1b-preparation-control.spec.ts tests/e2e/m2-trace.spec.ts`
Spec: `.workflow/specs/bible-ui-craft.md` (Decisions D6, D7, D8).

## Goal

Eliminate frontend jank, redundant polling, and render cascades across Production, Library, Runs, Editor, and Agent panels; replace cold spinner flashes with layout-preserving skeletons and add async image decoding + dimension reservations.

## Owned files

- `packages/ui/src/shell/library-store.ts`
- `packages/ui/src/pages/work/WorkProduction.tsx`
- `packages/ui/src/pages/production/**`
- `packages/ui/src/pages/runs/**`
- `packages/ui/src/pages/library/**`
- `packages/ui/src/pages/editor/**`
- `packages/ui/src/panels/agent/MessageView.tsx`
- `packages/ui/src/panels/agent/ProposalCard.tsx`
- `packages/ui/src/panels/agent/session.ts`
- `packages/ui/src/components/regenerate/useRegenerate.tsx` (only the 1s tick subtree isolation)
- Related unit tests under `tests/unit/ui-*.test.ts`

## Must deliver

1. **Production & WorkProduction render isolation** (`WorkProduction.tsx`, `pages/production/**`):
   - Stabilize `WorkProduction` snapshot updates (structural equality guard / memoized context slices) so unchanged chapters do not re-render when another chapter updates.
   - Wrap `ChapterRow` (and row subcomponents in `ProductionPage.tsx`) in `React.memo` with stable callbacks.
   - Isolate the 1-second elapsed timer in `PreparationPanel.tsx:182` (and `useRegenerate.tsx:81`) into a tiny `<ElapsedTime>` leaf component so ticking every second does not re-render the entire panel or modal.
   - Replace cold `LoadingState` spinner flash on `ProductionPage` with a structured skeleton matching the header + chapter list.
2. **Library store & page stability** (`shell/library-store.ts`, `pages/library/**`):
   - In `library-store.ts`, avoid replacing `works` array identity (or individual work references) when a debounced `library.list` refetch returns byte-identical work records, preventing unnecessary re-renders across the sidebar and library page.
   - Memoize work card components and derived volume/queue groupings in `LibraryPage.tsx`; replace cold loading spinner with card skeletons; add `decoding="async"` and explicit aspect-ratio sizing on cover thumbnails.
3. **Runs page polling cleanup** (`pages/runs/useWorkflows.ts`, `pages/runs/**`):
   - Remove the 3 redundant 4-second `setInterval` polls (`useWorkflows.ts:157,248,315`) where creator events already drive updates (keep a single fallback poll ONLY while an active run is in-flight if any stage lacks events, and stop it immediately when idle — document the exact event coverage in `## Progress`).
   - Memoize run rows and replace cold loading spinner with row skeletons.
4. **Agent streaming render performance** (`panels/agent/MessageView.tsx`, `ProposalCard.tsx`, `session.ts`):
   - Memoize completed/settled message rows (`React.memo` keyed by message id + revision/content reference) so each incoming streaming token chunk only re-renders the single active streaming message rather than the entire conversation history.
   - Keep `session.ts` `mergeMessage` preserving object identity for untouched earlier messages.
5. **Editor typing & long-scene smoothness** (`pages/editor/SentenceList.tsx`, `pages/editor/**`):
   - Memoize individual sentence rows (`React.memo`) and decouple per-row callbacks so typing in one sentence does not re-render every untouched sentence in the chapter.
   - Add lightweight windowing/overscan (pure React, zero new dependencies) or content-visibility (`content-visibility: auto; contain-intrinsic-size`) for long chapters (e.g. >80 sentences) while keeping keyboard navigation, scroll-to-sentence, and Playwright selectors intact.
   - Add `decoding="async"` and aspect-ratio reservations on scene/stage `<img>` elements across Editor and Production.
6. **Tests**:
   - Add focused unit tests verifying: `library-store` preserves identity on unchanged refetch; `ElapsedTime` leaf ticks without re-rendering parent; `Agent` settled messages retain referential identity during streaming; `Runs` stops polling when idle.
   - Keep existing unit and e2e tests green (`m1b-preparation-control.spec.ts`, `m2-editor.spec.ts`, `m2-chat.spec.ts`, `m2-trace.spec.ts`).

## Not yours

- Backend code under `packages/creator/**` (Task 01).
- Global styles/tokens/primitives or `AppShell.tsx` / `AppShell.module.css` / `AgentPanel.module.css` / `UsagePage.module.css` (Task 02).
- `packages/ui/src/pages/bible/**` (Task 03).

## Check

```sh
pnpm typecheck && pnpm lint && pnpm vitest run tests/unit/ui-library-store.test.ts tests/unit/ui-library-queue-state.test.ts tests/unit/ui-preparation-panel.test.ts tests/unit/ui-agent-message-status.test.ts tests/unit/ui-agent-send.test.ts tests/unit/ui-trace-panel.test.ts tests/unit/m5-locales.test.ts
pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/bible-ui-craft-2026-12-05/headless npx playwright test tests/e2e/m1b-preparation-control.spec.ts tests/e2e/m2-trace.spec.ts
```

## Progress

(Filled by Task 04 before archiving to `.workflow/done/bible-ui-craft/`.)
