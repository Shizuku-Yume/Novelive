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
   - Capture screenshots on the built integrated app into `/home/shizuku/Project/Novelive-omp-artifacts/bible-ui-craft-2026-12-05/evidence/gate/`:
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

(Filled by Task 05 before archiving to `.workflow/done/bible-ui-craft/`.)
