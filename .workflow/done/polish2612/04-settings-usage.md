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

Landed (four slices, reviewed by read-only reviewers, all checks below green):

**Preflight backend** — `packages/creator/src/config/preflight.ts` (wire schemas, single source,
re-exported through `contract/index.ts`; `config.preflight` command input `{}` → `{roles[], ok}`),
`preflight-compute.ts` (pure per-role resolution of all 10 production roles + 5 chat roles + image
through the real `textModel`/`imageModel` paths, problems `missing_model|missing_key|missing_url|
missing_context|vision_required` with role+slot, sources provider/legacy/unassigned).
`InvalidConfigError` thrown by `buildTextModel`/role resolution; machine-string wire form
`invalid_config:problem=<p>:role=<r|->:slot=<s|->` (and `vision_unsupported:…` for vision), parsed by
`packages/ui/src/format/errors.ts` into localized copy naming the role with 去设置修复 hint.

**Settings UI** — `ModelPreflightNotice` component (`packages/ui/src/components/`) listing broken
roles with deep link `/settings/models?tab=roles`; mounted in the import wizard step 1 and the
production page header — the two cross-file one-line insertions are exactly
`packages/ui/src/pages/import/ImportPage.tsx:254` and
`packages/ui/src/pages/production/ProductionPage.tsx:335` (plus their import lines). RolesTab shows
effective bindings from the preflight table with unassigned-role warnings; migration reports
outcomes; dirty-form guard on provider switch/add/migrate/navigation; rail warnings for invalid
URL/empty key; confirmed `config.reset` copy listing losses + `.bak` backup note.

**Onboarding** — `WelcomeModels.tsx`: empty submit skips without writing any provider/assignment;
partial input validated inline (missing key/invalid URL write nothing); primary action 测试并继续
via `model.testText` with `probeCapabilities: true` (forced_tool/strict_schema/vision probes gate
completion), failure inline with explicit 仍然继续; image model testable through `model.testImage`.
Cassette: `tests/fixtures/text-models/smoke/cassette.jsonl` +3 synthetic probe entries (tagged
synthetic/probe, documented in the fixture README — they are offline-authored probe responses, not
live recordings).

**Usage & cost** — `usage.cost_usd/cost_priced` actually persisted from pi-ai usage cost for text
and images (`imageBatchCost` in `pipeline/art/models.ts` prices token-reported image responses
against the pi-ai catalog; flat-per-image/unknown models honestly null); v12 migration adding
`usage.connection` (provider/model or legacy host identity per row); app-scoped `usage.recorded`
event (`contract/events.ts`, envelope union, validated) debounced ~2 s per work in the runtime with
subscriber-set fan-out so overlapping runtimes never strip each other; `usage.list` filters
`{workId?, since?}`; live UsagePage refetching on the event, connection-aware grouping/filtering.

**Per-work spend query for task 01** — command `usage.workSpend`, input `{workId}` →
`{workId, totals:{inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,imageCount,costUsd:
number|null}, byPhase:[{phase, …same}]}`; `costUsd` null when no priced rows (0 is a real zero);
unreadable/missing binding → all-zero totals with empty byPhase. Live updates: refetch on the
app-scoped `usage.recorded` event (payload `{workId, at}`), debounce server-side.

**Docs** — `docs/ux.md` 设置与用量统计面板 + `docs/creation-pipeline.md` §6 rewritten for the real
cost-recording rule (priced vs honestly unpriced, connection identity, live panel, no budgets).

**Owned findings**
- CFG-1 done: `config.preflight` preflight table through real resolution; notice blocks no flow.
- CFG-2 done: RolesTab shows effective binding per role with source provider/legacy/unassigned.
- CFG-3 done: legacy inheritFast semantics surfaced; migration reports per-slot outcomes; warning
  banner lists not-ready roles even when some are ready (tests cover the fast-slot-only trap).
- CFG-4 done: welcome empty submit writes nothing; partial input validated; no junk provider.
- CFG-5 done: structured `invalid_config` machine strings; localized copy names the role; link to
  settings roles tab. Tested in m4-preflight + ui-format.
