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

### Rework round 1 (gate 06 feedback, items 01-A..01-H)

All eight items landed; per-item detail below. Files changed are grouped per item; several files
serve more than one item and are listed under each they belong to.

#### 01-A — replay gate cannot install on the chunked creator bundle · closed

Harness-side fix only, no product change (the gate confirmed bundle drift, not a defect).
`installReplayGate` now locates whichever emitted file actually carries the replay layer's
`reply` closure: the entry bundle first, then every sibling chunk in `out/main/chunks/`
(rollup code-splits the replay layer into a lazy chunk — verified in this build it lives in
`chunks/read-*.js`). Install fails loudly when zero or more than one candidate matches (genuine
drift / double-counting risk), and the installed check scans the same candidate set. Shim content
unchanged — both entry and chunk files import their own `node:fs/promises` bindings, so chunk
patching is equivalent to entry patching.

- Files: `tests/e2e/support/replay-gate/index.ts`.
- Proof: `tests/e2e/m1b-preparation-control.spec.ts` — 1 passed (11.2 s), green end to end.

#### 01-B — m4-tray captures zero notifications (fixture vs. snapshot schema) · closed

Fixture updated to the real schema: the hand-written `production.snapshot` now carries the
required work-level cumulative `spend` field (COST-1) typed as a real `ProductionSnapshot`, so
the notifier's contract validation passes. Schema NOT weakened — `spend` stays required. The
reject-vs-tolerate decision, documented in a code comment at the validation site: invalid
snapshots are still rejected (a corrupt state must never become a notification), but the
rejection is now logged with the validation errors via the main-process `console.error`
convention — a schema evolution can never again disable every notification with zero trace.

- Files: `tests/e2e/m4-tray.spec.ts`, `apps/desktop/src/main/notifications/index.ts`.
- Tests: `tests/unit/notifications-preparation.test.ts` — invalid snapshots drop without
  notifying but log the validation failure; valid snapshots don't log.
- Proof: `tests/e2e/m4-tray.spec.ts` — 3 passed, 2 skipped (the two environmental skips
  verified legitimate by the gate), the same 5 notification titles asserted as before.

#### 01-C — DEFECT-1 hardening: queue.start idempotency + abort re-checks + per-work latch · closed

1. `queue.start` is idempotent: inside the same transaction, an early return when rows already
   exist for the work — rows for a work exist either completely or not at all, so existing rows
   prove this execution is the stale duplicate and every side effect already happened.
   The PRIMARY KEY can never poison a run regardless of launcher races.
2. `signal.throwIfAborted()` immediately before every production-state commit in
   `prepareVisual` — the four commit sites (art-skipped, series-inherited, series-visual-confirmed,
   normal batch) each re-check the abort the moment before `queue.start`/`confirmVisual`,
   covering the abort-oblivious file/cache work (assembleVisual/refresh) between the last
   guarded await and the commit.
3. The launch latch keys on the work, never the session: `host.preparationLaunches`, a
   `Map<projectRoot:workId, Promise>` threaded through the host. A second launch arriving
   mid-flight captures the predecessor latch synchronously at the launch decision, waits it out
   inside its own leg (racing its own abort — a stop never blocks on a sibling's leg), then
   re-stakes the running claim and re-runs its own prepareVisual: every model unit resolves
   journaled (zero cost), queue.start is idempotent, and the session-local confirm-visual pool
   assembles on this session too, which a skip-the-rerun shortcut could never populate. Outcome
   ownership follows latch identity: the leg holding the map entry writes the terminal state;
   a displaced leg's failure or cancellation is private history and never overwrites its
   successor's truth; blocked/stopped rows written by the leg itself are never overwritten by
   the success path.
4. Deterministic regression test on the verifier's probe seam (mocked production-worker, real
   createProduction + Project.open, real sqlite).

- Files: `packages/creator/src/scheduler/chapter/commands.ts`,
  `packages/creator/src/project/production/session.ts`,
  `packages/creator/src/project/production/index.ts`,
  `packages/creator/src/project/production/types.ts`.
