# 02: App-wide design tokens, CJK typography, dark surface ladder, and motion system

Effort: bible-ui-craft
Blocked by: none
Check: `pnpm typecheck && pnpm lint && pnpm vitest run tests/unit/ui-control-kit.test.ts tests/unit/ui-work-nav.test.ts tests/unit/m5-locales.test.ts && pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/bible-ui-craft-2026-12-05/headless npx playwright test tests/e2e/m0-ui-shell.spec.ts tests/e2e/m5-a11y.spec.ts`
Spec: `.workflow/specs/bible-ui-craft.md` (Decisions D5, D6, D7, D8).

## Goal

Eliminate the root causes of the app-wide "crude" and "unfluid" feel: real CJK font weights, crisp dark surface hierarchy without wasted GPU blurs, a positive motion & View Transitions system, a shared sliding selection indicator, SWR page caching, and isolating `AppShell` from high-frequency `production.snapshot` re-render cascades.

## Owned files

- `DESIGN.md`
- `packages/ui/src/main.tsx`
- `packages/ui/src/styles/tokens.css`
- `packages/ui/src/styles/base.css`
- `packages/ui/src/styles/shell.css`
- `packages/ui/src/components/**` (including `Page.*`, `Card.*`, `Extended.*`, `Modal.*`, `Tabs.*`, `Motion.tsx`, new `SlidingIndicator.tsx` / `SlidingIndicator.module.css`)
- `packages/ui/src/hooks/useCachedQuery.ts` (new lightweight SWR cache hook for route transitions)
- `packages/ui/src/shell/AppShell.tsx`
- `packages/ui/src/shell/AppShell.module.css`
- `packages/ui/src/panels/agent/AgentPanel.module.css` (only the layout-triggering `width` animation fix)
- `packages/ui/src/pages/usage/UsagePage.module.css` (only the layout-triggering `height` bar animation fix)
- Unit tests under `tests/unit/ui-*.test.ts` for shared primitives / shell / nav

## Must deliver

1. **Real CJK weights & typography fixes** (`packages/ui/src/main.tsx`, `styles/base.css`, `styles/tokens.css`):
   - Import already-installed `@fontsource/noto-sans-sc/chinese-simplified-{500,700}.css`, `@fontsource/noto-sans-tc/chinese-traditional-{500,700}.css`, and `@fontsource/noto-sans-jp/japanese-{500,700}.css` alongside the existing 400 imports.
   - Set `font-synthesis-weight: none;` globally on `html` so faux bold never returns.
   - Fix `.label-caps` / `.label-caps-zh`: keep `text-transform: uppercase; letter-spacing: 0.12em` for Latin only; ensure CJK labels use `text-transform: none; letter-spacing: 0.02em; font-weight: 500`.
   - Add `.prose` utility (`font-size: var(--text-14); line-height: 1.75; max-width: 68ch;`) and `.tabular-nums` (`font-variant-numeric: tabular-nums;`), applying `tabular-nums` to shared badge/count/progress/metric primitives.
2. **Dark surface lightness ladder & blur cleanup** (`styles/tokens.css`, `styles/base.css`, `styles/shell.css`, `shell/AppShell.module.css`, `components/**`):
   - Add semantic surface & hairline tokens for both light and dark themes (`--surface-canvas`, `--surface-sunken`, `--surface-raised`, `--surface-overlay`, `--hairline`, `--hairline-strong`, `--shadow-overlay`). Dark mode values: canvas `#0f0f12`, sunken `#131316`, raised `#18181c`, overlay `#1f1f24`, hairline `rgba(255,255,255,0.07)`, strong `rgba(255,255,255,0.11)`, overlay shadow `0 24px 48px -12px rgba(0,0,0,0.65), 0 0 0 1px var(--hairline-strong)`. Light theme keeps its warm paper palette mapped cleanly to the same tokens.
   - Remove `backdrop-filter` from opaque dark surfaces (sidebar, `.glass-panel` buttons/cards in dark mode, `Drawer` panel in dark mode); retain blur only where compositing over imagery (player overlays, lightbox).
   - Remove `background-attachment: fixed` on scrolling surfaces (`shell.css`) to prevent scroll repaint jank.
   - Audit and replace `--space-px-*` magic-pixel usages in `AppShell.module.css` with standard `--space-*` tokens where practical without breaking layout.
   - Ensure `Page` component cleanly supports `width="full"` (zero centering cap, full viewport workbench fill) and a compact 64px workbench header variant.
