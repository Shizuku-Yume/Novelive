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

### What landed

**Backend.** Persisted preparation state machine per D1: `preparation_state` table (migration v12,
v13 per-stage JSON) with idle/running/stopped/failed/blocked/done, stop reason incl. `crashed`,
failed stage + humanizable error, blocked deep-link target; crash recovery in
`project/production/recovery.ts` converts interrupted runs to stopped/crashed without any model
call on open (D2). New/changed commands: `production.start` (explicit start, resolves at the
first underway unit; invalid_config rejects so the alert names the cause), `production.continue`
(resumes preparation before chapter queue; restart parked at confirm-visual repopulates the pool
from deterministic on-disk candidate files at zero cost), `production.stop` (aborts the
preparation controller incl. the candidates batch AND chapter tasks, awaits the unwind so a
continue right after stop restarts cleanly, returns real counts + `preparationStopped`),
`production.redoChapter` (stale_revision while running / not_found unknown / invalid_config
outside confirm-first), `production.unprioritizeChapter`, `production.regenerateCandidates`
(per-candidate/scoped costume/main-visual redraw with backup-swap-restore so a failed batch never
leaves broken images, never touches `source/` files, abortable via production.stop, progress
reported on the candidates stage), `production.moveQueueWork` persists `queue_pos`. Stage
progress per D3: `createPreparationProgress` reporter threaded through prepareSeries /
prepareChapters / synthesis / screening / candidates with real done/total counters, current
label, failures, per-stage time-windowed spend from `usage` (half-open windows; candidates
include the in-window text passes); work-level cumulative `spend` (no windows, survives
restarts) on every snapshot. Queue per D4: `preparing` entries with status + activeStage, sidebar
tone `producing`. D5: snapshot synthesizes waiting chapter rows from `work.chapterIds` before
chapter rows exist. Real `imagesDone/imagesTotal` per producing chapter replaces fabricated
stepProgress; draw-step chapter records emitted. Preparation failure sends the 有任务需要处理
notification (only on a real transition into failed, never re-alarming after restarts).
Migrations v12/v13 idempotent against pre-release databases (schema-inspection skips).

**UI.** `PreparationPanel` replaces `PreparationNotice`: stage rows with ProgressBar, done/total,
current item, elapsed, per-stage spend, failure hints with retry, stop/continue/开始制作 as the
page's one primary action; compact version on the work overview page; blocked states deep-link to
the earlier volume / owner confirm page with honest copy (no auto-resume is claimed). Production
page header: work-level 运行追踪 (TracePanel whole-work mode) and live 已花费 line from the
snapshot's cumulative `spend`. Per-chapter ⋯ menu: 重做本章 (ConfirmDialog stating what is
redone), 取消优先, 运行记录, 运行追踪. Per-action pending state replaces the global busy (IPC-08);
action failures toast instead of replacing the page (IPC-17); 全部重试 reports per-chapter
outcomes. One stop control whose confirm copy covers everything it interrupts (preparation +
chapters). Library card status line, sidebar queue and production page share the same state
words. Confirm-visual page renders preparation progress while candidates generate, surfaces
failed-candidate counts (`characters[].failed`, `failedMainVisuals`) and offers per-candidate /
per-costume / main-visual regeneration; confirm-first page offers 重做本章 + 作品设置 entry.

**Docs.** `docs/ux.md` 制作面板与调度控制 and `docs/creation-pipeline.md` §1/§4 rewritten for the
state machine, explicit start, stop semantics during preparation and stage progress.

**Locales.** All four locales complete; `node tools/i18n/locales.ts extract` regenerates
`locales/index.ts` in lint-clean form (generator fixed to emit sorted, formatter-compliant output).

### Findings

- PREP-1..12 — closed: stage model + snapshot fields (1), stop aborts preparation incl.
  candidates batch (2), preparing works in queue/sidebar (3), chapter list populated during
  preparation via D5 fallback (4), stop/continue buttons driven by preparation status (5),
  per-stage failure recording with retry entry + persisted stage detail surviving restarts (6),
  visual-owner blocked deep-link to the owner confirm page (7), blocked as a structured
  persisted state with the prerequisite volume/work deep-link instead of a retryable error (8),
  failed-candidate counts + regeneration (9), restart shows stopped/crashed honestly (10),
  multi-volume shared preparation visible through the shared reporter, current-item labels
  carrying the volume title in multi-volume series (11), no minutes-promise copy (12).
- PROD-1..7 — closed: redoChapter command + menu + truthful ConfirmDialog (1), real draw counts
  (2), draw-step chapter records emitted (3), budget copy kept harness-only; cost visibility via
  live spend instead (4), stop counts reported in the result toast (5), distinct copy per pause
  reason (6), 取消优先 in the menu (7).
- QUE-1/QUE-2 — closed: persisted queue order on move; sidebar/drawer share one source.
- GATE-1/GATE-2 — closed: confirm pages render preparation progress instead of an empty state;
  candidate regeneration at confirm-visual per candidate/costume/main-visual with failure counts.
  Restart-at-gate repopulation verified by integration test (zero provider requests).
