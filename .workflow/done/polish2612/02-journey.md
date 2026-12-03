# 02 — Creator journey: import wizard, library, navigation, work settings, player, share

Spec: `.workflow/specs/polish2612.md` (product rules, decisions, ledger). Findings owned: ledger
row "02 journey"; read every cited item in `ImportToPlayerFlowAudit.md` and IPC-07/11/12/13 in
`CrossCuttingUxAudit.md`. Also owns Import audit PRD-7 (editable work settings).

## Goal

From first launch to playing and sharing, a creator never hits a dead end, never loses wizard
work, can manage (remove/relocate) what is in the library, and every long step shows progress
and can be cancelled.

## Must deliver

1. **Import wizard** (`packages/ui/src/pages/import/**`, `packages/creator/src/import/wizard/**`,
   `runtime.ts` import registrations): resumable wizard (`import.resume` from
   `readImportWizard`; a work imported but never reviewed and never started shows "导入尚未核对"
   with a way back into review, from the library card and work page); progress + 取消 for
   `import.file`/`import.revise` (signal already threaded; rollback exists); default project
   folder `<documents>/Novelive` seeded on first run and the real blocker named when missing
   (IMP-2); field-level join-target errors; read-only structure preview before joining and links
   to every created work after a join (IMP-7); real drag-and-drop on the DropZone plus a global
   guard so dropping a file never navigates the window (IMP-5); skip the revise call when the
   layout is unchanged (IMP-6). The wizard's final 开始制作 must call the explicit-start command
   from task 01 (01 edits that single call site; keep it).
2. **Library** (`packages/creator/src/project/library.ts`, `pages/library/**`, host share
   bindings): `library.remove` (forget binding, keep files; optional confirmed move to trash) and
   `library.relocate`; `library.list` returns unreadable entries individually (workId, last known
   directory, reason) and the library shows them with 重新定位… / 移除 (IPC-07, LIB-1, NAV-2);
   uninstall for imported packages (trash + keep progress per docs/work-format.md); sort by
   recent activity + search (LIB-2); 导入作品包 button in the imported tab empty state (LIB-4).
   Do not change the library card status line logic (task 01 owns it).
3. **Navigation** (`shell/AppShell.tsx` work section, `main.tsx` routes): nav items reflect what
   the work can do (tooltips, not dead ends) (NAV-1); stale recent work cleared (NAV-3); unknown
   routes toast before redirect (NAV-4); one library store shared via outlet context instead of
   three fetches (CON-1); runtime closes chat/editor sessions and player loads for released work
   ids (CON-2).
4. **Work settings** (`pages/work/WorkSettings.tsx`, new `editor.saveSettings` or
   `work.saveSettings` command with the optimistic revision pattern of `editor.saveRules`): every
   setting docs/ux.md lists under 作品设置 is editable (改编强度, 演出密度, 改编要求, 写手预设,
   审稿开关, 已有参考图时是否停在确认点 1, 输出分辨率, 作品主色, 自定义标记 already editable via
   rules/marks if so). Settings changes take effect for tasks not yet started (docs).
5. **Player** (`pages/player/**`, `project/player.ts`): explain why a work can't be found and
   offer 重新定位 that persists (`library.relocate`) (PLY-1); distinguish "本章尚未发布" from
   "还没有可玩章节" for `?chapter=` deep links (PLY-2); delete (and rename) save slots (PLY-3);
   menu offers both 返回作品页 and 返回书库 where applicable (PLY-4); loading indicator until the
   first beat renders, parallel asset caching (PLY-5); serialized/cancelled chapter loads
   (IPC-12); replace the 2 s `playerStatus` polling with snapshot events (IPC-13).
6. **Share** (`pages/work/share/**`, `pages/library/share/**`, host share code in
   `apps/desktop/src/main/**share**` / `packages/creator/src/share/**`): export and package
   import report progress and can be cancelled (SHR-1/2); import-as-project registers the work so
   it appears in 我的工程 and links to it (SHR-2 — verify first); explain partially importable
   packages (SHR-3).
