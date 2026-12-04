# 03 — Creator tools: editor, bible, Novelive Agent panel, trace panel

Spec: `.workflow/specs/polish2612.md`. Findings owned: ledger row "03 creator tools"; read every
item in `EditorBibleAgentAudit.md` and IPC-01/02/06/10/31 in `CrossCuttingUxAudit.md`.

## Goal

The editor, bible, agent panel and trace panel are real creator tools: edits never fight
production silently, every model-backed action shows progress and can be cancelled, paid results
are never lost, and every view stays live.

## Must deliver

1. **Live invalidation** (`contract/events.ts`, creator publish sites, editor/bible hooks): real
   work-scoped `chapter.changed` and `bible.changed` events published from every write path
   (rewrite apply, redo/production republish, proposal resolution, synthesis patch apply); the
   editor and bible subscribe and refresh (dirty drafts preserved), replacing the window-local
   `novelive:chapter-changed` CustomEvent (ED-1, IPC-31, BI-2, IPC-06). Editor and bible reload
   after `creator.ready` (IPC-10).
2. **Editor vs production** (`pages/editor/**`): banner + read-only gating while the open
   chapter is being produced/redone (ED-2; read `production.get`/snapshot events — do not modify
   production code, task 01 owns it); unpublished deep link → empty state "本章尚未制作完成" with
   link to production, backend throws `unpublished` instead of raw ENOENT (ED-8).
3. **Editing power**: insert / delete / move lines and multiple line edits per save
   (`contract/editor.ts` lineEdit kinds, `format` script patch machinery, finish the dormant
   `insert` UI) (ED-3); rewrite diff includes stage directions, rendered through
   `describeDirective`, and applies them (ED-4); stale-revision recovery that rebases single-line
   edits or keeps the draft with a compare view (ED-7); Ctrl/⌘+S and save feedback
   (ED-12/13); honest undo copy or cross-session undo from `editor.history` (ED-6, ED-11);
   history drawer shows rewrite diffs and image before/after (ED-10).
4. **Long actions** (rewrite scene, regenerate image in editor/bible/stale drawer): keep the call
   handle, show progress (turns/tokens from journal events or elapsed), 停止 cancels the request,
   closing the modal cancels; finished results survive navigation (persist as a pending proposal
   or candidate set and re-attach when the creator returns) (ED-5, IPC-01, IPC-02). One shared
   regenerate flow (1 replace / N pick / instruction) everywhere incl. bible, with cascade
   warning for base images (ED-9, BI-6).
5. **Bible** (`pages/bible/**`, `packages/creator/src/bible/**`): during preparation show
   "正在整理设定，条目会陆续出现" with partial entries appearing live instead of "暂无条目"
   (BI-1); revalidate proposal actionability before resolve (BI-3); 保留 for stale assets
   (`production.keepStaleAsset` or `asset.keep` command, asset status back to drawn) with cascade
   scope choice (BI-4 — StaleAssets.tsx lives under pages/production; you own that one file);
   inline edit of entry description fields through an audited `bible.patch` path + 在文件夹中打开
   (BI-5); cutoff reset (BI-7); default volume from the work, not `v0001` (BI-8).
6. **Agent panel** (`panels/agent/**`, `packages/creator/src/chat/**`): failed turns show the
   humanized reason + detail + 重试 (AG-1); workflow proposal cards show job state
   (running/done/failed) with progress and a stop that maps to production stop/job abort (AG-2);
   stale position chip (AG-3); delete-session warning with running jobs (AG-4); attachment size
   cap + chunked base64 (AG-5); optimistic user message (AG-6); disabled-state tooltips (AG-7);
   no-model hint linking to `/settings/models` (AG-8).
7. **Trace panel** (`panels/trace/**`): correct stage labels for every journal stage
   (`preview, synthesis, import-screening, write, review, stage, draw, chat`, plus any other found
   by grepping `stage:` in creator) (TR-1); chapter/asset/scene context on run cards (TR-2); live
   refresh while runs are running (TR-3); rerun actions where the backend supports it or remove
   the misleading copy (TR-4); workflow grouping, parent/subagent and reused-result chips (TR-5);
   durations (TR-6). The work-level entry button on the production page is task 01's.
