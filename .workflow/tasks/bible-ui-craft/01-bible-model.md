# 01: Bible candidate/conflict model, batch confirm, and embedded proposals

Effort: bible-ui-craft
Blocked by: none
Check: `pnpm typecheck && pnpm lint && pnpm vitest run $(rg -l "bible\.|proposal\." tests/unit) tests/unit/creator-contract.test.ts tests/unit/m5-locales.test.ts`
Spec: `.workflow/specs/bible-ui-craft.md` (Decisions D1, D2, D3, D8).

## Goal

Eliminate the 125-item fake confirmation queue in the backend: only genuine conflicts generate pending proposals; non-conflicting extracted entries are immediately usable, directly editable (saving implicitly confirms them), and batch-confirmable; `bible.get` embeds pending proposals so the UI does zero N+1 `proposal.get` calls.

## Owned files

- `packages/creator/src/contract/bible.ts`
- `packages/creator/src/contract/index.ts`
- `packages/creator/src/contract/chat.ts` (only if proposal metadata fields need optional additions)
- `packages/creator/src/bible/editing/sources.ts`
- `packages/creator/src/bible/editing/index.ts`
- `packages/creator/src/bible/editing/patch.ts`
- `packages/creator/src/bible/editing/patch-entry.ts`
- `packages/creator/src/index.ts` / `apps/desktop/src/main/ipc.ts` / `apps/desktop/src/preload/index.ts` (minimal wiring for `bible.confirmBatch`)
- `docs/bible.md`
- Unit/integration tests under `tests/unit/` and `tests/integration/` touching bible editing/proposals

## Must deliver

1. **Conflict-only proposal bridging** (`packages/creator/src/bible/editing/sources.ts`):
   - Remove the second loop in `bridgeBibleSources` (`sources.ts:227-256`) that converts every non-conflicting `status === 'candidate'` entry in the committed bible into a pending standalone proposal.
   - Keep only genuine conflict proposals from `result.conflicts` and `result.glossaryConflicts` (plus any user/agent-created pending proposals in `ChatStore`).
   - Also clean up / auto-dismiss or stop surfacing any legacy stale `bible-source:` proposals that targeted non-conflicting candidates if a work was opened before this fix, so existing works (like Re:Zero Vol. 1) immediately drop from 125 pending items down to only true conflicts.
   - Preserve the real operation (`add` / `update` / `delete`) on conflict proposals, and build a human-readable `prompt` label (using entity name / glossary term rather than raw `综合候选：character/new-character-x07cf208d70`).
2. **Direct editing of non-conflicting candidate entries** (`packages/creator/src/bible/editing/patch-entry.ts`):
   - Remove the `current.status !== 'confirmed'` rejection (`patch-entry.ts:185-186`) for clean candidates (still reject if the entry has an unresolved active conflict on that entry, or allow editing the committed entry cleanly while promoting it to `confirmed` — check conflict interaction carefully and document/test it).
   - When a direct field patch succeeds on a `candidate` entry, write the updated entry with `status: 'confirmed'` so editing implicitly confirms and protects it from future re-synthesis overwrites.
   - Emit `bible.changed` once per patch as before.
3. **Atomic batch confirmation command** (`bible.confirmBatch`):
   - Define `bible.confirmBatch` in `packages/creator/src/contract/bible.ts` (and wire through `contract/index.ts`, `packages/creator/src/index.ts`, desktop IPC & preload): accepts `{ workId, volumeId, expectedRevision, entries: Array<{ kind: BibleCategoryKey, id: string }> }` (or confirming all unreviewed candidates of a category/volume when specified).
   - Under the bible lock, validate `expectedRevision`, promote matching non-conflicting `candidate` entries to `status: 'confirmed'`, skip entries that have unresolved conflicts (returning `{ revision, confirmedCount, skippedConflictIds }`), write atomically, and publish a single `bible.changed` event.
4. **Embed pending proposals in `bible.get`** (`packages/creator/src/bible/editing/index.ts` & `contract/bible.ts`):
   - Keep `proposalIds` for backward compatibility if any caller reads it, AND include `proposals: Proposal[]` (full resolved pending bible/glossary proposals with `actionability` / `staleReason` already computed) plus `conflictCount` and `unreviewedCount` in the `bible.get` response so the frontend loads the entire bible in 1 IPC call instead of 1 + 125.
5. **Docs & Tests**:
   - Update `docs/bible.md` to document conflict-only pending queue, `未核对` (candidate) vs `已确认` (confirmed) vs `冲突`, implicit confirm on direct edit, and batch confirmation.
   - Update existing unit tests that asserted every candidate creates a proposal or that editing a candidate fails; add unit tests covering:
     - First-volume clean synthesis produces `0` pending proposals and accurate `unreviewedCount`.
     - Genuine conflict against a confirmed entry still produces a conflict proposal with readable prompt (no raw `new-character-x...` ID) and real `op`.
     - Existing legacy non-conflict `bible-source:` pending proposals are cleaned up on `bible.get`.
     - Direct `bible.patch` on a clean candidate succeeds and promotes `status` to `'confirmed'`.
     - `bible.confirmBatch` confirms multiple candidates atomically in one `bible.changed` event, respects `expectedRevision`, and skips conflicting entries.
     - `bible.get` returns embedded `proposals` matching `proposalIds`.

## Not yours

- Frontend UI components or CSS under `packages/ui/**` (Task 02, 03, 04).

## Check

```sh
pnpm typecheck && pnpm lint && pnpm vitest run $(rg -l "bible\.|proposal\." tests/unit) tests/unit/creator-contract.test.ts tests/unit/m5-locales.test.ts
```

## Progress

(Filled by Task 01 before archiving to `.workflow/done/bible-ui-craft/`.)