7. **Welcome** (`pages/welcome/WelcomePage.tsx` only — `WelcomeModels.tsx` belongs to task 04):
   config-load failure has a retry state (WLC-2); finishing the create path without a working
   model warns and offers settings (WLC-1; use task 04's preflight command if it has landed,
   otherwise check `config.get` for any text model).
8. Docs: `docs/ux.md` (导入向导, 书库, 作品设置, 导入导出 sections), `docs/work-format.md` if
   package removal semantics change.

## Not yours

Production state/progress/queue/library status line (01), editor/bible/agent (03), settings
models/usage/WelcomeModels (04), desktop window/locale/IPC plumbing (05).

## Check

```
pnpm typecheck && pnpm lint && pnpm vitest run tests/unit/m1b-import-wizard.test.ts tests/unit/m4-import-wizard.test.ts tests/unit/m4-import-join.test.ts tests/unit/m4-epub.test.ts tests/unit/m1b-player.test.ts tests/unit/m5-locales.test.ts $(rg -l "library\.list|import\.(file|revise)|installed\.|share\." tests/unit)
pnpm build && env -u WAYLAND_DISPLAY -u DISPLAY xvfb-run -a npx playwright test tests/e2e/m1b-wizard.spec.ts tests/e2e/m4-import-join.spec.ts tests/e2e/m1b-player.spec.ts tests/e2e/m5-share-ui.spec.ts tests/e2e/m0-shell.spec.ts
```

Add tests for: wizard resume after renderer reload; import cancel leaves no project folder and
no binding; library remove/relocate round trip and unreadable listing; work settings save with
stale revision; save-slot delete; deep link to an unpublished chapter.

## Progress

Landed across 5 slices (all implementation, review findings and fix rounds in the tree; evidence in
`evidence/task02/` incl. review-slice*.md, slice*-report.md, contract.md, verification.md and screenshots).

### What landed per slice

- **Slice 1 — Import wizard** (`packages/creator/src/import/wizard/**`, `contract/import.ts`, `contract/events.ts`,
  `runtime.ts` import registrations, `config/store.ts` first-run seeding, `apps/desktop` preload/main wiring,
  `pages/import/**`, `docs/ux.md` 导入向导): resumable wizard via `.novelive/import-wizard.json` + `import.resume`
  (`/import?resume=<dir>`); progress events at real stage boundaries (`read/parse/build/copy`, joins included) +
  cancellation threading through import/join/revise with full rollback of staged volumes, series mutations and
  bindings; `<documents>/Novelive` seeded as default project folder with distinct field-level blockers (IMP-2);
  field-level join-target errors with submit-time revalidation; read-only `import.previewJoin` structure preview
  with explicit confirm gate and per-volume 打开 links after join; real drag-and-drop on the DropZone +
  `webUtils.getPathForFile` + a window-level drop guard so files never navigate the window; layout-unchanged
  revise skip (IMP-6); resume refuses production-started (`relayout_volume_added`) and already-reviewed projects.
