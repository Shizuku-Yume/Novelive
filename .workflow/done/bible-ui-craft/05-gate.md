# 05: Gate — integration audit, visual review, full suite, and landing

Effort: bible-ui-craft
Blocked by: 01, 02, 03, 04
Check: `pnpm check && pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/bible-ui-craft-2026-12-05/headless npx playwright test`
Spec: `.workflow/specs/bible-ui-craft.md`.

## Goal

Verify on the integrated `bible-ui-craft/integration` build that Tasks 01–04 work cleanly together end to end, pass `pnpm check` and the full headless Playwright e2e suite, pass visual/UX review on captured dark & light screenshots, and fast-forward `bible-ui-craft-main`.

## Round one (complete audit, write every finding down)

1. **Contract & code audit**: Read `.workflow/specs/bible-ui-craft.md` and every archived task file under `.workflow/done/bible-ui-craft/`. Verify each deliverable of Tasks 01–04 on `bible-ui-craft/integration`:
   - Clean first-volume synthesis yields 0 pending proposals (no 125-item fake queue), raw internal IDs (`综合候选：character/new-character-`) never appear in UI, direct edit on candidate promotes to confirmed, `bible.confirmBatch` works atomically, `bible.get` embeds proposals with zero N+1 `proposal.get` fan-out.
   - Real CJK weights (400/500/700) loaded, `font-synthesis-weight: none` active, dark surface ladder visible, dark opaque surfaces free of `backdrop-filter`, View Transitions + `<SlidingIndicator>` + edge-slide `Drawer` + SWR cache active, zero `transition: all` in shared components.
   - 设定集 Codex workbench full-width (`width="full"`), no legacy 460px modal candidate drawer, inline conflict compare + keyboard nav + optimistic resolve, zero bare floating pencils on empty fields, per-category layouts clean, 4 locales complete.
   - `AppShell` isolated from `production.snapshot`, `ChapterRow`/`MessageParts`/`SentenceList`/`Library` memoized, Runs idle polling removed, images carry `decoding="async"`.
   Write findings table to `/home/shizuku/Project/Novelive-omp-artifacts/bible-ui-craft-2026-12-05/gate-audit.md`.
2. **Visual verification (headless Playwright)**:
   - Capture screenshots on the built integrated app into `.workflow/evidence/bible-ui-craft/gate/`:
     - 设定集 (dark + light, 1440×900 & 1920×1080): characters (clean unreviewed + active inline conflict), relations, locations, timeline, foreshadowing, glossary, inline field edit mode, and narrow width with Agent panel docked.
     - Library, Production, Editor, and Usage pages in dark mode to confirm surface hierarchy, crisp CJK headings, and zero regressions.
   - Inspect every screenshot (or delegate visual inspection to `design-advisor` with screenshot paths) to catch clipped text, broken alignment, contrast regressions, or leftover raw IDs.
3. **Full verification**:
   - Run `pnpm check` (`typecheck`, `lint`, full `vitest run`).
   - Run full headless e2e suite: `pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/bible-ui-craft-2026-12-05/headless npx playwright test`.
   - Record full results in `/home/shizuku/Project/Novelive-omp-artifacts/bible-ui-craft-2026-12-05/gate-suite.md`.
4. **Grade findings**: `blocking` / `major` / `minor`.
   - Send `status: rework` ONLY for blocking or major defects (with exact `targets`, `feedback` file, and `deps` only if one target genuinely depends on another).
   - Fix minor defects directly in your own worktree with a worker + reviewer, or record non-blocking follow-ups in `/home/shizuku/Project/Novelive-omp-artifacts/bible-ui-craft-2026-12-05/followups.md`.

## Landing

After all checks pass and this task file is archived to `.workflow/done/bible-ui-craft/05-gate.md` on `bible-ui-craft/integration`:
- Fast-forward `bible-ui-craft-main` without touching `main` or `/home/shizuku/Project/Novelive`'s working tree:
  `git -C /home/shizuku/Project/Novelive fetch . bible-ui-craft/integration:bible-ui-craft-main`
- Write `/home/shizuku/Project/Novelive-omp-artifacts/bible-ui-craft-2026-12-05/done-05.json` with `head` = `git -C /home/shizuku/Project/Novelive rev-parse bible-ui-craft-main`.

## Check