- CFG-6 done: dirty-draft guard on provider switch/add/migrate with confirm dialog.
- CFG-7 done: rail warnings for invalid URL/empty key; preflight surfaces per-role problems.
- CFG-8 done: confirmed reset dialog listing exactly what is lost and the `.bak` backup fact.
- USG-1 done: cost persisted for priced and unpriced models, text + image (token-priced image
  endpoints only; honest null otherwise). Tests in m4-usage-cost.
- USG-2 done: `usage.recorded` app event + live usage page (no manual refresh).
- USG-3 done: connection identity recorded per row (`usage.connection`, v12 migration), shown and
  grouped in the usage page; `usage.workSpend` per-phase projection for task 01's 已用 line.
- USG-4 done: `usage.list` input filters `{workId?, since?}`.
- ONB-1 done: 测试并继续 primary with capability probes; failure inline + explicit 仍然继续.
- ONB-2 closed as wrong: 查看使用引导 exists at `LibraryPage.tsx:565` (`{t('查看使用引导')}`).
- BDG-1 closed with evidence (contract.md §4): budget copy is reachable only through the
  NL_E2E-gated `debug.setRunBudget` harness path (packaged builds always pass `'0'`; nothing in the
  product arms a budget); neutralization impossible without breaking `tests/e2e/m1b-gate.spec.ts`
  assertions that grep the exact copy — accepted per D6 for the shipped product.
- IPC-05 done: usage page subscribes to `usage.recorded` and refetches; event validated through the
  contract envelope union.

**Cross-file insertions (allowed, kept minimal)**: the two `<ModelPreflightNotice />` mounts listed
above; `tests/fixtures/creation-ui/projection.ts` gained a `config.preflight` case (test fixture —
the production page mount calls it and the fixture's default case throws, which hung the renderer;
root-caused via m1b-creation-ui reproduction and fixed by answering `{roles:[], ok:true}` since the
projection models a working setup).

**Checks** (receipts in evidence/task04/check-*.txt):
- `pnpm typecheck` exit 0; `pnpm lint` exit 0 (38 pre-existing warnings in other slices' files).
- Task unit selection (`rg -l "config\.|usage\.|model\.test|preflight|WelcomeModels|RolesTab"` +
  eval-budget + m5-locales): 24 files, 399 tests, all pass. Includes new m4-preflight (489 lines),
  m4-usage-cost (535), ui-settings-preflight (684), ui-welcome-models (493).
- `pnpm build` exit 0; e2e headless xvfb `--workers 1`: m0-settings + m4-usage + m0-ui-shell 9/9;
  m4-usage-cost 1/1; prototype-parity `-g welcome` 2/2; full prototype-parity + m1b-creation-ui
  11/11 after the fixture fix.
- `NL_REPLAY=strict pnpm check` (CI env per .github/workflows/ci.yml): 115/118 files pass; the 3
  failing files (tests/integration/m1b-offline-dry-run, m4-series-production, m5-archive — 44 tests)
  fail byte-identically on a pristine clone of the base commit 9f82b1a (same failure-name sets
  diffed empty, same assertion signatures `expected 'preview' to be 'confirm-visual'` etc.) —
  pre-existing breakage of the production-phase machinery owned by task 01, not caused by this task
  (only shared file pipeline/art/models.ts is purely additive: 0 deletion lines). Evidence in
  check-pnpm-check.txt. Note: bare `pnpm check` without NL_REPLAY additionally fails m3-upscale by
  design (its beforeAll asserts NL_REPLAY==='strict').
- Screenshots: evidence/task04/settings-*.png (4), welcome-*.png (7), usage-*.png (2) — all present.

### Rework round 1

Both rework findings fixed by a dedicated fix worker, reviewed PASS by a read-only reviewer;
evidence in `evidence/task04/rework-*.log`.

**04-A — m4-gate W1 invalid_config / 开始制作 strict-mode violation (blocking, closed).**
Root-cause probe **disproved the gate's hypothesis**: a legacy-only config (fast/main/writing/
visual/image slots, no providers/assignments) resolves and genuinely starts production — the new
regression test `tests/integration/m4-legacy-role-fallback.test.ts` proves `production.start` with
that config resolves the organizer role to the legacy fast slot and the first preview unit reaches
the wire carrying the legacy fast model id. The real defects were two: (1) the dead-end failure
toast — when the start genuinely failed with `invalid_config` (the m4-gate W1 path drives the
wizard through fixture steps whose book is later deleted, so the failure is real), the toast copy
told the creator to go start manually on the production page, which fails identically forever, and
its text starting with 开始制作失败 collided with the `getByRole('button', { name: '开始制作' })`
selector producing the strict-mode violation. Fixed in `ImportPage.tsx`: an `invalid_config`
failure now raises a **persistent action toast** (Toast.tsx learned action-carrying toasts never
auto-dismiss, and same-text persistent toasts dedupe instead of stacking) with a 前往模型设置
action deep-linking `/settings/models?tab=roles` — the same target as the preflight notice; other
failures keep the manual-start copy. (2) the stale fixture filename in `tests/e2e/m4-gate.spec.ts`:
the W1 legacy import used `legacy.md`, but the import contract only accepts `.txt`/`.epub`/`.pdf`;
renamed to `legacy.txt` — this was the actual source of the start-failure the test surfaced, not a
config regression. Regression coverage: `tests/integration/m4-legacy-role-fallback.test.ts` +
`tests/e2e/m4-gate.spec.ts` W1 green + a toast-probe e2e run proving the persistent action toast.