- **Slice 2 — Library** (`project/library.ts` rewritten, runtime registrations, `entry.ts` trash relay,
  host `trashItems`/`shell.trashItem` + `installed-remove` IPC, `share/installed.ts` uninstall,
  `pages/library/**` rewrite, `WorkPage`/`WorkProduction` banner, `docs/ux.md` 书库, `docs/work-format.md`):
  `library.remove` (forget binding, keep files; optional confirmed OS-trash via a generation-validated host
  relay — never a permanent delete; `trashError` surfaced with `trashed:false` on trash failure) and
  `library.relocate` (validates the directory really holds the work, atomic binding rewrite);
  `library.list` per-binding unreadable entries with accurate typed reasons
  (`missing-directory`/`not-a-project`/`work-not-found`/`unreadable` — ENOENT disambiguated by checking
  whether the directory itself exists) plus persisted binding titles so rows never render bare UUIDs;
  sort by `lastActivityAt` desc then title + client-side search; package uninstall per docs/work-format.md
  (shared multi-work install dirs cleaned only with the last work; archive trashed-or-kept honestly reported
  via `archived` in the toast; progress/saves untouched); 导入作品包 in the imported-tab empty state;
  导入尚未核对 chip/menu on cards + work-page banner linking back into review; trash checkbox no longer
  leaks pre-checked into the next removal; `library.changed` app event emitted on remove/relocate/register/
  forget and relayed by the host so the shell store refreshes; package chapter reads serialized behind the
  same queue as uninstalls.
- **Slice 3 — Navigation & state** (`shell/library-store.ts` + `shell/work-nav.ts` NEW, `AppShell.tsx`,
  `main.tsx`, outlet-context consumers in WorkProduction/UsagePage/bible/editor/agent panel,
  `runtime.ts` `releaseWorkSessions`, `bible/editing` ENOENT→typed `not_found`): shared library store
  (debounced event-driven refetch, single in-flight + trailing queue, `refresh()` never resolves on a stale
  pre-mutation fetch, `cancelled`/`creator_down` never flips to error); NAV-1 gating with tooltips and
  `aria-disabled` non-link spans gated on `status === 'ready'` (no flicker, no wipe-on-error); NAV-3 stale
  recent-work clearing only when the library is `ready` and the work is known gone (transient first-load
  errors no longer wipe the memory); NAV-4 catch-all toasts 页面不存在 before redirecting; CON-2
  `releaseWorkSessions` closes chat/editor sessions with resource-lock drain, wired into revise-merge drop
  paths, import rollback, `library.remove`/`relocate`; in-flight player loads invalidated across release via
  the `player-loads.ts` ledger so a mid-merge rejection surfaces typed `cancelled`/`not_found` instead of raw
  ENOENT; agent-panel entry/asset names reset when the volume disappears.
- **Slice 4 — Work settings / PRD-7** (`editor/rules/settings.ts` NEW, `work.saveSettings` contract+runtime
  registration, `production/session.ts` + `chapter-worker.ts` re-read fixes, `WorkSettings.tsx` rewrite,
  `docs/ux.md` 作品设置): every documented 作品设置 field editable and persisted through one optimistic-revision
  whole-document write sharing the exact revision domain and resource lock of `editor.saveRules` (cross-channel
  writes conflict instead of silently overwriting); auto-save pump serial with the lost-update race fixed (a
  failed write restores its draft only when no newer edit is queued); conflict banner keeps the dirty draft and
  copy names what happens; `accent` hex-validated in the schema itself so the Agent channel cannot persist junk;
  settings saves await `production.refreshSettings()` and the Agent channel (`settingsChanged` hook) does the
  same; writer preset/output-resolution/confirm-point-1 re-read live so changes affect tasks not yet started.