3. **Positive motion system & View Transitions** (`styles/tokens.css`, `styles/base.css`, `components/Motion.tsx`, `components/Extended.*`, `components/SlidingIndicator.*`, `shell/AppShell.*`):
   - Add motion tokens: `--ease-enter: cubic-bezier(0.2, 0, 0, 1)`, `--ease-exit: cubic-bezier(0.4, 0, 1, 1)`, `--ease-move: cubic-bezier(0.3, 0, 0, 1)`, `--dur-press: 90ms`, `--dur-exit: 140ms`, `--dur-move: 220ms`, `--dur-page: 240ms`, `--dur-sheet: 280ms`. Replace scattered per-file reduced-motion overrides with a single global `@media (prefers-reduced-motion: reduce)` token collapse (while keeping animations clean and Biome lint warning-free).
   - Build reusable `<SlidingIndicator>` component (measures active item via `ResizeObserver` / `offsetTop`/`offsetLeft` + animates `transform` & size over `--dur-move` / `--ease-move`) and wire it into the `AppShell` sidebar navigation and shared `Tabs` component.
   - Add View Transitions API route transition support in `AppShell` (`document.startViewTransition` helper wrapping navigation when supported and motion not reduced, `view-transition-name: main` on main content container, sidebar pinned, old view 120ms exit / new view 240ms enter + 6px rise).
   - Upgrade `Drawer` (`components/Extended.*`): true edge-slide `translateX(100%) → 0` over `--dur-sheet` with `--ease-enter` / exit `--dur-exit` with `--ease-exit`, softer scrim (`0.35` instead of `0.55`), `--shadow-overlay` left border/shadow.
   - Eliminate `transition: all` across `packages/ui/src/components/**` (replace with explicit properties).
   - Fix layout-triggering animations: `AgentPanel.module.css` (animate `transform` instead of `width` on the blurred panel) and `UsagePage.module.css` (animate `transform: scaleY(...)` instead of `height` on chart bars).
   - Add `packages/ui/src/hooks/useCachedQuery.ts` (in-memory SWR cache keyed by query key with instant stale render + background revalidate + invalidation) and a delayed-show option on `Skeleton` / `LoadingState` (150ms delay before showing fallback to prevent spinner flash on fast local IPC).
4. **Stop `AppShell` re-render cascade on `production.snapshot`** (`packages/ui/src/shell/AppShell.tsx`):
   - Extract `snapshotPublished` state out of `AppShell` into a tiny external store / subscription (or isolated child component) so high-frequency `production.snapshot` events do NOT re-render `AppShell` and its entire `<Outlet>` subtree.
   - Memoize `outletContext` with `useMemo` so child routes never re-render when unrelated shell state changes.
5. **Update `DESIGN.md`**:
   - Refine `DESIGN.md` to codify: CJK loaded weights + no fake bold, dark opaque surface ladder + limited blur, positive motion spec (enter/exit curves, View Transitions, `<SlidingIndicator>`), `width="full"` workbench rule, and 设定集 status vocabulary (`冲突 / 未核对 / 已确认`).

## Not yours

- Backend code under `packages/creator/**` (Task 01).
- `packages/ui/src/pages/bible/**` (Task 03).
- Page-level performance/memoization refactors in `pages/production/**`, `pages/work/**`, `pages/runs/**`, `pages/library/**`, `pages/editor/**`, `panels/agent/*.tsx`, `shell/library-store.ts` (Task 04).

## Check

```sh
pnpm typecheck && pnpm lint && pnpm vitest run tests/unit/ui-control-kit.test.ts tests/unit/ui-work-nav.test.ts tests/unit/m5-locales.test.ts
pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/bible-ui-craft-2026-12-05/headless npx playwright test tests/e2e/m0-ui-shell.spec.ts tests/e2e/m5-a11y.spec.ts
```

## Progress

Landed on branch `bible-ui-craft/02` (implementation commit `68453247`). Merged `bible-ui-craft/integration` twice while landing: first at `7d857519` (task-01 backend/bible-test files, clean), then again at `c9915b2b` after task-04 landed on integration mid-flight (clean, no lockfile change); all checks below were rerun after the final merge (HEAD `4411a759`).

### What landed