8. Docs: `docs/ux.md` 编辑器能力 / Agent 面板 / 运行追踪, `docs/bible.md` where behavior changes.

## Not yours

Production state/progress/pages except `pages/production/StaleAssets.tsx` (01), import/library/
player/work settings (02), settings/usage (04), desktop main/IPC plumbing (05).

## Check

```
pnpm typecheck && pnpm lint && pnpm vitest run $(rg -l "editor\.|bible\.|chat\.|agentTrace|proposal\." tests/unit) tests/unit/m5-locales.test.ts
pnpm build && env -u WAYLAND_DISPLAY -u DISPLAY xvfb-run -a npx playwright test tests/e2e/m2-editor.spec.ts tests/e2e/m2-bible.spec.ts tests/e2e/m2-chat.spec.ts tests/e2e/m2-gate.spec.ts
```

Add tests for: chapter.changed reaches an open dirty editor; rewrite cancel aborts the backend
run; rewrite result survives navigation; line insert/delete round trip; keep-stale-asset;
agent failed turn shows reason and retry; trace stage labels cover every journal stage.

## Progress

Landed on branch `polish2612/03` (worktree `polish-03`); merged into `polish2612/integration` per landing protocol.

### Must-deliver items

1. **Live invalidation** — `chapter.changed` / `bible.changed` work-scoped events added to `contract/events.ts` with publish helpers in `packages/creator/src/events/work-events.ts`; published from every write path: editor edits/undo/redo/history restore, rewrite apply, production republish (`scheduler/chapter/publish.ts` → `chapter-runner` → `host.onPublish` after commit), preparation volume completion and synthesis batch commit (`synthesis/volume.ts` → `notifyPublication`), proposal resolution (`chat/project.ts` notify hooks), bible.patch, keepStaleAsset. Editor and bible subscribe via `useWorkEvent` (`packages/ui/src/hooks/useWorkEvents.ts`) with dirty-draft preservation; the window-local `novelive:chapter-changed` CustomEvent listener/dispatch removed. Editor/bible reload after `creator.ready` (`useEditorOpenSession.ts`, `useEditorPage.ts`, useBibleProjection). ED-1, IPC-31, BI-2, IPC-06, IPC-10 fixed.
2. **Editor vs production** — `useEditorProductionLock.ts` derives the producing state of the open chapter from `production.get` + `production.snapshot` events (no production code modified; only the read-only probe `peekPreparation` and notify hooks added, see cross-file hooks below); banner + read-only gating while locked. Unpublished deep link renders empty state 本章尚未制作完成 with link to production; backend throws contract error `unpublished` instead of raw ENOENT (new error code in `contract/index.ts`; `tests/integration/m5-archive.test.ts` assertion updated). ED-2, ED-8 fixed.
3. **Editing power** — `lineEdit` union gained `insert`/`delete`/`move` kinds + batched `editor.editLines` (atomic multi-edit per save against one expectedRevision); `format` script patch machinery extended accordingly; dormant insert UI finished (evidence s2-insert-ctrls/insert-delete). Rewrite diff includes stage-direction hunks rendered through `describeDirective` and applied (s3-rewrite-diff-directives). Stale-revision recovery: server-side rebase of single-line edits when target unchanged, otherwise `stale_revision` with latest snapshot + CompareModal compare view (s2-compare-view). Ctrl/⌘+S save shortcut incl. inside textareas + save feedback (s2-ctrls-save). Undo copy honest (disabled with 没有可撤销的修改 when nothing undoable) and cross-session undo reconstructed from `editor.history` (ED-11 note: undo after restart is reconstructed from the persisted audit history rather than a serialized undo stack — the audit accepted this as honest because every undo step is a real inverse edit applied against current state, never a fake). History drawer shows rewrite diffs and image before/after (`editor.resolveHistoryAsset`, s2-history-diff/drawer). ED-3, ED-4, ED-6, ED-7, ED-10, ED-11, ED-12, ED-13 fixed.
4. **Long actions** — rewrite scene / regenerate image keep the call handle and cancel through it (停止 button; closing the modal cancels); `action.progress` events (turns/tokens/startedAt + terminal `done` flag) drive progress display (s3-rewrite-progress-stop); finished results persist in the new `pending_action` table (db v12 migration) + project files, re-attach via `editor.pendingResults` / discard via `editor.discardPending` after navigation (s3-pending-banner, 06-reopened-persisted). One shared regenerate flow `packages/ui/src/components/regenerate/` (`RegenerateMenu`, `useRegenerate`: 1 replace / N pick / instruction) used by editor SceneImages, bible (`useBibleProjection` handleRegen) and the StaleAssets drawer regenerate branch, with cascade warning for base images powered by real reference scan `usage.assetRefs` (s3-bible-regenerate-menu, 07/08 image evidence). ED-5, ED-9, BI-6, IPC-01, IPC-02 fixed.
5. **Bible** — preparation state: `bible.get` output gains `preparation {running, detail?}` fed by the read-only `production.peekPreparation` probe; page shows 正在整理设定，条目会陆续出现 with partial entries appearing live via bible.changed invalidation instead of 暂无条目 (s4-bible-preparation). Proposal actionability revalidated before resolve (`useBibleProjection.ts` BI-3). `production.keepStaleAsset({workId, assetId, scope:'asset'|'cascade'})` command: audited, asset status back to drawn, cascade scope choice in StaleAssets.tsx (s4-keep-stale). Inline edit of entry description fields through audited `bible.patch` path (`bible/editing/patch-entry.ts`, publishes bible.changed reason `patch`; s4-bible-inline-edit) + 在文件夹中打开. Cutoff reset control in BibleProjectionView. Default volume from the work (`bible.get` `defaultVolumeId`), not hardcoded `v0001` (fallback kept only for the error path). BI-1, BI-2, BI-3, BI-4, BI-5, BI-7, BI-8 fixed.
6. **Agent panel** — failed turns show humanized reason + raw detail in a disclosure + 重试 (re-sends parent user message via branching chat.send; `chatMessageSchema` gains `error {code,message,detail?}`; s5-failed-turn). Workflow proposal cards show job state (pending/done/failed/cancelled/stopped) with progress and a stop mapping to `chat.abortJob` → production stop/job abort, with honest copy about what stop actually covers (AG-2 note: `resynthesizeVolume` stop only stops tracking — documented in the card copy and Progress, since production-side cancellation of a resynthesis cannot be confirmed from the chat service). Stale position chip (greyed when its source unloaded). Delete-session warning when jobs are still running. Attachment size cap + chunked base64 in Composer. Optimistic user message (`optimisticPrefix` in session.ts). Disabled-state tooltips. No-model hint linking to `/settings/models` (AgentPanel + MessageView). AG-1..AG-8 fixed.
7. **Trace panel** — stage label map covers every journal stage found by grepping `stage:` in creator (preview, synthesis, import-screening, write, review, stage, draw, chat, …) with a test asserting coverage (`tests/unit/ui-trace-stages.test.ts`); run cards carry chapter/asset/scene context; live refresh on production.snapshot + interval while runs are running; rerun uses chapter-scoped `production.retryChapter` (only for failed chapters, verified against production.get first — TR-4 note: the preparation-stage rerun copy was removed since the backend has no such rerun); workflow grouping by workflowId, parent/subagent + reused-result chips; durations formatted on cards (s5-trace-list/groups/detail). TR-1..TR-6 fixed.
8. **Docs** — `docs/ux.md` 编辑器能力 / Agent 面板 / 运行追踪 sections rewritten for the new behavior; `docs/bible.md` updated for preparation-live entries, inline patch editing, keep-stale; `docs/agent-runtime.md` updated for chat job states.