- **Slice 5 — Player / Share / Welcome** (`project/player.ts`, `production/player-loads.ts` NEW,
  `pages/player/**` incl. `load-serializer.ts`/`stage-capture.ts` NEW, `pages/work/share/ExportPackage.tsx`,
  `pages/library/share/ImportPackage.tsx`, host `share.ts`/`save-data`/`progress-ipc`, `format/package/codec/export.ts`,
  `share/extract.ts`/`installed.ts`/`project.ts`, `WelcomePage.tsx`): PLY-1 typed not-found reasons + 重新定位
  persisting via `library.relocate` (+ 记住这个工程位置); PLY-2 distinct 本章尚未发布 vs 还没有可玩章节 with a
  working 播放已发布章节 escape (backend falls back to the first *published* chapter); PLY-3 save-slot
  delete/rename end-to-end with orphan-thumbnail cleanup and code-point-safe 60-char labels; PLY-4 menu offers
  both exits where applicable; PLY-5 first-beat loading veil + bounded-concurrency parallel asset caching;
  IPC-12 generation-serialized loads with real cancellation threaded into the backend copy loop;
  IPC-13 polling replaced by `production.snapshot` work-scope events; share export/import progress from real
  zip-entry/byte counts with honest cancellation (queued-operation cancels recorded via `preCancelled` so a
  not-yet-started operation never runs); import-as-project writes atomic `directory\ntitle` bindings so works
  appear in 我的工程 with an 打开工程 link, and multi-work imports land the user on the projects tab;
  partially-importable packages explained (SHR-3); WLC-1 create-path finish warns when no working **text** model
  is configured (image-only assignments no longer count) with 前往设置/仍然继续; WLC-2 config-load failure (both
  rejection and typed `configError` variant) shows cause-in-creator-language + config path + 重试/前往设置 instead
  of an infinite spinner; stage-capture rect clamped to the viewport so saves no longer die silently, and save
  failures surface as toasts; the fabricated 55% waiting-card progress fallback removed (indeterminate instead).

### Owned findings — status

- **NAV-1** fixed — `work-nav.ts` gating matrix + tooltips/aria-disabled; tests `ui-work-nav.test.ts` (7 tests).
- **NAV-2** fixed — per-entry unreadable rows with 重新定位…/移除 (`project/library.ts` diagnose, `LibraryPage.tsx`).
- **NAV-3** fixed — clearing effect gated on `status === 'ready'`; `AppShell.tsx` lines 187/219.
- **NAV-4** fixed — `UnknownRouteRedirect` toast + replace redirect in `main.tsx`.
- **IMP-1** fixed — wizard-state file + `import.resume` + `/import?resume=` route; `polish-import-resume-cancel.test.ts`.
- **IMP-2** fixed — `config/store.ts` seeds `<documents>/Novelive` via `NL_DOCUMENTS_DIR`; field-level blockers.
- **IMP-3** fixed — 4-stage `import.progress` events + cancel with full rollback (incl. mid-join/mid-revise tests).
- **IMP-4** fixed — join-target errors at the 已有工程 picker field with submit revalidation.
- **IMP-5** fixed — real DropZone drag-and-drop + `webUtils.getPathForFile` + global drop guard; `ui-import-dropzone.test.ts`.
- **IMP-6** fixed — `sameLayout` deep compare skips `import.revise` when nothing changed.
- **IMP-7** fixed — `import.previewJoin` read-only preview + confirm gate + per-volume 打开 links.
- **LIB-1** fixed — `library.remove`/`library.relocate` end-to-end; `m2-library.test.ts` round trips.
- **LIB-2** fixed — `lastActivityAt` desc sort + search; covered in `m2-library.test.ts`.
- **LIB-4** fixed — 导入作品包 button in imported-tab empty state.
- **PLY-1..5** fixed — see slice 5 above; unit tests `polish02-slice5.test.ts`, `polish02-player-wait.test.ts`;
  e2e `m1b-player.spec.ts` covers deep-link fallback, save rename/delete, not-found relocate.
- **SHR-1** fixed — real export progress + cancel (probed: 108 ms cancel latency on a 400 MB asset, no residue).
- **SHR-2** partially wrong as audited, fixed anyway — import-as-project **already registered** bindings
  (verified in `share/project.ts`); added: atomic `formatBinding` writes with title line, rollback cleanup,
  打开工程 link, projects-tab landing, progress + cancel incl. the queued-cancel hole.
- **SHR-3** fixed — nothing-importable banner explains all-current/all-older; mixed packages show the
  only-new-or-updated note.