- COST-1 — closed: work-level cumulative `spend` on the snapshot (all usage rows, no windows,
  honest after restart) + per-stage spend in the panel.
- TRACE-1/TRACE-2 — closed: work-level 运行追踪 in the production header; stage map covers all
  journal tokens (preview/synthesis/import-screening/write/review/stage/draw).
- Import PRD-1..9 — closed: stop during preparation (1), real stage progress (2), preparing in
  queue + sidebar tone (3), no 暂无章节 during preparation (4), no dead continue button —
  hidden while running, split toasts for 继续准备/继续制作 (5,8), one state source across
  library/overview/production/sidebar (6), confirm-first 重做本章 + settings entry (7 — the
  settings drawer editing itself is task 02's PRD-7), per-chapter retry-all summary (9).
- CNF-1..3 — closed: 重做本章 + 作品设置 on confirm-first (1), preparation progress on confirm
  pages while candidates generate (2), single-candidate costumes and first main visual
  preselected as initial values (3).
- LIB-3 — closed: library card surfaces preparation running/stopped/failed/blocked/crashed with
  the same state words as the production page.
- Settings PRD-1..6 — closed: these are the same preparation-visibility findings restated from
  the settings audit (1/2/3/4/5/6 = progress, queue visibility, failure notification + persisted
  state, explicit start, trace entry during preparation, no silent no-op continue); all covered
  above including the system notification on preparation failure.
- IPC-03/04/08/14/17 — closed: preparation visible + sidebar honest (03), no fabricated
  stepProgress (04), per-action pending (08), queue badge distinguishes preparation and crashed,
  stoppable from the drawer for any preparing/producing work (14), failures toast inline, never
  page replacement or console-only (17 — including the import-wizard start failure toast).
- Editor TR-7 — closed: trace reachable at work level from the production header during
  preparation, when it matters most.

### Cross-file hooks (outside the task's file list, kept minimal)

- `packages/ui/src/pages/import/ImportPage.tsx`: only the `production.start` call at wizard
  finish plus its failure toast (task 02 owns the rest of the file).
- `tools/eval/lib/driver.ts`: the eval driver performs the explicit `production.start` (D2
  actor) and reads the optional preparation error safely.
- `packages/ui/src/panels/trace/TracePanel.tsx`: stage-token map entries.
- `apps/desktop/src/main/notifications/index.ts`: preparation-failure notification wiring.
- `tools/i18n/locales.ts`: extract generator emits sorted, formatter-compliant index output.
- `tests/e2e/m1b-gate.spec.ts` + `tests/integration/m4-*`: harnesses updated to drive production
  explicitly per D2 (no assertions weakened; the zero-budget test now asserts the stronger form —
  the provider never sees a request — plus the persisted failure state).

### Checks (all run in this worktree)

- `pnpm typecheck` — exit 0.
- `pnpm lint` — exit 0 after the integration merge (0 errors, warnings pre-existing). Cross-file
  hooks this landing fixed minimally because they still failed the gate after the merge:
  `share/project.ts` non-null assertions replaced with explicit missing-id errors (task 02 file);
  `controls.css` `!important` annotations dropped (biome's own fix direction — cascade order in
  the file already carries the intent; player visual verification is task 02/03's e2e surface);
  `base.css` was already fixed by task 04/05 on the integration branch.
- `pnpm vitest run tests/unit/m1b-production-worker.test.ts tests/unit/m1b-production-contract.test.ts
  tests/unit/m4-production-queue.test.ts tests/unit/eval-budget.test.ts tests/unit/m5-locales.test.ts
  tests/unit/ui-format.test.ts $(rg -l "production\.(get|stop|continue|getQueue|redoChapter)" tests/unit)`
  — 12 files / 225 tests, all pass.
- Task-owned suites: preparation-progress, gate-findings, notifications-preparation,
  production-wire-commands, ui-library-queue-state, ui-preparation-panel — 140 tests pass;
  integration m4-series-production + m4-queue — 26 pass; m1b-offline-dry-run — 31/31 pass
  (harness adapted to explicit start, 264 s).
- `pnpm build` — exit 0.
- Playwright headless: m1b-creation-ui + m4-production-queue + m1b-production-contract — 4/4
  pass; m1b-preparation-control + m1b-gate — 5/5 pass (49.6 s). The required preparation e2e
  (import → panel stages/counts → stop gates every model call through the replay-gate shim →
  准备已停止 → continue to the visual gate) is `tests/e2e/m1b-preparation-control.spec.ts`.
- Full `pnpm vitest run`: the two remaining failure groups predate this effort and sit in other
  windows' files — `tests/integration/m5-archive.test.ts` (2 tests; player/share unpublished-vs-
  not_found semantics, fails identically on the untouched baseline `ef868e66` and on
  polish2612/integration; owned by task 02) and `tests/integration/m3-upscale.test.ts` (passes
  under the CI-intended `NL_REPLAY=strict`, skips/fails without it by design).

Evidence (screenshots + replay-gate log + spec transcript):
`/home/shizuku/Project/Novelive-omp-artifacts/polish-2026-12-04/evidence/task01/`.
