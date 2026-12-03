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

(fill in before archiving)
