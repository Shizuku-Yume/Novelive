# 06 — Gate: integration audit, journey e2e, packaged app

Spec: `.workflow/specs/polish2612.md`. Runs after 01–05 merged into `polish2612/integration`.

## Goal

Prove on the integrated build that the product meets the spec's product rules end to end, then
land `polish2612/integration` on `product-polish`.

## Round one (complete audit, write every finding down)

1. Read the spec, all five audit files and every task file's `## Progress` under
   `.workflow/done/polish2612/`. For each ledger finding, verify on the integration branch that
   it is fixed (code + a run), or closed with a valid reason. Record a table in
   `<ART>/gate-ledger.md`: finding, owner, status, evidence.
2. Journey e2e (headless, cassettes/replay, isolated `--user-data-dir` under `/tmp`): add
   `tests/e2e/polish-journey.spec.ts` covering the maintainer's real path with a synthetic EPUB
   containing `&nbsp;` and illustrations: first launch → onboarding skip → preflight warning →
   import with review → explicit 开始制作 → preparation panel shows stages with moving counts and
   the sidebar says 制作中 · 准备中 → 立即停止 → 已停止 persists across an app restart → 继续 →
   confirm-visual (regenerate one candidate) → first chapter → 游玩 before/after publish →
   editor edit while production idle → bible live entries → library remove/relocate. Screenshots
   of each step into `<ART>/evidence/gate/`.
3. Run `pnpm check` and the full e2e suite (`pnpm build && env -u WAYLAND_DISPLAY -u DISPLAY
   xvfb-run -a npx playwright test`). Record results.
4. Package: `cd apps/desktop && pnpm package:linux`; check the AppImage size stays near 216 MB
   and `app.asar` has only `out/`, `node_modules/`, `package.json` at top level; launch the
   packaged app headless against a throwaway profile and capture the library and production
   pages.
5. Grade every finding blocking / major / minor. Rework only for blocking/major (targets + one
   feedback file). Fix minors yourself with a worker + reviewer, or list them in
   `<ART>/followups.md`.

## Landing

