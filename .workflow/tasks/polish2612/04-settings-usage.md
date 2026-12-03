# 04 — Settings, models, preflight, usage & cost, onboarding

Spec: `.workflow/specs/polish2612.md`. Findings owned: ledger row "04 settings & usage"; read
every item in `SettingsModelsAudit.md` (CFG, USG, ONB, BDG-1) and IPC-05 in
`CrossCuttingUxAudit.md`. The Settings audit's PRD-1..6 belong to task 01.

## Goal

A creator always knows which model serves which role, cannot start production into a broken
configuration without being told exactly what to fix, and can see what production costs while
it runs.

## Must deliver

1. **Preflight** (`packages/creator/src/config/**`, `runtime-models.ts`, `models/text/model.ts`):
   `config.preflight` (or a field in `config.get`) resolving all production roles + chat roles +
   image through the real resolution path, returning per-role source/provider/model/vision/
   context and structured problems (`missing_model|missing_key|missing_url|missing_context|
   vision_required`) (CFG-1, CFG-2). `buildTextModel` and role resolution throw structured
   `invalid_config` problems carrying role/slot instead of English sentences; `format/errors.ts`
   maps them to localized copy naming the role with a link to settings (CFG-5).
2. A reusable `ModelPreflightNotice` component (in `packages/ui/src/components/` or
   `pages/settings/`) that lists broken roles with deep links to `/settings/models?tab=roles`.
   Mount it in the import wizard's first step and on the production page header (two one-line
   insertions in files owned by 02/01 — keep them that small and mention them in Progress).
3. **Roles tab** (`pages/settings/models/**`): show the effective binding per role and sub-role
   from the preflight table (source provider vs legacy vs unassigned), warnings for unassigned
   roles after migration; migration reports skipped/incomplete slots (CFG-3); dirty-form guard
   on provider switch/navigation and explicit copy when test/fetch saves first (CFG-6); rail
   warning for invalid URL/empty key (CFG-7); confirmed `config.reset` listing what is lost and
   that a backup is kept (CFG-8).
4. **Onboarding** (`pages/welcome/WelcomeModels.tsx`): empty submit = skip without writing a
   junk provider; partial input validated; primary action is 测试并继续 using `model.testText`
   with `probeCapabilities`, failure inline with "仍然继续" as an explicit choice; image model
   testable (CFG-4, ONB-1); verify the library-empty-state 查看使用引导 entry exists (ONB-2).
5. **Usage & cost** (`packages/creator/src/usage/**`, `models/text/stream.ts`, image usage
   sites, `pages/usage/**`, `contract/events.ts` union addition): persist `cost_usd`/
   `cost_priced` from pi-ai usage cost (zero-cost catalog = unpriced) for text and images
   (USG-1); app-scoped debounced `usage.recorded` event and a live usage page (USG-2, IPC-05);
   provider/connection identity recorded per row and shown, `usage.list` filter by work/since
   (USG-3, USG-4); expose a small per-work spend query the production page (task 01) can use —
   document its shape in Progress.
6. **Budget** (BDG-1, decision D6): no caps. Make sure no user-facing surface can show
   "模型预算不足"/budget copy in the real product; keep harness-only machinery working
   (`tests/unit/eval-budget.test.ts`).
7. Docs: `docs/ux.md` 设置与用量统计面板, `docs/creation-pipeline.md` §6 (cost recording).

## Not yours

Production pages/state (01) beyond the one notice mount, import wizard beyond the one notice
mount (02), editor/bible/agent (03), desktop main/IPC plumbing (05).

## Check

```
pnpm typecheck && pnpm lint && pnpm vitest run $(rg -l "config\.|usage\.|model\.test|preflight|WelcomeModels|RolesTab" tests/unit) tests/unit/eval-budget.test.ts tests/unit/m5-locales.test.ts
pnpm build && env -u WAYLAND_DISPLAY -u DISPLAY xvfb-run -a npx playwright test tests/e2e/m0-settings.spec.ts tests/e2e/m4-usage.spec.ts tests/e2e/m0-ui-shell.spec.ts
```

Add tests for: preflight problems per role with providers vs legacy vs unassigned; structured
invalid_config copy names the role; cost persisted for priced and unpriced models; usage page
updates on `usage.recorded`; welcome empty submit writes nothing.

## Progress

(fill in before archiving)