- Tests added: `tests/integration/production-stop-restart.test.ts` (stop mid-preparation →
  close → reopen → continue: no UNIQUE constraint failure, final state `preparation: done`,
  chapter rows exactly the work's chapters, the exact collision replayed against the live seam;
  plus the launch-latch overlap tests in production-reopen-gate below).

#### 01-D — production.continue after stop+restart blocks 29 s+ on launchedUnderway · closed

Liveness contract fixed at the source: journal-reused units count exactly like fresh ones for
the underway boundary. `noteUnderway` now fires on the preview-settle and synthesis-unit-settle
callbacks as well as dispatch starts — a fully journaled restart never fires a start callback
(the reused preview settles without one) but every reused unit still settles. Additionally the
boundary resolves at preparation completion: a run that finishes without dispatching even one
unit (every volume skipped or empty) is genuinely finished and must never hang the command.

- Files: `packages/creator/src/project/production/preparation.ts`.
- Tests added: `tests/integration/production-stop-restart.test.ts` second test — fully
  journaled stop+restart, `continue()` resolves BEFORE the preparation finishes settling its
  reused units (deterministic event ordering `['continue', 'gate']`, not a wall-clock timeout);
  zero new provider requests after the restart.

#### 01-E — IPC-09: chapter records survive creator restart · closed

New step-identity thread end to end: every write/review/stage attempt gets a step-level run
identity (`randomUUID` per internal attempt including each transient-retry pass) that is at once
the agent journal `workflow_id` (via `withAgentWorkflow`), the terminal `run_step.step_id`, and
the `production.chapterRecord` event's new optional `runId` — three names, one value, one
attempt. Draw steps have no journal chapter ownership and omit runId (identity falls back to
the event envelope seq). Crash-compensation rows recover the same identity from the crashed
attempt's `status='running'` journal rows — used only when exactly one DISTINCT workflow_id is
found (multiple mean concurrent same-stage calls pierced different identities; wrong attribution
is worse than no dedup, so it falls back to a random primary key, the pre-change behavior).
`agentTrace.chapterRecords` is now a wire command (`contract/slow.ts`, `runtime.ts`) aggregating
journal rows per step attempt — grouped by `(workflow_id, stage)` so the pre-change run-level
workflow shape splits back into per-stage records instead of collapsing into one bogus write
record. `ChapterRecords.tsx` loads both sources in parallel: the journal (restart-surviving
底账) and the ephemeral event buffer/stream (the only source of typed `errorKind` and draw
records), merging by runId identity — live events upgrade journal cards instead of duplicating
them, and everything sorts on the real chronology (event envelopes now carry the step's honest
settle/start time, not the replay emission time). Old-shape rows (pre-upgrade real user
projects) cannot dedup — the two random identities were never written down anywhere commensurable
— producing at worst a cosmetic double card; documented in the trace comments.

- Files: `packages/creator/src/scheduler/chapter/attempt.ts`,
  `packages/creator/src/scheduler/chapter/chapter-runner.ts`,
  `packages/creator/src/scheduler/chapter/state.ts`,
  `packages/creator/src/scheduler/chapter/snapshot.ts`,
  `packages/creator/src/scheduler/chapter/types.ts`,
  `packages/creator/src/scheduler/chapter/recovery.ts`,
  `packages/creator/src/project/production-checkpoint.ts`,
  `packages/creator/src/project/production/session.ts` (runId on emitted events, honest at),
  `packages/creator/src/agent/trace.ts` (per-attempt aggregation),
  `packages/creator/src/agent/index.ts` (exports),
  `packages/creator/src/contract/agent-trace.ts`, `packages/creator/src/contract/production.ts`
  (optional runId — schema additive, not weakened), `packages/creator/src/contract/slow.ts`,
  `packages/creator/src/runtime.ts`, `packages/ui/src/pages/production/ChapterRecords.tsx`,
  `tests/fixtures/creation-ui/projection.ts` (fixture answers the new command with empty
  records — journal persistence is covered at unit/integration level).
