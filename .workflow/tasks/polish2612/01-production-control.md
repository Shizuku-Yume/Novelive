# 01 — Production: preparation state machine, stage progress, start/stop, chapter controls

Spec: `.workflow/specs/polish2612.md` (read it first: product rules, decisions D1–D6, ledger).
Findings owned: see the ledger row "01 production"; read every cited item in the Production,
Import (PRD/CNF/LIB-3), Settings (PRD) and Cross-cutting (IPC-03/04/08/14/17) audit files.

## Goal

A creator watching production always sees what is happening at every stage, how far it is, what
it has cost, and can start, stop, continue, retry or redo at the level they care about (work,
stage, chapter, image). Nothing about production is invisible or uncontrollable.

## Must deliver

Backend (`packages/creator/src/project/production/**`, `project-pipeline/**`,
`synthesis/incremental/**`, `preview/**`, `pipeline/art/candidates.ts`,
`import/wizard/index.ts` screening hook only, `scheduler/**`, `contract/production.ts`,
`contract/queue.ts`, `packages/format/src/model/production.ts`, `runtime.ts` command wiring,
`apps/desktop/src/main/notifications/**` for the preparation-failure notification):

1. Persisted preparation state machine per D1 (idle/running/stopped/failed/blocked/done, stop
   reason incl. `crashed`, failed stage + humanizable error, blocked target incl. owner workId).
   Survives restart; crash during preparation → stopped/crashed.
2. Explicit start per D2: session open never starts model calls. `production.continue` (or a new
   `production.start`) starts/resumes preparation; the import wizard finish calls it (coordinate
   the one call site in `packages/ui/src/pages/import/ImportPage.tsx` — only that call; task 02
   owns the rest of that file).
3. Stop per D1: `production.stop` aborts preparation (per-work controller, including the
   candidates batch that today runs on `host.shutdown.signal`) as well as chapter tasks.
4. Stage progress per D3 from real data (counters threaded through `prepareSeries` /
   `prepareChapters` / synthesis / screening / candidates, or journal counts against known
   totals), including per-stage spend from `usage`; emitted through `production.snapshot`.
5. Queue per D4: preparing works in `production.getQueue` (status, stage summary), sidebar tone.
6. Chapters per D5: snapshot lists all chapters as 等待 before chapter rows exist.
7. Chapter-level: `production.redoChapter` command (session `redo` exists) with guards;
   real draw progress `imagesDone/imagesTotal` per chapter replacing the fabricated
   `stepProgress`; draw-step chapter records; un-prioritize; persisted queue order
   (`queue_pos` on move); stop response counts used or removed; distinct copy per pause reason
   (crashed / stopped / chapter_failed / image_unsupported …) on the production page.
8. Confirm points: candidate regeneration at confirm-visual (per candidate / per costume),
   failed-candidate count surfaced; confirm pages render preparation progress instead of an
   empty state while candidates are being generated; confirm-first page offers 重做本章 and opens
   work settings (the settings drawer editing itself is task 02's PRD-7 — if 02 has not landed,
   link to the existing drawer).
9. Preparation failure sends the "有任务需要处理" system notification.

UI (`packages/ui/src/pages/production/**`, `pages/work/{WorkProduction,WorkPage,queue}.tsx`,
`pages/work/WorkPage.module.css`, `pages/confirm/**`, `shell/GlobalProductionQueue.tsx`,
`pages/production/queue/**`, `pages/library/LibraryPage.tsx` status line only, locales):

10. Replace `PreparationNotice` with a preparation panel (stage rows with ProgressBar, counts,
    current item, elapsed, spend, failures with retry, stop/continue/开始制作 as the page's one
    primary action) on the production page; the overview page shows a compact version.
11. Production page header: work-level 运行追踪 (TracePanel whole-work mode) and a live spend
    line for the work. Per-chapter ⋯ menu: 重做本章 (ConfirmDialog stating what is redone),
    取消优先, 运行记录, 运行追踪. Action failures show as toasts/inline next to the action, not by
    replacing the whole page (IPC-17); per-action pending state instead of one global `busy`
    (IPC-08). 全部重试 reports per-chapter outcomes.
12. Library card status line and sidebar queue use the same state words (LIB-3, PRD-6).
13. Docs: update `docs/ux.md` 制作面板与调度控制 and `docs/creation-pipeline.md` §1/§4 for the
    state machine, explicit start, stop semantics during preparation and stage progress.

## Not yours

Editor/bible/agent/trace-panel internals (03), import wizard/library actions/player/share (02),
settings/usage page (04), desktop main window/locale/IPC plumbing (05). If you need a small hook
in a file another task owns, keep it minimal and mention it in `## Progress`.

## Check

```
pnpm typecheck && pnpm lint && pnpm vitest run tests/unit/m1b-production-worker.test.ts tests/unit/m1b-production-contract.test.ts tests/unit/m4-production-queue*.test.ts tests/unit/eval-budget.test.ts tests/unit/m5-locales.test.ts tests/unit/ui-format.test.ts $(rg -l "production\.(get|stop|continue|getQueue|redoChapter)" tests/unit)
pnpm build && env -u WAYLAND_DISPLAY -u DISPLAY xvfb-run -a npx playwright test tests/e2e/m1b-creation-ui.spec.ts tests/e2e/m4-production-queue.spec.ts tests/e2e/m1b-production-contract.spec.ts
```

Add unit tests for: stop during preparation aborts in-flight calls and persists `stopped`;
restart after crash mid-preparation shows stopped/crashed and makes no model call until
continue; stage counters reach totals; queue lists a preparing work; snapshot lists chapters
before chapter rows exist; redoChapter guards. Add one e2e (cassette/replay, no network) that
drives import → preparation panel shows stages and counts → stop → state 已停止 → continue.

## Progress

(fill in before archiving: what landed, commits, checks run with results, findings closed as wrong)