```sh
pnpm check
pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/bible-ui-craft-2026-12-05/headless npx playwright test
```

## Progress

### Round 1 — audit, visual review, full suite (2026-12-05/06, head `ec64da04`)

- **Contract & code audit** (`gate-audit.md`): verified Tasks 01–04 deliverables on integration — bible model batch/atomic APIs, CJK font weights + font-synthesis-none + surface tokens, codex workbench full-width rework, perf memos/polling/decoding. Findings graded; blocking/major defects sent back as rework round 1.
- **Visual review** (`gate-visual.md`, screenshots in `evidence/gate/`): dark & light captures of 设定集 tabs, library, production, editor, usage at 1440×900/1920×1080. 11 minor findings recorded to `followups.md`; glossary table overflow and index-search input styling graded blocking/major.
- **Full suite + baseline comparison** (`gate-suite.md`, `gate-baseline.md`): 4 deterministic e2e failures at `ec64da04`; base (`fe28d659`) comparison proved 3 were regressions from tasks 02/03 and 1 pre-existing (`m4-usage-cost` `$` assertion after `40ad379f`).

### Rework round 1 — 7 items, all fixed and verified

| # | Item | Fix |
|---|------|-----|
| 1 | NAV-3 cleanup wiped just-written package ref during VT-deferred navigate (prototype-parity:220) | `shell/work-nav.ts` `projectMemoryStale` returns false for refs `parsePackageMemoryRef` parses; unit-tested in `tests/unit/ui-work-nav.test.ts` |
| 2 | Stale deferred VT navigation clobbered newer `location.hash` write (m4-gate:527) | `shell/route-transition.ts` reworked: navigation runs synchronously in the event handler; capture correctness moved to render-hold lock + `HeldRoutes`; three release paths unit-tested in `tests/unit/ui-route-transition.test.ts` |
| 3 | Glossary table overflow/clipping at 1440×900 | real `.colSource` width (9.5em), `.colPronunciation` ≥7em, widths on `thead th`, empty-field ghosts nowrap+ellipsis |
| 4 | Index search input browser-default styling | design-system tokens matching `Form.module.css .input` |
| 5 | `m4-usage.spec.ts` `propose()` drove removed chip/drawer | migrated to inline-conflict UI (`bible-conflict-cta` → `bible-conflict-compare` → `bible-adopt-new`) |
| 6 | `m4-gate.spec.ts` 河岸过期提醒 segment same stale flow | migrated likewise |
| 7 | `m4-usage-cost.spec.ts` `$` assertion stale since `40ad379f` | inverted to cost-free assertions, connections split/filter assertions retained |

### Re-verification (head `c45851ba`, reports `reverify-code.md` + `reverify-run.md`)

- **Static re-review** (`reverify-code.md`): all 7 rework items confirmed fixed in code; no blocking/major regressions; 2 minors (R1 stale `colNote` class — fixed at landing; R2 pre-existing unmemoized `switchItems` — recorded in `followups.md`).
- **Dynamic re-verification** (`reverify-run.md`):
  - `pnpm build` exit 0
  - targeted e2e (prototype-parity, m4-gate, m4-usage, m4-usage-cost; workers=1): **16/16 passed** (3.0m) — all four previously-deterministic failures gone
  - shell unit tests (`ui-route-transition`, `ui-work-nav`): **36/36 passed**
  - `NL_REPLAY=strict pnpm check` exit 0: typecheck+biome clean (0 errors), vitest **178 files / 2239 passed / 2 skipped**
  - full e2e (workers=2, 115 tests): **112 passed / 3 skipped / 0 failed / 0 flaky**
- Minors and flakes recorded in `followups.md` (artifacts dir).

**Check after:** `.workflow/evidence/bible-ui-craft/reverify-run.md`（`NL_REPLAY=strict pnpm check` exit 0，2239 通过 / 2 跳过；全量 e2e 112 通过 / 3 跳过 / 0 失败）、`.workflow/evidence/bible-ui-craft/gate-suite.md`、`.workflow/evidence/bible-ui-craft/gate-visual.md`、截图 `.workflow/evidence/bible-ui-craft/gate/`。
**Review:** pass (base c45851ba, reviewer gate-05 reverify-code)；第 1 轮 7 项返工全部修复，`.workflow/evidence/bible-ui-craft/reverify-code.md` 无 blocking/major。