- Tests added: `tests/unit/ui-chapter-records.test.ts` (7 tests — journal-only post-restart
  rendering, no-dup merge, live upgrade, chronology, both-source querying),
  `tests/unit/production-chapter-records-wire.test.ts` (3 tests — records survive a full
  creator restart on the same project db, unknown work rejects not_found, empty before any
  run), plus `agrt-chapter-records`/`agrt-trace` aggregation cases, `m1b-scheduler` crash-identity
  recovery cases, `m1b-production-worker` runId = run_step primary key seam assertion,
  `creator-contract` runId validation cases.

#### 01-F — m4-series-production settings-refresh flake · closed (test-side, with justification)

Fixed test-side with the written justification the feedback allows, because the product contract
is genuinely order-independent: `refreshSettings` fans out the sessions' independent asynchronous
settings resolutions concurrently, each session applies the refreshed models to ITS OWN worker
exactly once, and no product channel may order one work's worker behind another's — the cross-
session completion order is scheduling-dependent by design. The assertion now proves exactly the
contract: set-equality per session — both applications land (`toHaveLength(2)`, each call exactly
one argument, flattened set equals `{first, later}`), neither duplicated — and the sequel's
application arrived even though its visual admission was still parked (the not-awaited proof,
unchanged). Nothing weakened: the flake's observed reordering was two correct applications
landing in either order, never a missing or duplicated one. Separately, the file's waits carry
an explicit 15 s `PREPARATION_WAIT` budget with a measured justification in the file header —
reaching confirm-visual is a whole preparation leg (~0.7 s median, p90 ≈ 0.9 s, tail past the
1 s vitest default exactly when parallel load starves the event loop); the budget is generous
enough that only a genuine stall can fail it.

- Files: `tests/integration/m4-series-production.test.ts` only — no product change, because no
  product defect exists here (ordering across independent sessions is not a product guarantee).

#### 01-G — m4-gate EPUB-screening visual gate never interactive after reopen · closed