Land on `product-polish`: in the integration worktree, after all checks pass,
`git -C /home/shizuku/Project/Novelive fetch . polish2612/integration:product-polish` (fast-forward;
never check out `main`, never touch the maintainer's main working tree). Then write the done
file with `head` = `git rev-parse product-polish`.

## Check

```
pnpm check
pnpm build && env -u WAYLAND_DISPLAY -u DISPLAY xvfb-run -a npx playwright test
```

## Progress

Gate ran 2026-12-04 on polish2612/integration over the 01–05 merged tree. All artifacts under
`/home/shizuku/Project/Novelive-omp-artifacts/polish-2026-12-04/` (`<ART>` below); evidence in
`<ART>/evidence/gate/` (21 journey screenshots 01–21, ledger-A/B runtime screenshots, packaged-app
screenshots, full-run and rerun logs).

### Round one — audit

1. **Ledger verification** (`gate-ledger.md`): every finding from tasks 01/04 (Ledger A: 60 rows)
   and 02/03/05 (Ledger B: 70+ rows) verified on the integration branch by code reading plus runs.
   Nearly all fixed; IPC-09 graded partial/major (journal helper delivered but never wired into the
   drawer — cross-task handoff hole), IPC-29 partial/minor (raw-error passthroughs on three
   surfaces). No blocking defects in ledger scope.
2. **Full suite baseline** (`gate-suite.md`): `pnpm check` — vitest 2069 passed / 1 failed
   (m4-series-production flaky under parallel load) + m3-upscale env hard-fail; e2e full run
   83 passed / 26 failed / 3 skipped. Serial rerun on a quiet machine confirmed 23 deterministic
   failures in 6–7 regression clusters (marks proposals lost, player open-gate contract, replay-gate
   harness bundle drift, nav-gating fixture skew, join-wizard contract, snapshot schema vs tray
   fixtures, organizer-role invalid_config) — graded BLOCKING, rework round 1 dispatched to all
   five tasks (`gate-feedback.md`, `done-06-rework-round-1.json`).
3. **Packaging** (`gate-package.md`): PASS. AppImage 215,836,208 bytes (~216 MB, within tolerance);
   asar top level exactly `out/ node_modules/ package.json`; packaged app boots clean headless on a
   throwaway profile, zero console errors, sharp/onnxruntime natives verified working in the exact
   packaged binary; library + production pages screenshotted. Two minors (sharp startup warning
   noise, duplicate pdf.worker.min.mjs).

### Rework round 1 results

All five tasks landed their rework (01-A..01-H, 02-A..02-F, 03-A..03-C, 04-A/04-B, 05-A). Gate
re-verification (`gate-reverify-review.md`, `gate-reverify-suite.md`, `gate-reverify-baseline.md`):
every item FIXED except two PARTIALs with written justifications (04-A — closed with a different
root cause than hypothesized: stale `legacy.md` fixture filename + dead-end toast, no config bug
ever existed; 05-A — justified environmental adaptation). Serial reverify: 10 previously-deterministic
failures fixed; remaining 4 failures proven byte-identical on the pre-effort baseline
(`9f82b1a7`) — Xvfb-no-WM artifacts, not regressions — and subsequently fixed harness-side.

### Defects the gate itself found and fixed (this branch, uncommitted until landing)

- **Stale preflight banner** — `usePreflight` only reloaded on `creator.ready`, so the import
  wizard/production banner never cleared after `config.update` in the same mount. Fixed in product
  with a new app-scoped `config.changed` contract event (published after `config.update`/`config.reset`
  + settings refresh; subscribers re-read `config.preflight`), wired into `ModelPreflightNotice`;
  documented in docs/architecture.md. Unit tests pin publish + real unsubscribe semantics.
- **Regen failing for EPUB-imported pools** — `assembleVisual` reassembly after a candidate
  regeneration ran on the merged pool (generated + imported), producing 3+N mainVisuals; the
  contract's exact-3 validation then threw inside emit *after* the repaint had already succeeded,
  surfacing only as a transient toast and masquerading as a hang. Fixed by filtering the generated
  lanes to `candidates/` cache paths; imported entries never leave `importedIllustrations`.
  Regression test `tests/integration/production-imported-visuals.test.ts` with a revert-proof.
- **Bible banner never clearing** — `peekPreparation` reported running for any live preparation
  object (finished preparations are never evicted), and the session-branch probe raced against a
  resolved-promise sentinel that can never lose — so 正在整理设定 never cleared while the app lived.
  Fixed with macrotask sentinels (0ms timers, cancelled via clearTimeout once the race settles)
  in both branches; integration test pins undefined/running/done transitions.
- **Replay cassette append race** — concurrent paint lanes interleaved multi-write cassette rows
  and readers parsed truncated JSONL; appends/reads now serialize per file through a process-wide
  promise chain. Regression test writes 64KB rows across 8 lanes with interleaved readers.
- **E2e harness environment** — bare-Xvfb artifacts proven on the baseline fixed harness-side:
  virtual screen raised to 1920x1080 (frameless exact-screen-size windows get clamped 1px/axis),
  `tests/e2e/support/window-manager.ts` spawns openbox when no WM is present (minimize/maximize/focus
  are WM-mediated no-ops otherwise); m4-gate W3 wraps its real-host test with the WM helper, test
  body byte-identical. README/README.zh-CN document the xvfb + x11-utils + openbox prerequisite.

### Journey e2e (`tests/e2e/polish-journey.spec.ts` + `tests/fixtures/cassettes/polish-journey/`)

The maintainer's real path in one serial flow, strict replay, fully /tmp-isolated: first launch →
onboarding skip → preflight warning *and its clearing through the real config.changed path* → EPUB
import with review (synthetic `&nbsp;` + two-illustration book) → explicit 开始制作 with a
nothing-burns-before-click proof via the replay-gate request counter → preparation stages with
strictly moving counts and sidebar 制作中·准备中 → 停止准备 with dialog copy → restart persistence
with a no-reburn proof → 继续 → confirm-visual with EPUB lane + one candidate regenerated through
重出这张 → first chapter → 游玩 before/after publish → editor line edit saved while idle → bible
live entries with organization banner clearing → library remove/relocate through the real picker.
21 step screenshots in `evidence/gate/`. Cassette is complete (50 rows, fully synthetic,
secrets-audited); the author drives `session.continue` explicitly per the spec's honest-start
contract. Final verdict: **3 consecutive green runs (~49 s each, variance < 1 s)**.
Gate diff review (`gate-diff-review.md`) found no blocking findings; its two majors + four minors
were fixed before landing (dead dialog-mock parameter removed, review-step comment corrected to
exactly what is asserted, strict costume pick, missing-log empty assertion in teardown, sentinel
timer cancellation, architecture-doc config.changed line, cassette README status corrected).

### Final checks (post-review-fix state)

- `NL_REPLAY=strict pnpm check`: typecheck PASS, lint PASS (exit 0; 25–26 pre-existing warnings in
  untouched files), vitest 2121 passed / 2 skipped / **1 failed — the known-flaky
  m4-series-production file under parallel load; rerun alone: 22/22 PASS** (recorded; different
  test in the file each time across the effort — test-sync sensitivity, followup #13).
- `pnpm build`: PASS.
- Journey spec alone, `--workers=1`, headless wrapper: **3 consecutive green runs**.
- Full e2e suite `--workers=1` headless: see counts in the landing report; expected green except
  the documented environmental skips (m4-tray session-bus ×2, m5-packaged ×1).

### Followups

Minor/deferred findings recorded in `<ART>/followups.md` sections 1–14: candidates-batch per-job
watchdog gap, m3-upscale env hard-fail, biome warnings, pdf.worker duplication, sharp startup
notice, ledger minor rows, agent-session open fragility, production.get re-publish amplification,
crash-recovery identity fallback, screening fallback persistence, seedChapterTaskRows OR IGNORE,
cassette row-count variance + regen toast visibility, m4-series vitest flakiness, 04-A root-cause
record.
