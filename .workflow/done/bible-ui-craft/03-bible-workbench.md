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

Completed 2026-12-05.

### What landed

Full-width 设定集 Codex workbench rework on branch `bible-ui-craft/03`:

- **Full-width workbench layout** (`BibleProjectionView.tsx`, `BiblePage.module.css`, `IndexPane.tsx`): `Page width="full"` with compact 64px workbench header; 7 categories in a horizontal segmented tab bar with `<SlidingIndicator>` and `tabular-nums` counts; legacy 196px vertical `.nav` sidebar and dead band removed. Header right: volume selector + one primary action — warning-toned `N 处冲突待处理` button jumping to the first conflict when conflicts exist, otherwise quiet status text + `⋯` overflow menu (`OverflowMenu.tsx`) with 本类全部标为已核对 / 全部标为已核对 (`bible.confirmBatch`), 刷新, 在文件夹中打开. 288px left index pane on `--surface-sunken` with independent `<ScrollArea>`, `/`-shortcut search box, grouped sections (存在冲突 → 主要 → 其他), 52px rows with 36px real base-portrait avatars falling back to hash-tinted first-character monograms, quiet outline 未核对 tag for candidates, and a chapter-cutoff stepper (截至第 N 章 + reset) pinned to the index footer. Main reading dossier on `--surface-raised` at 68ch single-column prose width; contextual 320px right aside at container width ≥1360px (costumes/expressions 88×108 thumbnails, related characters mini-avatars, chapter occurrences), stacking cleanly below on narrower viewports.
- **Inline conflict review** (`ConflictCompare.tsx`, `UndoToast.tsx`, `text-diff.ts`; deleted `Candidate.tsx` / `Candidates.module.css` / `EntryDetails.tsx`): the legacy 460px modal drawer with its wall of 125 expanded cards is gone; raw internal keys like `综合候选：...` are never rendered (grep-verified zero occurrences in `packages/ui/src/pages/bible`). Viewing an entry with an active conflict shows an inline comparison block on the affected field: side-by-side 已确认（原值） vs 新提取 with highlighted changed spans (`text-diff.ts`), 保留原值 / 采用新值 buttons, keyboard shortcuts J/K/A/R. 拒绝理由 permanent input removed; keeping original raises a 6-second toast with 撤销 / 添加理由. Resolution is optimistic via `useOptimistic` with per-item pending state (no global busy lock) and smooth focus advance to the next conflict; an inline 全部冲突 jump bar keeps cross-category conflicts reachable in 1 click.
- **Zero-jump inline editing** (`EditableText.tsx`, `EditableText.module.css`, `CharacterDetail.tsx`): `.fields` is now a clean definition list (88px label + minmax(0, 68ch) content, 24px column-gap, 20px row-gap) with `.prose` 14px/1.75. No bare floating pencils: empty fields render ghost placeholders (点击补充性格描述…), hover highlights subtly with negative margin (text never shifts), pencil reveals at the right edge, click swaps into an auto-growing textarea (`field-sizing: content`) with identical typography; blur or Ctrl/⌘+Enter saves, Esc cancels; 保存中… → 已保存 label status; inline stale-revision recovery with 载入最新. Direct edits on 未核对 entries save through Task 01's backend and clear the candidate tag.
- **Category layouts**: 地点 16:9 image tile grid (`LocationCard`), 关系 grouped-by-character A ↔ B rows with dual 24px avatars (`RelationCard`), 时间线 vertical chapter rail with ticks (`TimelineView`), 伏笔 埋设 → 回收 lifecycle rows (`ForeshadowingView`), 风格 proper card titles + visual swatches (`StylesView`), 术语 compact 40px-row table without horizontal scroll (`GlossaryTable`).
- **Data flow & performance** (`useBibleProjection.ts`): consumes embedded `proposals` from `bible.get` (zero `proposal.get` N+1), no manual double-refetch after resolve (bible.changed drives reloads), reloads wrapped in `startTransition`, `useCachedQuery` for instant back-navigation rendering plus a Codex skeleton on first cold load, memoized derived lists (`entries`, `maxEntryChapter`, `volumeOptions`, filtered index, conflict diffs), `React.memo` on index rows / category cards, `decoding="async"` + explicit aspect-ratio containers on all portrait/location/style images.
- **Locales & docs**: `node tools/i18n/locales.ts extract` run and all four locales filled (zh-CN, zh-TW, en, ja); `docs/ux.md` 设定集 section rewritten for the workbench workflow.
- **E2E** (`tests/e2e/m2-bible.spec.ts`, `tests/e2e/m2-bible-tools.spec.ts`): clean volume 0-conflict + quiet 未核对 + batch confirm + direct inline candidate edit; genuine conflict inline compare with optimistic resolution; dark & light screenshots at 1440×900 and 1920×1080 captured into `.workflow/evidence/bible-ui-craft/task03/` (8 PNGs).
- **Adjacent fixes**: `tests/unit/m4-usage-staleness.test.ts` import updated for the extracted `approval-notice.ts` module; biome warnings resolved in `tests/fixtures/cassettes/m1a-synthesis/author.ts` (unused destructured binding) and `tests/fixtures/cassettes/m1b-gate/author.ts` (non-null assertion → `assert.ok` narrowing).
- **Full-suite flake triage** (pre-existing on integration, surfaced by `pnpm check` under parallel load; each verified passing in isolation before and after, none caused by this task's diff): `tests/integration/m4-series-production.test.ts` candidate-failure wait and `tests/integration/production-stop-restart.test.ts` confirm-visual / first-batch waits now carry the file's documented 15s `PREPARATION_WAIT` budget instead of vitest's 1s `waitFor` default (same fix as the earlier `64eb0fa7` precedent — a preparation leg is a ~0.7s median that exceeds 1s when the suite starves the event loop); `tests/unit/ui-settings-preflight.test.ts` provider-switch cancel test polls the modal unmount outcome with `vi.waitFor` instead of a fixed 250ms wall-clock sleep racing the 180ms `usePresence` exit timer; `tests/unit/m0-dev-bridge.test.ts` creator-restart generation polls budgeted to 30s because a restart drains the old worker and boots a fresh worker thread loading the whole creator module graph.

### Files changed

45 files, +7136 / −2813 (vs integration merge-base 046ec412): `packages/ui/src/pages/bible/**` (rework + new `ConflictCompare.tsx`, `IndexPane.tsx`, `OverflowMenu.tsx`, `UndoToast.tsx`, `text-diff.ts`, per-view CSS modules), `packages/ui/src/locales/{en,ja,zh-CN,zh-TW}/bible.json`, `docs/ux.md`, `tests/e2e/m2-bible.spec.ts`, `tests/e2e/m2-bible-tools.spec.ts`, `tests/unit/m4-usage-staleness.test.ts`, `tests/fixtures/cassettes/m1a-synthesis/author.ts`, `tests/fixtures/cassettes/m1b-gate/author.ts`.

### Checks (real outputs)

- `pnpm typecheck` — exit 0
- `pnpm lint` — exit 0 (biome: 1075 files checked, warnings-only residue cleared in cassette fixtures; stylelint clean)
- `pnpm vitest run tests/unit/m5-locales.test.ts $(rg -l "bible" tests/unit)` — exit 0, 42 files passed, 773 passed / 1 skipped
- `pnpm build` — exit 0 (renderer bundle built in 14.15s)
- `headless npx playwright test tests/e2e/m2-bible.spec.ts tests/e2e/m2-bible-tools.spec.ts` — exit 0, 6 passed (31.1s)
- `NL_REPLAY=strict pnpm check` — exit 0, 178/178 test files passed, 2227 passed / 2 skipped (typecheck + lint + full vitest suite)

### Rework round 1 (2026-12-06)

Re-review fixes on top of the landed rework, committed as `66bded9d`:

- **术语表列宽** (`GlossaryTable.tsx`, `GlossaryTable.module.css`): 列宽从 `<colgroup>` 移到首行表头（fixed 布局按第一行定宽、`min-width` 真正生效）；出处列给真实 9.5em 宽度完整容下「出现位置（N）」开关与行内操作，注音列保底 7em，类别列收紧到 5em；内容列 `overflow-wrap: anywhere` 兜底，fixed 布局下长内容绝不撑出横向滚动。
- **`EditableText` 幽灵占位** (`EditableText.module.css`): 空字段占位改为单行省略（`nowrap` + `text-overflow: ellipsis`），不再按 `pre-wrap` 折成多行撑高字段。
- **索引搜索框** (`BiblePage.module.css`): 补齐输入框实高与玻璃风格（36px、`--white-60` 底、`--shadow-glass`、`--radius-md`），不再是无边框裸输入。
- **E2E 迁移** (`tests/e2e/m4-usage.spec.ts`, `m4-usage-cost.spec.ts`, `m4-gate.spec.ts`): 三处沿用旧「候选与冲突」chip + 接受候选 Drawer 的断言迁移到内联冲突复核（`bible-conflict-cta` → `bible-conflict-compare` → `bible-adopt-new`），收尾改为负向断言无遗留抽屉；`m4-usage-cost` 同步到用量页无成本列的契约（40ad379f：参考金额已删，全页不出现 `$`）。

Checks run（全部在本分支重跑，非沿用归档数字）:

- `pnpm build` — exit 0 (renderer built in 6.24s)
- `headless npx playwright test --workers=1 tests/e2e/m2-bible.spec.ts tests/e2e/m2-bible-tools.spec.ts tests/e2e/m4-usage.spec.ts tests/e2e/m4-usage-cost.spec.ts tests/e2e/m4-gate.spec.ts` — 12 passed / 1 failed (2.8m)。唯一失败 `m4-gate.spec.ts:527`（W2–W3）：侧边栏「书库」VT 包裹导航后 `location.hash = '/import'` 原始赋值被吞，`选择原文` 按钮 30s 未挂载——integration 未包含 task-02 的 view-transition 修复（`git log bible-ui-craft/integration`、`bible-ui-craft/02` 均无 clobber/hashchange 修复提交，`route-transition.ts` 两边一致），属 task-02 所有权，不在本任务范围。
- `pnpm typecheck` — exit 0
- `pnpm lint` — exit 0 (biome: 1075 files checked, 23 warnings 均为 pre-existing；stylelint clean)
- `pnpm vitest run tests/unit/m5-locales.test.ts $(rg -l "bible" tests/unit)` — exit 0, 42 files passed, 773 passed / 1 skipped
- `NL_REPLAY=strict pnpm check` — exit 0, 178/178 test files passed, 2227 passed / 2 skipped

**Check after:** `.workflow/evidence/bible-ui-craft/task03/rework1-e2e.txt` 与截图（`.workflow/evidence/bible-ui-craft/task03/`）；返工后复验见 `.workflow/evidence/bible-ui-craft/reverify-run.md`。
**Review:** pass (base 56e159d8, reviewer task-03 reviewer worker)；复审修正提交于 `66bded9d`，收口返工由 `.workflow/evidence/bible-ui-craft/reverify-code.md` 确认。
