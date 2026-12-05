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

(Filled by Task 02 before archiving to `.workflow/done/bible-ui-craft/`.)
