# 03: Complete 设定集 (Bible) Codex workbench rework

Effort: bible-ui-craft
Blocked by: 01, 02
Check: `pnpm typecheck && pnpm lint && pnpm vitest run tests/unit/m5-locales.test.ts $(rg -l "bible" tests/unit) && pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/bible-ui-craft-2026-12-05/headless npx playwright test tests/e2e/m2-bible.spec.ts tests/e2e/m2-bible-tools.spec.ts`
Spec: `.workflow/specs/bible-ui-craft.md` (Decisions D1–D8).

## Goal

Completely rebuild the 设定集 page into a spacious, calm, full-width Codex workbench using Task 01's conflict-only/batch/embedded-proposal backend and Task 02's typography, dark surface ladder, `<SlidingIndicator>`, SWR cache, and motion primitives. Remove the legacy 460px modal candidate drawer and fix every layout, editing, visual, and performance defect on the page.

## Owned files

- `packages/ui/src/pages/bible/**`
- `packages/ui/src/locales/**` (via `node tools/i18n/locales.ts extract` + fill `en`, `ja`, `zh-TW`)
- `docs/ux.md` (设定集 section)
- `tests/e2e/m2-bible.spec.ts`
- `tests/e2e/m2-bible-tools.spec.ts`
- Any bible UI unit tests under `tests/unit/`

## Must deliver

1. **Full-width Codex workbench layout** (`BibleProjectionView.tsx`, `BiblePage.module.css`):
   - Use `Page width="full"` with a compact 64px workbench header (delete the 196px vertical `.nav` sidebar and the 100px vertical dead band).
   - Put the 7 categories (`角色 / 关系 / 地点 / 时间线 / 伏笔 / 风格 / 术语`) into a horizontal segmented tab bar in the header with `<SlidingIndicator>` and `tabular-nums` counts.
   - Header right actions: volume selector + **one primary action**: when `conflictCount > 0`, show a warning-toned button `N 处冲突待处理` (jumps to first conflict); when `0`, show quiet status text + `⋯` overflow menu containing `本类全部标为已核对` / `全部标为已核对` (calls `bible.confirmBatch`), `刷新`, and `在文件夹中打开`.
   - 288px left index pane on `--surface-sunken` (independent `<ScrollArea>`): top search box (`/` keyboard shortcut focuses it), grouped sections (`存在冲突` when non-empty → `主要` → `其他`), 52px compact rows with 36px real base-portrait avatar (falling back to a hash-tinted first-character monogram, never 12 identical wireframe `User` icons), quiet outline `未核对` tag for candidates (never bright inverted `chipActive`), and compact chapter-cutoff stepper (`截至第 [N] 章` + reset) pinned to the index footer.
   - Main reading dossier on `--surface-raised` with single-column `68ch` prose width; contextual 320px right aside at container width `≥ 1360px` (stacks cleanly below on narrower viewports or when Agent panel is docked) showing costumes/expressions thumbnails (`88×108`), related characters with mini-avatars, and chapter occurrences.
2. **Inline conflict review (delete the 460px modal drawer)**:
   - Remove the legacy `Drawer` + `Candidate.tsx` wall of 125 expanded cards and never render raw internal keys like `综合候选：character/new-character-...`.
   - When viewing an entry with an active conflict, display an inline conflict comparison block directly on the affected field(s): side-by-side two-column diff (`已确认（原值）` vs `新提取`), highlighted changed spans, `保留原值` and `采用新值` buttons, and keyboard shortcuts (`J`/`K` next/prev conflict, `A` adopt new value, `R` keep original).
   - Remove the permanently-rendered `拒绝理由` input; on rejecting/keeping original, show a 6-second toast with `撤销` / `添加理由`.
   - Resolve optimistically with `useOptimistic` and per-item pending state (no global `busy` flag locking unrelated buttons), advancing focus smoothly to the next conflict.
   - Keep an inline "全部冲突" filtered view or jump bar when there are conflicts in non-character categories so every conflict across all 7 categories is reachable in 1 click.
