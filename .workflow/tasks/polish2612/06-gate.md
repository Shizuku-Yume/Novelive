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

(fill in before archiving)