- **WLC-1** fixed — `hasWorkingTextModel` restricted to text slots; inline warning + honest 仍然继续.
- **WLC-2** fixed — both failure shapes land in one retry state; `ui-welcome-config.test.ts` (5 tests).
- **CON-1** fixed — one shared store; every consumer except library/player pages migrated off own fetches.
- **CON-2** fixed — chat/editor release + production release + player-load invalidation; `m2-release-sessions.test.ts`.
- **IPC-07** fixed — individual unreadable entries with reasons/titles and repair actions.
- **IPC-11** fixed — resume + rollback together; no half-abandoned imports (join/revise cancel honored in-path).
- **IPC-12** fixed — generation serializer + real AbortSignal threading into `loadPlayerChapter` copy loop.
- **IPC-13** fixed — snapshot-event-driven chapter wait; no interval anywhere in the player.
- **PRD-7** fixed — full settings editing per slice 4; `m2-work-settings.test.ts` (8) + `ui-work-settings-pump.test.ts`.

### Checks (from evidence/task02/verification.md, pre-merge, exit statuses)

- `pnpm typecheck` → exit 0. `pnpm lint` → exit 0 (39 warnings + 2 infos all pre-existing warning-class
  in `base.css`/`controls.css`, same kinds as HEAD; no new diagnostic).
- Task Check vitest line → **exit 0 — 14 files, 154 passed / 1 skipped** (the skip is a pre-existing
  environmental provider-driver `skipIf` in `m4-epub`).
- Full `pnpm check` (`NL_REPLAY=strict pnpm vitest run`) → exit 1: 1721 passed / 46 failed in **3 files —
  `m1b-offline-dry-run`, `m4-series-production`, `m5-archive` — all pre-existing baseline failures proven
  test-for-test identical on pristine HEAD** (clone at commit 9f82b1a7, same command, same first failure
  `expected 'preview' to be 'confirm-visual'`; the worktree actually fixes one baseline failure file,
  `m1a-project-schema`, and fixed `m4-queue` 5/5 via the `setWork` mock update). Root cause traced to
  production-session admission timing in `production/session.ts` — task 01's ownership (still in flight on
  integration); **not claimed green**.
- `pnpm build` → exit 0.
- E2e line (`xvfb-run` headless, throwaway HOME/user-data-dir under /tmp, `NL_REPLAY=strict`) →
  **exit 0 — 13/13 passed** across `m1b-wizard`, `m4-import-join`, `m1b-player`, `m5-share-ui`, `m0-shell`
  (the two round-1 player failures — unpublished-chapter fallback and save-slot rename/delete — were real
  defects fixed in round 2: directory pinning on cancelled loads, `onDelete`/`onRename` forwarding,
  stage-capture rect clamp). Additional shell/work/welcome-touching specs 19/19 pass.

### Shared files touched outside slices

`runtime.ts` (import registrations, library registrations, `work.saveSettings`, `releaseWorkSessions` +
eviction wiring, `refreshSettings` awaits), `contract/index.ts` + `contract/events.ts` + `contract/import.ts` +
`contract/project.ts` + `contract/player-progress.ts` + `contract/share.ts` (new commands/events/error codes;
`unreadableCount` cleanly cut over to per-entry `unreadable`), all four locale JSON sets (extraction re-run,
`m5-locales` green), `docs/ux.md`/`docs/player.md`/`docs/work-format.md`, `AppShell.tsx` (store adoption,
drop guard, NAV-1/3), `main.tsx` (NAV-4), `apps/desktop` main/preload/save-data/progress-ipc/share IPC plumbing,
dev-bridge worker shim (trash relay seam), `tools/i18n/locales.ts` (biome-compliant emit). **Cross-task notes:
the wizard's final 开始制作 keeps the original finish→navigate path — task 01's explicit-start call site in
`pages/import/Review.tsx` untouched; `WelcomeModels.tsx` untouched (task 04 owns it).** Library card
status-line logic byte-identical to baseline (task 01 owns it).

### Post-merge verification

(filled in after merging polish2612/integration)