3. **Zero-jump inline `EditableText` rework** (`EditableText.tsx`, `CharacterDetail.tsx`, etc.):
   - Fix `.fields` from `repeat(auto-fill, minmax(180px, 1fr))` to a clean definition list (`grid-template-columns: 88px minmax(0, 68ch); column-gap: 24px; row-gap: 20px;`) with `.prose` (14px / 1.75) for 身份 / 性格 / 说话方式 / 描述.
   - Eliminate all bare floating pencil icons: empty fields render ghost placeholder text (e.g. `点击补充性格描述…`); hover highlights the field subtly (`--white-50`, negative margin so text never shifts) and reveals the pencil at the right edge; click swaps seamlessly into an auto-growing textarea (`field-sizing: content`) with identical font/size/line-height; blur or `⌘/Ctrl+Enter` saves, `Esc` cancels (no permanent ✓/✕ buttons); subtle `保存中…` → `已保存` status on the label; inline stale-revision conflict recovery (`载入最新`).
   - Direct edits on `未核对` (candidate) entries work smoothly via Task 01's backend and clear the `未核对` tag on save.
4. **Category-specific layouts** (no copy-pasted cramped card everywhere):
   - **地点 (`LocationCard`)**: 16:9 image tile grid (up to 3 per row) + clean detail/edit.
   - **关系 (`RelationCard`)**: grouped by character, crisp `A ↔ B · 关系` rows with dual 24px avatars/monograms and labeled editable description.
   - **时间线 (`TimelineView`)**: vertical chapter rail with chapter ticks and clean inline editing (never nested inside uppercase chip spans).
   - **伏笔 (`ForeshadowingView`)**: `埋设 → 回收` lifecycle rows with clear unresolved state.
   - **风格 (`StylesView`)**: proper card titles (fix missing header title) + visual swatch/thumbs.
   - **术语 (`GlossaryTable`)**: compact 40px rows fitting cleanly without forced horizontal scroll in the full-width layout.
5. **Data flow & rendering performance** (`useBibleProjection.ts`, all views):
   - Consume embedded `proposals` from `bible.get` (zero `proposal.get` N+1 loops); do not manually double-refetch after resolve when `bible.changed` handles reload; wrap reloads in `startTransition`.
   - Use `useCachedQuery` (from Task 02) so switching away from 设定集 and back renders immediately without a spinner flash, plus a proper Codex skeleton screen on first cold load.
   - Memoize derived lists (`entries`, `maxEntryChapter`, `volumeOptions`, filtered index, conflict field diffs) with `useMemo` and wrap index rows / category cards in `React.memo`.
   - Add `decoding="async"` and explicit aspect-ratio containers on all portrait/location/style `<img>` elements.
6. **Locales, Docs & E2E**:
   - Run `node tools/i18n/locales.ts extract` and fill all 4 locales (`zh-CN`, `zh-TW`, `en`, `ja`); `tests/unit/m5-locales.test.ts` must pass.
   - Update `docs/ux.md` for the reworked 设定集 workflow.
   - Update `tests/e2e/m2-bible.spec.ts` and `tests/e2e/m2-bible-tools.spec.ts` to cover: clean volume has 0 pending conflicts + quiet `未核对` state + batch confirm + direct inline edit of candidate; genuine conflict shows inline compare & resolves with optimistic update; capture dark & light screenshots at 1440×900 and 1920×1080 into `<ART>/evidence/task03/`.

## Not yours

- Backend creator code under `packages/creator/**` (Task 01).
- Global tokens/shell/primitives under `packages/ui/src/styles/**`, `components/**`, `shell/**` (Task 02).
- Non-Bible pages (`pages/production/**`, `pages/editor/**`, `pages/library/**`, `pages/runs/**`, `panels/agent/**`) (Task 04).

## Check

```sh
pnpm typecheck && pnpm lint && pnpm vitest run tests/unit/m5-locales.test.ts $(rg -l "bible" tests/unit)
pnpm build && /home/shizuku/Project/Novelive-omp-artifacts/bible-ui-craft-2026-12-05/headless npx playwright test tests/e2e/m2-bible.spec.ts tests/e2e/m2-bible-tools.spec.ts
```

## Progress

(Filled by Task 03 before archiving to `.workflow/done/bible-ui-craft/`.)
