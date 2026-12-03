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

(fill in before archiving)
