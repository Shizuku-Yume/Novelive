# polish2612 — product polish: control, visibility, no dead ends

**Status:** done
**Accepted:** 2026-12-04 by user (maintainer)

Approved by the maintainer (2026-12-04). Branch base: `product-polish` (snapshot of the
maintainer's working tree). Audit evidence (read these, they cite file:line):

- `/home/shizuku/Project/Novelive-omp-artifacts/polish-2026-12-04/audit/ProductionPipelineAudit.md`
- `/home/shizuku/Project/Novelive-omp-artifacts/polish-2026-12-04/audit/ImportToPlayerFlowAudit.md`
- `/home/shizuku/Project/Novelive-omp-artifacts/polish-2026-12-04/audit/SettingsModelsAudit.md`
- `/home/shizuku/Project/Novelive-omp-artifacts/polish-2026-12-04/audit/EditorBibleAgentAudit.md`
- `/home/shizuku/Project/Novelive-omp-artifacts/polish-2026-12-04/audit/CrossCuttingUxAudit.md`

## Why

The maintainer ran a real book (9-chapter EPUB) end to end. Volume preparation ran >60 minutes
(9 previews, ~48 synthesis runs, ~34 illustration screenings, ~30 drawing runs) while the
production page showed a static "需要几分钟" banner, "共 0 章 / 暂无章节", no stop, no start, no
per-stage progress, and the sidebar said "空闲 · 没有排队的作品". Earlier the same week: an EPUB
failed on `&nbsp;`, the player dead-ended on "打开本地工程", the library reported an unreadable
work after a volume merge, and the production page spun forever. The audits found the same
pattern everywhere: the backend can do far more than the UI exposes, long operations have no
progress or cancel, surfaces go stale, and errors dead-end.

## Product rules (apply to every task)

1. **Every operation that can run longer than ~5 s shows what it is doing and can be stopped.**
   Progress is real (counts from real data), never fabricated. Stopping is honest: it aborts
   in-flight model calls and the state says 已停止 until the creator continues.
2. **Every state has a next action.** No screen may leave the creator with only a spinner, only
   an error, or only "返回". Errors name the cause in the creator's language and offer the fix
   (retry, open settings at the broken role, relocate a folder, …).
3. **One source of truth per state.** Library card, work overview, production page, sidebar
   queue and tray must derive a work's state from the same backend data and use the same words.
   Global status words stay `空闲 / 制作中 / 已停止 / 待确认` (DESIGN.md); chapter words stay
   `已发布 / 制作中 / 等待` + `需要处理`. Preparation is shown as 制作中 with detail "准备中 · …".
4. **Paid model output is never silently thrown away.** Leaving a page does not lose a finished
   rewrite/redraw; closing a modal cancels the request instead of letting it burn.
5. **Surfaces stay live.** Pages that show state changed by background work subscribe to creator
   events (add work-scoped events where missing); no manual refresh needed.
6. **Follow DESIGN.md** (one primary action per page, tokens only, ScrollArea, no breathing dots,
   ProgressBar for progress, lucide 1.8 icons, copy rules) and keep all four locales complete
   (`node tools/i18n/locales.ts extract` then fill en/ja/zh-TW; `tests/unit/m5-locales.test.ts`).
7. **Docs follow behavior.** When behavior changes, update `docs/ux.md`, `docs/creation-pipeline.md`
   or the relevant doc in the same task, in the docs' own style (Chinese, user terms).

## Decisions (fixed; do not re-litigate)

- **D1 Preparation is a first-class, persisted state machine.** Per work:
  `idle` (never started) → `running` → `stopped` | `failed` | `blocked` → `done`.
  Persist it in `project.db` so an app restart shows 已停止/失败/异常中断 instead of silently
  re-burning; a crash during preparation becomes `stopped` with reason `crashed` and needs 继续.
  `blocked` carries what it waits for (an earlier volume, or the visual owner work's confirm) with
  a deep link.
- **D2 Explicit start.** Opening a work page never starts model calls by itself. Preparation
  starts from an explicit creator action: the import wizard's 开始制作, or 开始制作/继续制作 on the
  production page. The run journal makes resume cheap; continuing re-runs only unfinished units.
- **D3 Stage progress.** The snapshot carries an ordered stage list for preparation:
  `preview` (per chapter, done/total), `synthesis` (per volume; units done, current step name),
  `screening` (per illustration, done/total), `candidates` (per image job, done/total; failed
  count), each with status, startedAt/endedAt, current item label, failures, and spend
  (tokens / images / reference cost from the `usage` table). Live via `production.snapshot`.
- **D4 Queue truth.** Preparing works appear in `production.getQueue` with status 准备中; the
  sidebar tone is 制作中 while any preparation runs; the queue drawer can stop/continue them.
- **D5 Chapters exist from import.** During preparation the chapter list shows every chapter of
  the work as 等待 (from `work.chapterIds`), never "暂无章节".
- **D6 Budget caps stay out** (docs/product.md: 只作参考，不设预算). Instead persist real cost
  (`usage.cost_usd/cost_priced`) and show live spend in context (production page, usage page).
- **D7 Library removal** = 从书库移除 (forget binding, keep files) plus an optional confirmed
  "同时移到回收站"; unreadable works are listed individually with 重新定位… / 移除.
- **D8 No new dependencies** unless a task file says so.

## Finding ledger

Every audit finding is owned by exactly one task (IDs from the audit files):

| Task | Findings |
| --- | --- |
| 01 production | Production audit: PREP-1..12, PROD-1..7, QUE-1..2, GATE-1..2, COST-1, TRACE-1..2; Import audit: PRD-1..9, CNF-1..3, LIB-3; Settings audit: PRD-1..6; Cross-cutting: IPC-03, IPC-04, IPC-08, IPC-14, IPC-17 (production page part); Editor audit: TR-7 |
| 02 journey | Import audit: NAV-1..4, IMP-1..7, LIB-1, LIB-2, LIB-4, PLY-1..5, SHR-1..3, WLC-1..2, CON-1..2; Cross-cutting: IPC-07, IPC-11, IPC-12, IPC-13 |
| 03 creator tools | Editor audit: ED-1..13, BI-1..8, AG-1..8, TR-1..6; Cross-cutting: IPC-01, IPC-02, IPC-06, IPC-10, IPC-31 |
| 04 settings & usage | Settings audit: CFG-1..8, USG-1..4, ONB-1..2 (BDG-1: only remove/neutralize dead budget UI copy, no caps — D6); Cross-cutting: IPC-05 |
| 05 platform | Cross-cutting: IPC-09, IPC-15, IPC-16, IPC-19, IPC-20, IPC-21, IPC-23, IPC-25, IPC-26, IPC-27, IPC-29, IPC-32 |
| 06 gate | Integration audit of all of the above, IPC-28 (e2e coverage of the main journeys), packaged AppImage |

A finding the owner proves wrong (code shows otherwise) is closed with a one-line note in the
task's `## Progress`, not silently dropped.