**04-B — usage page raw projectId for unreadable entries (minor, closed).** `UsagePage.tsx` no
longer prints raw binding ids as row labels: rows show the remembered work title (or localized
无法读取的工程 when absent), the localized reason, the binding's directory (`~/`-shortened) as the
locating cue, and only a shortened 8-char id as a diagnostic hint — consistent with the page's
other rows per the task05 humanize handoff. Doing so exposed and fixed a real backend bug in the
same pass: `usage/index.ts` `listUsage` read each `projects/<id>` binding file whole as the
directory, but `remember` writes two lines (directory + title), so the newline poisoned the path
and **every titled project was falsely reported moved**. The binding is now parsed line-wise
(format matches the library's; parsed inline rather than importing `parseBinding` because the
library dependency chain loops back through the import wizard into the agent kernel), and
`usage/contract.ts` carries optional `title`/`directory` on `unreadableProjects` rows. Tests:
`tests/unit/m4-usage-staleness.test.ts` (titled binding no longer false-moved; titled-but-gone
binding carries title+directory) and `tests/e2e/m4-usage.spec.ts` updated to the humanized rows
( assertions strengthened, not weakened — they now pin the humanized shape).

**Checks** (receipts `evidence/task04/rework-*.log`):
- Fix-worker's `NL_REPLAY=strict pnpm check` run before handoff: 159 test files passed,
  2077 passed / 2 skipped (of 2079); lint exit 0 (25 pre-existing warnings / 2 infos in other
  slices' files, unchanged baseline).
- `tests/e2e/m4-gate.spec.ts -g W1` headless xvfb: 1 passed (rework-w1-final.log, 9.2 s).
- `tests/e2e/m4-usage.spec.ts` headless xvfb: 1 passed (rework-m4-usage.log, 13.6 s).
- Toast-probe e2e: 1 passed (rework-toast-probe.log); screenshot evidence
  `rework-wizard-config-toast.png` shows the persistent 前往模型设置 action toast.
- Regression sweep: m4-import-join 1/1, m0-settings+ui-shell 8/8, m1b-wizard 3/3 — all green.
- Post-merge results (landing worker, after merging polish2612/integration into this branch —
  one conflict in usage/index.ts resolved keeping both intents: integration's zero-dependency
  `project/binding.ts` `parseBinding` is the canonical parser — task 03's binding reader module
  is dependency-free so the cycle my inline-parse comment feared does not exist — and this
  rework's title/directory-carrying unreadable rows ride on the same parse):
  `NL_REPLAY=strict pnpm check` — 159/160 files, 2077 passed / 2 skipped; the single failing
  file `tests/integration/m4-series-production.test.ts` (3 tests: sequel painter key visual,
  failing regeneration batch, production.stop abort) is flaky under full-suite parallel load —
  standalone rerun passes 21/21 twice consecutively (landing-series-standalone-rerun.log);
  failure signatures match the pre-existing baseline breakage documented in round 0
  (confirm-visual gate machinery owned by task 01; no overlap with this task's diff).
  `pnpm build` exit 0; post-merge e2e headless xvfb: `m4-gate.spec.ts -g "W1 five formats"`
  1 passed (17.4 s, landing-w1.log), `m4-usage.spec.ts` 1 passed (23.8 s, landing-m4-usage.log).
