# Closeout: polish2612

**Accepted:** 2026-12-04 by user (maintainer)

## Shipped

Tasks 01–06 are landed on `main` (all `polish2612/*` branches were ancestors of `main`; branches and worktrees removed at close).

- **01 production control** — persisted preparation state machine, per-stage progress with real counts, explicit start/stop/continue, preparing works in the queue, chapters listed from import, real cost instead of budget caps.
- **02 journey** — import wizard resume/cancel, library management (remove/relocate), navigation, work settings, player and share flows without dead ends.
- **03 creator tools** — editor, bible and agent panel: live surfaces, no lost paid output, no manual refresh.
- **04 settings & usage** — settings, model preflight, usage and cost, onboarding, humanized unreadable-usage rows and `invalid_config` action toast.
- **05 platform** — cross-cutting IPC/event findings (drained frame, heartbeat through drain, and the rest of the platform ledger).
- **06 gate** — ledger audit of every finding, `tests/e2e/polish-journey.spec.ts` (the maintainer's real path, strict replay, 3 consecutive green runs), packaged Linux AppImage check, one rework round; gate-found defects fixed (`config.changed` event, EPUB-pool regeneration, bible banner, cassette append race, e2e harness window manager).
- Post-gate: workflow run history page and `bible.get` no longer blocking the creator (`a20c23e9`).

## Verification

- At close, on `main` `a20c23e9`: `NL_REPLAY=strict pnpm check` → exit 0; typecheck and lint pass (26 warnings, 2 infos, none new errors); vitest `166 files passed`, `2125 passed | 2 skipped`.
- Gate receipts (06-gate Progress): AppImage 215,836,208 bytes, asar top level `out/ node_modules/ package.json`, packaged app boots clean headless; journey spec 3 consecutive green runs.
- Not re-run at close: the full Playwright suite. The gate task recorded its final full-suite counts only as "see the landing report", which is not in this tree; the journey spec and the gate's serial reverify are the recorded e2e evidence.

## Key decisions & plan changes

- Rework round 1 after the gate's first full-suite run (23 deterministic e2e failures in 6–7 clusters, graded blocking) went back to tasks 01–05; gate reverify: all items FIXED except two justified PARTIALs (04-A, 05-A).
- Budget caps stay out (spec D6); real cost is persisted and shown in context instead.

## Waived checks & skipped reviews

- None recorded as waived. Archived task files 01–06 do not carry `Check after:` / `Review:` lines in the validate format; their proof lives in each task's `## Progress` and the gate's `gate-*.md` artifacts under `/home/shizuku/Project/Novelive-omp-artifacts/polish-2026-12-04/`.

## Remaining debt & follow-ups

- Minor/deferred findings 1–14 in `/home/shizuku/Project/Novelive-omp-artifacts/polish-2026-12-04/followups.md`: candidates-batch per-job watchdog gap, m3-upscale env hard-fail, biome warnings, pdf.worker duplicate, sharp startup notice, IPC-09 journal helper not wired into the drawer (major, partial), IPC-29 raw-error passthroughs on three surfaces, production.get re-publish amplification, m4-series-production vitest flakiness under parallel load, and others.
- Audit artifacts live outside the repo (`Novelive-omp-artifacts/polish-2026-12-04/`); copy them somewhere durable if you want the evidence kept.