Root cause: the session-open gate repopulation was dropped by the explicit-start rework — a
restarted session opening onto the parked confirm-visual gate never rebuilt the in-memory pool,
so `production.get` snapshotted an empty gate forever even though every candidate file was on
disk. Restored strictly verify-only, honoring the explicit-start contract (docs/ux.md: opening
a project consumes no model calls): on session open at the confirm-visual phase, a background
host-tracked job runs `repopulateGate(signal, verifyOnly: true)` — screening verdicts resolve
exclusively from the journal (new `journaledScreeningVerdicts` keyed by exact input hash incl.
the output-contract fingerprint; a single miss rejects rather than re-classifying one image at
session open), and the candidate batch gets a job filter that admits nothing: files resolve
through the existence check, a missing file fails the batch, zero paint, zero spend. A rebuild
that cannot restore for free leaves the gate honestly un-repopulated (logged, never silent) and
preparation untouched until the creator presses 继续制作 — the paid explicit path, which keeps
the original recovery contract (repaint what's missing / rerun preparation). The two callers
share one in-flight rebuild (`repopulating` latch, raced against shutdown alone so one caller's
abort never kills the reassembly another awaits); a paid caller attaching to a verify-only
rebuild re-enters paid-capable afterwards so it never reports the free probe as its own
recovery. The upstream screening chain (`screenImportedIllustrations`) threads `journaledOnly`
and returns undefined on any miss instead of burning a call.

- Files: `packages/creator/src/project/production/session.ts`,
  `packages/creator/src/import/epub/illustrations.ts` (`journaledScreeningVerdicts`),
  `packages/creator/src/import/wizard/index.ts` (`journaledOnly` threading),
  `packages/creator/src/agent/index.ts` (`contractFingerprint`, `reusedResultStillValid`
  exports), `docs/ux.md`, `docs/visuals.md` (the zero-cost reopen contract documented).
- Tests added: `tests/integration/production-reopen-gate.test.ts` (4 tests — reopen repopulates
  with zero model and paint cost and the gate is genuinely interactive after a fresh open;
  missing candidate file burns nothing, does not start preparation, explicit continue recovers;
  failed preparation leg never poisons the recovery continue; latched launch behind a failed
  leg reports its own honest outcome).
- Proof: `tests/e2e/m4-gate.spec.ts -g "EPUB screening survives reopening"` — 1 passed
  (31.1 s), the Ada radio group renders, all assertions unchanged.

#### 01-H — IPC-29 residual: raw backend English screening errors in confirm-visual banner · closed

`ScreeningFailureNotice` humanizes through `humanizeError`/`formatErrorText` (the shared
format-errors layer): the localized sentence is the headline, the raw backend string hides
behind the collapsed 详细信息 disclosure. Applied at both banner sites (fallback-with-error and
the plain warning); when the fallback has no error detail the bare honest fallback sentence
stands alone (the humanizer's generic retry implication would lie there).

- Files: `packages/ui/src/pages/confirm/ConfirmVisualPage.tsx`.
- Tests added: `tests/unit/ui-confirm-visual-errors.test.ts` — banner never renders raw English
  verbatim; humanized copy headlines; raw detail only inside the disclosure.

#### Cross-cutting notes (rework round 1)

- Step identity change (01-E): journal `workflow_id` is now per step attempt (write/review/
  stage), `production.chapterRecord` carries optional `runId`; contract change is additive
  only — no field weakened or removed anywhere.
- `run_step` inserts are `INSERT OR IGNORE` for the single double-write edge: checkpoint already
  wrote the attempt's terminal row as completed and the step fails afterwards — completed is
  the honest terminal state of a committed fact, same semantics as the checkpointCommitted
  skip.
- Known leftovers (reviewed, accepted): m1b-creation-ui first test still fails — nav 游玩 gating
  is task 02's item 02-C, verified failing for exactly that reason in this worktree; the latch
  chain-break narrow edge — a dying middle leg can delete the map entry while its predecessor is
  still running, so a third launch would serialize behind nothing — bounded because queue.start
  is idempotent and journal reuse keeps any overlapping rerun zero-cost; the production-checkpoint
  `recoverIdentity` path is effectively unreachable in practice (crash recovery materializes
  through the same finish() identity recovery) and was reviewed as such.

#### Checks run in this worktree (rework round 1, all real numbers)

- `NL_REPLAY=strict pnpm check` — exit 0: typecheck pass, lint pass (0 errors; 25 warnings +
  2 infos pre-existing in other tasks' files), vitest **163/163 files passed, 2103 passed /
  2 skipped of 2105 tests** (274 s).
- `flock pnpm build` — exit 0.
- Playwright headless (`--workers=1`, each alone through the flock'd wrapper):
  - `tests/e2e/m1b-preparation-control.spec.ts` — 1 passed (11.2 s). [01-A]
  - `tests/e2e/m4-tray.spec.ts` — 3 passed, 2 skipped (5.4 s). [01-B]
  - `tests/e2e/m4-gate.spec.ts -g "EPUB screening survives reopening"` — 1 passed (31.1 s). [01-G]
  - `tests/e2e/m1b-creation-ui.spec.ts` — 1 passed, 1 failed: the first test fails on nav
    `游玩` missing — task 02's item 02-C, unrelated to this task (creation-ui fixture drives no
    production snapshot here; the rework's only fixture touch is the additive
    `agentTrace.chapterRecords` answer). The second test (the one exercising this task's
    chapter-records surface) passes.
- Raw command outputs: `/home/shizuku/Project/Novelive-omp-artifacts/polish-2026-12-04/evidence/task01/rework1/`
  (`pnpm-check.txt`, `pnpm-build.txt`, `e2e-*.txt`, `m1b-creation-ui-error-context/`).