### Owned findings status

- ED-1 fixed (work-scoped events replace window-local CustomEvent); ED-2 fixed (production lock banner + read-only); ED-3 fixed (insert/delete/move/batch); ED-4 fixed (stage directions in rewrite diff via describeDirective); ED-5 fixed (cancel + progress + persistence); ED-6 fixed (cross-session undo from editor.history); ED-7 fixed (rebase + compare view); ED-8 fixed (unpublished empty state); ED-9 fixed (shared regenerate flow); ED-10 fixed (history drawer diffs + image before/after); ED-11 acceptable per audit — undo is reconstructed from persisted history entries as real inverse edits, copy no longer overpromises; ED-12 fixed (Ctrl/⌘+S); ED-13 fixed (save feedback).
- BI-1 fixed (preparation banner + live partial entries); BI-2 fixed (live invalidation); BI-3 fixed (revalidation before resolve); BI-4 fixed (production.keepStaleAsset with cascade scope); BI-5 fixed (bible.patch audited inline edit; 在文件夹中打开 via minimal `novelive:reveal` preload/main hook with realpath confinement — desktop shell plumbing proper is task 05's, listed as cross-file hook); BI-6 fixed (shared regenerate flow in bible); BI-7 fixed (cutoff reset); BI-8 fixed (default volume from work).
- AG-1 fixed (humanized failure + detail + retry); AG-2 fixed with documented caveat (job state on cards; resynthesizeVolume stop stops tracking only — copy says so); AG-3 fixed (stale position chip); AG-4 fixed (delete warning with running jobs); AG-5 fixed (size cap + chunked base64); AG-6 fixed (optimistic send); AG-7 fixed (disabled tooltips); AG-8 fixed (no-model hint → /settings/models).
- TR-1 fixed (full stage label coverage + coverage test); TR-2 fixed (chapter/asset/scene context); TR-3 fixed (live refresh); TR-4 fixed for chapter-scoped stages via production.retryChapter, preparation-stage rerun copy removed as misleading; TR-5 fixed (workflow grouping, parent/subagent, reused chips); TR-6 fixed (durations).
- IPC-01 fixed (cancel propagates to backend run); IPC-02 fixed (results survive navigation as pending proposals/candidates); IPC-06 fixed (live invalidation); IPC-10 fixed (reload after creator.ready); IPC-31 fixed (chapter.changed events).

### Cross-file hooks touched (outside owned files, minimal)

- `project/production/{index,session,preparation,resynthesis,types}.ts`: read-only `peekPreparation` probe; `ProductionHost.notify` invalidation channel (chapterChanged/bibleChanged) fired after commit; `onVolumeReady` per-volume preparation invalidation; `onPublish` after republish commit.
- `scheduler/chapter/{chapter-runner,publish,commands,host,image-runner,pump,types}.ts`: publish returns committed `{workId, chapterId}`; host fires `onPublish` after the transaction commits.
- `synthesis/{volume,fingerprint}.ts`: `notifyPublication` fired after the audited commit batch lands.
- `chat/project.ts`: proposal-resolution publish hooks wired to runtime chapter/bible changed helpers.
- `apps/desktop main/preload`: minimal `novelive:reveal` hook (`main/reveal.ts` realpath confinement; `revealPath` preload bridge) — cross-file hook for BI-5; full desktop plumbing is task 05's.
- `contract/index.ts`: new error codes `validation` + `unpublished`; `revealPath` typing.
- `usage/{contract,index}.ts`: `usage.assetRefs` published-chapter reference scan powering the regenerate cascade warning.
- `tests/integration/m5-archive.test.ts`: player-facing assertion updated `not_found` → `unpublished`.
- `pages/production/StaleAssets.tsx` (owned per task file): 保留 action + shared regenerate flow.
- `project/database.ts`: db v12 migration adding `pending_action` table.

### Checks run (pre-merge, on this branch)

- `pnpm typecheck` — exit 0.
- `pnpm lint` — exit 0 (43 warnings, pre-existing style infos only).
- `pnpm vitest run $(rg -l "editor\.|bible\.|chat\.|agentTrace|proposal\." tests/unit) tests/unit/m5-locales.test.ts` — exit 0, 35 files / 602 tests passed.
- Post-merge gates (after merging polish2612/integration incl. tasks 01/02/04/05, HEAD f88241a2):
  - `pnpm typecheck` — exit 0.
  - `pnpm lint` — exit 0 (25 warnings, all pre-existing on the integration baseline which itself lints exit 0 with the same warnings).
  - `pnpm vitest run $(rg -l "editor\.|bible\.|chat\.|agentTrace|proposal\." tests/unit) tests/unit/m5-locales.test.ts` — exit 0, 40 files / 634 tests passed.
  - `flock /tmp/polish03-build.lock pnpm build` — exit 0.
  - headless e2e (xvfb, throwaway HOME) m2-editor/bible/chat/gate/bible-tools/trace — exit 0: 25 passed in the full post-merge run plus the two initially failing specs fixed and green on rerun (27/27 across runs). Two specs needed alignment with task-01/02 UI restructuring (fixture production.get gained required `spend`; trace library.list mock updated to the task-02 contract; row actions need hover after the a11y hover-row change; preparation now requires the explicit 开始制作 click per D1).
  - `NL_REPLAY=strict pnpm check` — exit 0, 158/158 files, 2076 passed / 2 skipped. Note: one earlier full-suite run flaked `m4-series-production › production.stop aborts an in-flight regeneration batch` (vi.waitFor default timeout while the suite was under parallel load); the test passes standalone both on this branch and on a clean integration checkout, and the final strict check is green — recorded here as a task-01 production-timing flake independent of this task, not a regression.
- `pnpm build` + headless playwright e2e (m2-editor/bible/chat/gate/bible-tools/trace) — see post-merge gates above.
- `NL_REPLAY=strict pnpm check` — see post-merge gates above.
- New tests added: chapter.changed reaches open dirty editor (`m3-work-events.test.ts`); rewrite cancel aborts backend run + result survives navigation (`editor-long-actions.test.ts`); line insert/delete round trip (`m2-line-diff.test.ts`, `m2-editor-undo-redo.test.ts`); keep-stale-asset (`bible-patch-keep.test.ts`); agent failed turn reason + retry (`ui-agent-message-status.test.ts`); trace stage label coverage (`ui-trace-stages.test.ts`); plus `bible-patch-events`, `m0-reveal-path`, `m2-chat-jobs-api`, `m2-editor-shortcuts`, `ui-agent-send`, `ui-trace-format` and e2e `m2-bible-tools`/`m2-trace` specs.
- Headless UI evidence screenshots in `evidence/task03/` (s1..s5 + numbered flows).

### Known pre-existing failures (not this task)

- `tests/integration/m1b-offline-dry-run.test.ts` (31 failed) and `tests/integration/m4-series-production.test.ts` (11 failed) fail identically at the pre-polish baseline HEAD — verified by a baseline run with the same 42 failing test names and identical first error lines; they belong to the production/preparation work of task 01 and are not caused or worsened by this task.

### Rework round 1

Gate 06 rework items 03-A/03-B/03-C fixed on branch `polish2612/03` (commit `55859f80`), reviewer pass with no blocking findings, merged back into `polish2612/integration`.

- **03-A — pending mark proposals lost (blocking), fixed at the real root cause.** Root cause: commit `791bc153` (task 02) made the project binding file two-line (`directory\ntitle`), but the binding readers on task 03's editor/bible/usage paths still read the file whole — so the resolved project "directory" contained a newline + the title, every subsequent project-file read (incl. the `proposal` table path) hit a nonexistent location, `editor.open` threw/surfaced `internal` and `markSuggestions` never reached the editor. The proposal-write chain itself was innocent — proposals never persisted because the project root was wrong. Fix: new `packages/creator/src/project/binding.ts` (`parseBinding`/`formatBinding` — tolerant of both legacy single-line and current two-line formats); readers migrated in `packages/creator/src/runtime.ts`, `packages/creator/src/bible/editing/index.ts`, `packages/creator/src/usage/index.ts` (writer `project/library.ts` aligned through the same helper). Regression test `tests/unit/m3-mark-proposals-persistence.test.ts` (162 lines) proves proposals submitted during production commit persist to the `proposal` table and reach `editor.open`'s `markSuggestions` with the two-line binding on disk.
- **03-B — m3-custom-marks 保存当前句 (major), spec updated to the batched-save model.** `tests/e2e/m3-custom-marks.spec.ts` now performs the same line edits and saves via the batched 保存 button, asserting the same mark behavior in preview and playback with equal strictness. `tests/e2e/m5-delivery.spec.ts` updated the same way (batched 保存) and now copies the fixture project into 我的工程 before editing, so the spec no longer edits the shared cassette fixture in place; `tests/fixtures/cassettes/m2-gate/record.mjs` aligned. Docs already describe the batched-save model (verified docs/bible.md/docs/ux.md editing sections during rework — no doc drift).
- **03-C — prototype-parity agent drawer 上一个分支 (major), real cause was the fixture.** The branch-navigation feature never regressed: the prototype-parity fixture did not answer `chat.jobs`, and because `packages/ui/src/panels/agent/session.ts:232-239` bundles the jobs query into the session-open `Promise.all`, the unhandled query rejected the whole `open()` — the drawer never rendered, so 上一个分支 was absent. Fixture now answers `chat.jobs` (`tests/e2e/prototype-parity.spec.ts`); sibling coverage added in `tests/unit/ui-agent-send.test.ts`. **Follow-up filed (not fixed, product-level fragility):** a `chat.jobs` failure should not take down the whole chat thread — the open path should isolate the jobs query (`Promise.allSettled` or its own catch) so the thread survives a jobs failure. Recorded in `polish-2026-12-04/followups.md` item 5.
- **Reviewer outcome:** independent read-only review of the rework diff against the task file and gate findings — no blocking findings.
- **Checks run (post-rework, after merging `polish2612/integration` into the branch):**
  - `NL_REPLAY=strict pnpm check` — typecheck PASS, lint PASS, vitest 158/159 files passed; the 1 failing file is `tests/integration/m4-series-production.test.ts` (2 tests, `expected 'preview' to be 'confirm-visual'` — task 01's known parallel-load flake, rework item 01-F); the file passes standalone in isolation (21/21, 6.8 s) on this branch, confirming flake not regression.
  - Task `Check:` unit command `NL_REPLAY=strict pnpm vitest run $(rg -l "editor\.|bible\.|chat\.|agentTrace|proposal\." tests/unit) tests/unit/m5-locales.test.ts` — exit 0, 41 files / 637 tests passed.
  - Task `Check:` e2e command `pnpm build && xvfb-run -a npx playwright test --workers=1 tests/e2e/m2-editor.spec.ts tests/e2e/m2-bible.spec.ts tests/e2e/m2-chat.spec.ts tests/e2e/m2-gate.spec.ts` — **24/24 passed** (1.8 min).
  - Rework e2e specs `tests/e2e/m1b-gate.spec.ts tests/e2e/m5-delivery.spec.ts tests/e2e/m3-custom-marks.spec.ts tests/e2e/prototype-parity.spec.ts` — **14/15 passed**: m1b-gate, m5-delivery, m3-custom-marks all green (03-A/03-B verified end to end); the single failure is `prototype-parity.spec.ts:174` (游玩 sidebar link missing after exact-version recent-package memory) which is **task 02's rework item 02-C** — integration HEAD at merge time (`ef6a33bf`) does not yet contain the 02-C fix; not task 03's. The 03-C test itself (agent drawer 上一个分支, line 665) passes green.
