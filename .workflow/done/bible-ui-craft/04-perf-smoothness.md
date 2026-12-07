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

Landed 2026-12-05 on branch `bible-ui-craft/04`, merged into `bible-ui-craft/integration`.

### What landed per item

1. **Production & WorkProduction render isolation** — `WorkProduction.tsx` gained exported `reconcileDeep` structural sharing: every incoming production snapshot is deep-reconciled so unchanged chapters/rows keep their object identity and the Outlet context reference only changes when something actually changed. `ProductionPage.tsx` wraps `ChapterRow`, `StepChain` and `WaitingRow` in `React.memo` with parent-level `useCallback` row actions keyed by `(workId, chapterId)` and `useMemo` pending-flag maps, so a snapshot burst re-renders only the row that changed. The 1-second timer in `PreparationPanel.tsx` (and `useRegenerate.tsx`) was extracted into a tiny `ElapsedTime.tsx` leaf component, so ticking re-renders one leaf instead of the whole panel/modal. `ProductionSkeleton.tsx` replaces the cold spinner with a header + chapter-row skeleton, and `ChapterState.tsx`/`StaleAssets.tsx`/`AttentionAssets.tsx` use the same skeleton/idle patterns plus `decoding="async"` on `<img>`.
2. **Library store & page stability** — `library-store.ts` gained exported `reconcileLibraryRows`: debounced `library.list` refetches deep-compare rows (`sameWork`/`sameUnreadable`) and preserve array identity and per-row references when byte-identical, plus a single-flight generation/queued-refetch guard so mutations' `await refresh()` never resolve to pre-mutation data. `LibraryPage.tsx` memoizes work cards and derived groupings, replaces the cold spinner with card skeletons, and cover thumbnails carry `decoding="async"` with reserved sizing.
3. **Runs page polling cleanup** — the 3 former 4-second `setInterval` polls in `useWorkflows.ts` (previously at lines 157/248/315) are removed. Event coverage: a single `subscribeWorkEvents` listener per query refreshes list/detail/item with 300ms trailing coalescing on `production.snapshot` (every unit settle: chapter pipeline steps and preparation units), `production.chapterRecord` (step terminal-state records), `chat.job` (agent jobs launch/finish/abort/restore), `action.progress` (editor rewrite/regenerate with done flips) and `bible.changed`. One fallback poll remains: `useRunsFallbackPoll` in `RunsPage`, active only while any of list/detail/item reports running, cleared immediately when idle. Residual gap: mid-flight progress of purely editor-driven redraw between actionId start and done has no per-step event; the fallback poll covers it. Run rows memoized; cold spinner replaced with row skeletons (`Runs.module.css`).
4. **Agent streaming render performance** — `MessageView.tsx` memoizes settled message rows keyed by message id and content/revision reference; `session.ts` `mergeMessage` preserves object identity for untouched earlier messages, so streaming token chunks only re-render the active streaming message. `ProposalCard.tsx`/`proposal-types.ts` support the keyed memo split.
5. **Editor typing & long-scene smoothness** — `SentenceList.tsx` memoizes sentence rows with decoupled per-row callbacks; long scenes (>80 sentences) use `content-visibility: auto` + `contain-intrinsic-size: auto 74px` windowing in `editor.css` so off-screen rows skip layout/paint while keyboard navigation, scroll-to-sentence and Playwright selectors stay intact. `EditorStage.tsx` and production `<img>` elements carry `decoding="async"`; `useEditorPage.ts` callback wiring stabilized.
6. **Tests** — new focused unit tests: `ui-runs-polling.test.ts` (fallback poll active only while running, stops when idle, 300ms trailing coalescing), `ui-elapsed-time.test.ts` (leaf ticks without re-rendering parent), `ui-work-production.test.ts` (reconcileDeep identity preservation), `ui-library-store.test.ts` extended (identity on byte-identical refetch), `ui-agent-streaming-identity.test.ts` (settled messages keep referential identity during streaming), `ui-editor-sentence-list.test.ts` (row memoization). All pre-existing unit/e2e suites green.

### Files changed

`packages/ui/src/pages/work/WorkProduction.tsx`, `pages/production/{ProductionPage,PreparationPanel,ChapterState,AttentionAssets,StaleAssets,ElapsedTime,ProductionSkeleton}.tsx`, `pages/runs/{useWorkflows,RunsPage,WorkflowList,WorkflowSteps,StepItems}.ts(x)` + `Runs.module.css`, `pages/library/LibraryPage.tsx`, `shell/library-store.ts`, `pages/editor/{SentenceList,EditorPage,EditorPanels,EditorStage,useEditorPage}.ts(x)` + `editor.css`, `panels/agent/{MessageView,ProposalCard,AgentPanel,session,proposal-types}.ts(x)`, `components/regenerate/useRegenerate.tsx`, locales `production/runs/work.json` × 4 languages, `tests/fixtures/mini-dom.ts`, new `tests/unit/ui-{runs-polling,elapsed-time,work-production,agent-streaming-identity,editor-sentence-list}.test.ts`, `tests/unit/ui-library-store.test.ts` extended. Also carried along: `.workflow/bin/workflow-core.py` staged-litter fix (from task 01 branch, required for any commit to pass the hook once task docs are force-tracked).

### Checks run (evidence: `.workflow/evidence/bible-ui-craft/task04/`)

- `pnpm typecheck` — exit 0.
- `pnpm lint` — exit 0 (one biome format drift in `library-store.ts` fixed with the project's own formatter; the pre-existing `noImportantStyles`/`noDescendingSpecificity`/unused-import diagnostics are configured biome warnings, not errors — lint exits 0 with them, and they exist identically on the integration tip, so they were left to their owning tasks per triage).
- `pnpm vitest run` the 7 Check unit specs — exit 0, 80/80 passed.
- `pnpm build` — exit 0.
- Headless `playwright test tests/e2e/m1b-preparation-control.spec.ts tests/e2e/m2-trace.spec.ts` — exit 0, 2/2 passed.
- `pnpm check` full suite (`NL_REPLAY=strict pnpm test`): 171 files, 2158 passed + 2 skipped, exit 0; merge-affected task-01 tests re-verified on the final merged tree — 65/65 exit 0.
- Additionally: all four e2e specs (`m1b-preparation-control`, `m2-trace`, `m2-editor`, `m2-chat`) on the final merged tree — 23/23 exit 0; `m2-editor`+`m2-chat` `--repeat-each=3` — 63/63 exit 0 (one earlier single failure of the editor spec was a resource-contention flake under parallel load, reproduced 0/5 times afterwards).

**Review:** pass (base 56e159d8, reviewer task-04 reviewer worker)；reviewer worker findings (rounded progress-bar validation, terminal-state fallback polling, chat.job identity, EventListener types, mini-dom scrollIntoView, editor save shortcut) were fixed by fix workers before landing.

**Check after:** `.workflow/evidence/bible-ui-craft/task04/`（typecheck、lint、7 个任务单测 80/80、build、e2e 23/23 均 exit 0）。
