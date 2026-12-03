# 05 — Platform: hang detection, desktop shell behavior, error plumbing, consistency

Spec: `.workflow/specs/polish2612.md`. Findings owned: ledger row "05 platform"; read those IPC
items in `CrossCuttingUxAudit.md`.

## Goal

The app never hangs on an infinite spinner, behaves like a normal desktop app across restarts,
and every page uses the same error/notice plumbing.

## Must deliver

1. **Hang detection** (IPC-19) (`apps/desktop/src/preload/**`, `apps/desktop/src/main/**`,
   `packages/creator/src/registry.ts` / `host-runtime/**`): a creator heartbeat/watchdog so a
   wedged-but-alive creator maps onto the existing breaker/restart path, plus soft timeouts for
   fast read commands (`library.list`, `config.get`, `production.get`, `bible.get`, `usage.list`
   …; never for generation commands) surfacing "创作端响应异常缓慢" with a restart action. Add an
   e2e that SIGSTOPs the creator and asserts the UI recovers (extend `m0-lifecycle.spec.ts`).
2. **Desktop shell**: persist and restore window bounds/maximized (IPC-16); main-process locale
   persisted and read at startup so tray/quit/update dialogs match the chosen language (IPC-15);
   package open during window load never dropped, navigation via toast (IPC-25); power-save
   blocker counts chat/agent workflow runs (IPC-26); cache directory LRU sweep at creator start
   (IPC-32).
3. **Error plumbing** (`packages/ui/src/components/Feedback.tsx`, `format/errors.ts`):
   `ErrorNotice` gets a first-class dismiss (IPC-20) and the AppShell boundary uses it; one
   documented rule for toast vs inline in DESIGN.md (IPC-23); remove `humanizeError` bypasses
   outside files owned by tasks 01–04 (IPC-29: e.g. the CJK regex duplicate is in
   `GlobalProductionQueue.tsx` — that file is task 01's; export the helper and leave a note in
   Progress so 01/the gate switches it); events backfill guidance for ChapterRecords is 01's —
   provide, if needed, a persisted-records read helper only (IPC-09: chapter records rebuilt from
   the run journal so they survive creator restart — coordinate: you own
   `packages/creator/src/agent/trace.ts` helpers, 01 owns the drawer).
4. **Dead surface** (IPC-21): delete `import.txt` and `model.suggestContextWindow` if still
   unused after reading tasks 02/04 (they may wire the latter into the model editor — check
   `git log` on the integration branch before deleting), and gate `debug.*` commands to
   `NL_E2E`.
5. **Accessibility** (IPC-27): `.row-actions` visible on `:focus-within`; keyboard reachability
   of row actions and candidate radios; visible focus rings from tokens.
6. **Width** (spec rule 6 + DESIGN.md 内容宽度): audit `Page width=` usage; list pages ≤960,
   forms ≤760, workbenches full; fix outliers. Do not restyle pages beyond width tokens.

## Not yours

Feature pages owned by 01–04 (touch them only for the one-line plumbing switches listed above,
and list each in Progress).

## Check

```
pnpm typecheck && pnpm lint && stylelint 'packages/ui/src/**/*.css' && pnpm vitest run tests/unit/m5-locales.test.ts $(rg -l "registry|preload|window-frame|power|i18n" tests/unit)
pnpm build && env -u WAYLAND_DISPLAY -u DISPLAY xvfb-run -a npx playwright test tests/e2e/m0-lifecycle.spec.ts tests/e2e/m0-shell.spec.ts tests/e2e/m4-single-instance.spec.ts tests/e2e/m4-tray.spec.ts tests/e2e/m5-locales.spec.ts
```

## Progress

(fill in before archiving)
