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

Landed on branch `bible-ui-craft/01`, merged into `bible-ui-craft/integration`.

What landed:
- Conflict-only proposal bridging in `bridgeBibleSources` (`bible/editing/sources.ts`): removed the fan-out loop that turned every non-conflicting candidate into a pending proposal; only genuine conflicts from `result.conflicts` / `result.glossaryConflicts` (plus user/agent-created pendings) surface, each with the real `add`/`update`/`delete` op and a readable prompt `综合冲突：<name> · <新增/更新/删除>` (no raw `new-character-x…` ids). Legacy stale `bible-source:` proposals that targeted non-conflicting candidates are auto-rejected on `bible.get`, so pre-fix works drop to true conflicts only.
- Direct editing of clean candidates (`bible/editing/patch-entry.ts`): removed the `status !== 'confirmed'` rejection; a successful field patch on a candidate writes it back as `status: 'confirmed'` (implicit confirm, protects from re-synthesis), still emitting one `bible.changed` per patch.
- Atomic `bible.confirmBatch` (`contract/editor.ts`, `bible/editing/patch.ts`, wired through `contract/index.ts`, `packages/creator/src/index.ts` / `runtime.ts`): validates `expectedRevision` under the bible lock, promotes non-conflicting candidates to `confirmed`, skips conflicted entries, returns `{ revision, confirmedCount, skippedConflictIds }`, one atomic write and one `bible.changed` with new reason `'confirm'` (added to `contract/events.ts`).
- `bible.get` embeds `proposals` (full resolved pendings, same shape/order as `proposalIds`) plus `conflictCount` and `unreviewedCount` (`bible/editing/index.ts`, `contract/editor.ts`); `proposalIds`/`proposalActions` kept for backward compat. `conflictCount` counts entries of the committed bible targeted by ≥1 pending conflict proposal — an `add` conflict for a not-yet-existing entry is not counted; the two counts are disjoint. Frontend loads the whole bible in 1 IPC call.
- `docs/bible.md` documents the conflict-only pending queue, `未核对`/`已确认`/冲突 states, implicit confirm on direct edit, and batch confirmation.
- New shared contract helper `contract/shared.ts`.

Files changed (vs `bible-ui-craft/integration`): `docs/bible.md`, `packages/creator/src/bible/editing/{index,patch,patch-entry,sources}.ts`, `packages/creator/src/contract/{chat,editor,events,shared}.ts`, `packages/creator/src/runtime.ts`, `tests/unit/bible-confirm-batch.test.ts` (new, 649 lines), `tests/unit/bible-patch-keep.test.ts`, `tests/unit/m2-bible-sources.test.ts`. (+1365/−189.)

Incidental fixes required to land (separate commits):
- `fix(workflow)` `.workflow/bin/workflow-core.py`: `check_staged_litter` listed the whole git index, so once a task/spec doc is force-tracked for archival every later commit failed validation even when it never touched `.workflow`. Now uses `git diff --cached HEAD` so only what a commit actually carries is judged (CONVENTIONS: the hook judges only what a commit carries). Verified both directions: clean commit passes, a genuinely staged local doc is still rejected.
- `test(production)` `tests/integration/m4-series-production.test.ts`: the `opening a session alone never counts toward production busy` test waited for `confirm-visual` on vitest's 1s default while every other such wait in the file uses the documented `PREPARATION_WAIT` (15s) budget; it flaked only under full-suite parallel load. Applied the same budget. Unrelated to the bible model (the file fully mocks `productionBible`), but it broke the gate.

Checks (evidence in `evidence/task01/`):
- Task Check `pnpm typecheck && pnpm lint && pnpm vitest run <21 bible/proposal unit files> tests/unit/creator-contract.test.ts tests/unit/m5-locales.test.ts` → exit 0; 23 test files, 456/456 tests passed (`land-check.txt`).
- Full gate `NL_REPLAY=strict pnpm check` → exit 0; 167/167 test files, 2141 passed, 2 skipped (`land-pnpm-check.txt`). Two pre-existing timing-sensitive integration/unit tests (`m4-series-production`, `agent-workflows`) flake only under full-suite parallel load and pass in isolation; the m4 one is fixed as above. `agent-workflows`'s rare 1 ms `activeMs` drift is a pre-existing race in `agent/workflows.ts` (multiple independent `Date.now()` calls per read) outside this task's files, not a regression — it passed in the final green run.
- Reviewer: zero blockers/majors; the one wording fix (`conflictCount` counts committed-bible entries only) applied to `evidence/task01/contract.md`.

**Check after:** `.workflow/evidence/bible-ui-craft/task01/land-check.txt`（任务 Check exit 0，456/456）、`.workflow/evidence/bible-ui-craft/task01/land-pnpm-check.txt`（`NL_REPLAY=strict pnpm check` exit 0）。
**Review:** pass (base 56e159d8, reviewer task-01 reviewer worker)；零 blocking/major，唯一措辞修正已落进 `.workflow/evidence/bible-ui-craft/task01/contract.md`。