1. **Tokens / typography / DESIGN.md**: Noto Sans SC/TC/JP 500+700 fontsource imports in `main.tsx`; global `font-synthesis-weight: none` on `html`; `.label-caps` Latin-only uppercase + `.label-caps-zh` CJK variant (no transform, 0.02em, weight 500); `.prose` and `.tabular-nums` utilities with tabular-nums on badge/count/progress/metric primitives; semantic surface ladder tokens (`--surface-canvas/sunken/raised/overlay`, `--hairline/-strong`, `--shadow-overlay`) for both themes with dark opaque lightness ladder (#0f0f12 → #1f1f24); motion tokens (`--ease-enter/exit/move`, `--dur-press/exit/move/page/sheet`); single global `@media (prefers-reduced-motion: reduce)` collapse in `base.css`. `DESIGN.md` rewritten to codify all of it (CJK weights + no fake bold, dark surface ladder + limited blur, positive motion spec, `width="full"` workbench rule, 设定集 status vocabulary 冲突/未核对/已确认). `DESIGN.md` is gitignored (`.gitignore:31`) per repo convention; force-added with `git add -f` so the deliverable lands.
2. **Primitives**: new `SlidingIndicator.tsx`/`SlidingIndicator.module.css` (ResizeObserver-measured, transform-only slide over `--dur-move`/`--ease-move`) wired into `Tabs` and AppShell sidebar nav; `Drawer` true edge-slide (`translateX(100%) → 0`, `--dur-sheet`/`--ease-enter`, exit `--dur-exit`/`--ease-exit`, softer 0.35 scrim, `--shadow-overlay`); `Page` supports `width="full"` (no centering cap) + compact 64px `compactHeader` workbench variant; `Skeleton`/`LoadingState` delayed-show (150ms) to prevent spinner flash on fast local IPC; `transition: all` eliminated across `packages/ui/src/components/**` (verified: `grep -rnE "transition(-property)?\s*:\s*all" packages/ui/src/components` → empty); backdrop-filter removed from opaque dark surfaces; `background-attachment: fixed` removed from scrolling shell surface.
3. **AppShell**: View Transitions API route transitions (`shell/route-transition.ts` — `document.startViewTransition` wrapper when supported and motion not reduced; `view-transition-name: main` on main content; sidebar pinned to root snapshot; old view 120ms exit / new view 240ms enter + 6px rise), wired through `useShellNavigation` and sidebar nav clicks; high-frequency `production.snapshot` extracted into external `shell/snapshot-store.ts` subscription store so snapshot events no longer re-render AppShell/`<Outlet>`; `outletContext` memoized with `useMemo`.
4. **Layout-triggering animation fixes**: `AgentPanel.module.css` animates `transform` (clip-path/transform-based) instead of `width`; `UsagePage.module.css` bars animate `transform: scaleY(var(--bar-scale))` instead of `height`, with `UsageChart.tsx` setting the `--bar-scale` custom property.
5. **SWR hook**: `packages/ui/src/hooks/useCachedQuery.ts` — in-memory stale-while-revalidate cache keyed by query key (instant stale render, background revalidate, epoch-guarded invalidation/mutation). Delivered and unit-tested (`tests/unit/ui-cached-query.test.ts`, incl. invalidate-while-in-flight epoch supersede). **Note (a): adopting `useCachedQuery` in route pages belongs to the tasks that own those pages — task 04 for `pages/library|work|runs|production|editor`, task 03 for `pages/bible` — and was deliberately not done here by task ownership.**
6. **Tests**: new `tests/unit/ui-sliding-indicator.test.ts`, `ui-route-transition.test.ts`, `ui-snapshot-store.test.ts`, `ui-shell-context.test.ts`, `ui-cached-query.test.ts`, `ui-design-tokens.test.ts` (teeth guards: multiline-aware `transition: all` scan, single global reduced-motion collapse guard, CJK 500/700 real font-file existence); `ui-control-kit.test.ts` extended (Drawer slide, Page full/compactHeader, delayed Skeleton/LoadingState, tabular-nums); `ui-welcome-config.test.ts` updated for the 150ms LoadingState delay (fake timers).

### Files changed

`DESIGN.md` (force-added; gitignored by repo convention), `packages/ui/src/main.tsx`, `styles/{tokens,base,shell}.css`, `components/{Card,Collapse,Extended,Form,InfoTooltip,Page,ScrollArea,Tabs}.module.css`, `components/{Extended,Feedback,Motion,Page,Tabs,index}.tsx/.ts`, new `components/SlidingIndicator.{tsx,module.css}`, new `hooks/useCachedQuery.ts`, `shell/{AppShell.tsx,AppShell.module.css,useShellNavigation.ts}`, new `shell/{route-transition,snapshot-store}.ts`, `panels/agent/AgentPanel.module.css`, `pages/usage/{UsagePage.module.css,UsageChart.tsx}`, `tests/unit/ui-control-kit.test.ts`, `tests/unit/ui-welcome-config.test.ts`, new `tests/unit/ui-{cached-query,design-tokens,route-transition,shell-context,sliding-indicator,snapshot-store}.test.ts`.

### Checks (post-merge, landing worker)

- `pnpm typecheck` → exit 0.
- `pnpm lint` (biome check + stylelint) → exit 0; 26 warnings + 2 infos, **note (c): all pre-existing at HEAD `56e159d8`, untouched by this task** (per-file baseline diff in evidence receipts).
- `pnpm vitest run tests/unit/ui-control-kit.test.ts tests/unit/ui-work-nav.test.ts tests/unit/m5-locales.test.ts` → exit 0 (76/76 passed).
- `pnpm build` → exit 0.
- `headless npx playwright test tests/e2e/m0-ui-shell.spec.ts tests/e2e/m5-a11y.spec.ts` (throwaway `HOME=/tmp/bc-02/t02-landing/home`) → exit 0, 3 passed.
- Full `pnpm check` (typecheck + lint + entire vitest suite) → exit 0 with `NL_REPLAY=strict` (the env CI sets; without it `tests/integration/m3-upscale.test.ts` fails its own `expect(process.env.NL_REPLAY).toBe('strict')` guard — pre-existing environmental requirement, unrelated to this task).
- `grep -rnE "transition(-property)?\s*:\s*all" packages/ui/src/components` → empty (exit 1, no matches).

### Evidence

**Note (b):** screenshot evidence (dark/light shell) and command receipts in `.workflow/evidence/bible-ui-craft/task02/` (`shell-dark.png`, `shell-light.png`, `receipts.txt`).

### Rework round 1

Fixed the two task-02 regressions from the gate-05 rework feedback (commit `7f160630`, plus the review-driven refactor extraction in the same commit):

1. **Package memory wipe** (`prototype-parity`): `projectMemoryStale` in `shell/work-nav.ts` now returns false for refs `parsePackageMemoryRef` parses — package refs' fact source is the installed-package list (own cleanup effect), never the library, so the NAV-3 stale-memory sweep can no longer wipe a just-written `package:<id>:<ver>` memory entry.
2. **Stale deferred navigation clobbering** (`m4-gate`): the VT navigation design was replaced wholesale. `navigate()` is now fully synchronous in the click handler (pushState lands synchronously — ordering strict, write-annihilation/clobbering impossible in principle), and capture correctness is carried by a navigation **hold** instead of deferral: `HeldRoutes` (extracted to `shell/HeldRoutes.tsx`, wired in `main.tsx`) freezes `<Routes location>` at the pre-navigation location while the hold is engaged, so the browser captures the real old page. Release paths (first wins, idempotent): VT update callback via `flushSync`; popstate early-release registered before react-router's own `handlePop`, so the intermediate page still commits (correct unmount/remount for superseding hash writes); `updateCallbackDone` rejection fallback for skipped transitions. Empirically verified by the fix worker: frozen `::view-transition-old(main)` shows the origin page, and every simpler design (sync-lane commit races, transition lanes, navigate-in-callback + guards, raw pin) was falsified in the real m4 environment.

Files: `packages/ui/src/shell/{route-transition.ts,work-nav.ts,AppShell.tsx,useShellNavigation.ts}`, new `packages/ui/src/shell/HeldRoutes.tsx`, `packages/ui/src/main.tsx`, `tests/unit/ui-route-transition.test.ts` (rewritten: ordering, hold lifecycle, popstate preempt, fallback, plus render-level `HeldRoutes` tests through mini-dom + react-dom/client — mutation-checked: unpinning the Routes location fails exactly those tests), `tests/unit/ui-work-nav.test.ts` (package-ref exemption).

Checks (rework round 1, after merging integration `c9467769` into the branch — clean, no lockfile change):
- `pnpm typecheck` → exit 0.
- `pnpm lint` → exit 0 (23 warnings + 2 infos, identical baseline to integration HEAD; the one intermediate error was a format slip in this round's own test edit, fixed).
- `pnpm vitest run tests/unit/ui-control-kit.test.ts tests/unit/ui-work-nav.test.ts tests/unit/m5-locales.test.ts` → exit 0 (77/77).
- `npx vitest run tests/unit/ui-route-transition.test.ts tests/unit/ui-work-nav.test.ts` → 36/36.
- `pnpm build` → exit 0.
- `headless npx playwright test --workers=1 tests/e2e/prototype-parity.spec.ts tests/e2e/m0-ui-shell.spec.ts tests/e2e/m5-a11y.spec.ts` → exit 0, 12/12 passed (~33s).
- `NL_REPLAY=strict pnpm check` (full suite) → exit 0.
- `headless npx playwright test --workers=1 tests/e2e/m4-gate.spec.ts` → exit 0, 5/5 passed (~2.7m). Note: the formerly failing `~949` 候选与冲突 chip segment (`河岸过期提醒`) is task-03-owned and was migrated to the inline-conflict UI by task-03's rework (already merged here); the import-flow regression (item 2) is fixed — the W2–W3 test passes the import wizard reset that the VT ordering bug had broken.

**Check after:** `.workflow/evidence/bible-ui-craft/task02/receipts.txt`（typecheck、lint、单测 76/76、build、m0-ui-shell + m5-a11y e2e 均 exit 0）；返工后复验见 `.workflow/evidence/bible-ui-craft/reverify-run.md`。
**Review:** pass (base 56e159d8, reviewer task-02 reviewer worker)；收口返工 2 项回归由 `.workflow/evidence/bible-ui-craft/reverify-code.md` 逐项确认已修。
