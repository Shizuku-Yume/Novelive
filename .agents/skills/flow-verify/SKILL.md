---
name: flow-verify
description: >-
  Review a change through the oracle subagent for requirement completion, proof,
  and code quality. Use before landing or when the user says "review this".
---

# Flow: Verify

Review in a fresh subagent, never in the context that wrote the change (CONVENTIONS §5).

## 1. Pin the base

Use the task's `Base commit`, or `git merge-base <landing branch> HEAD` after a rebase; without a task, `main` / `origin/HEAD`. Confirm there is something to review: `git diff <base>`, `git status --short`, `git log <base>..HEAD --oneline`.

## 2. Spawn reviewers

Spawn `oracle` read-only — it is zero-shot and project-agnostic, so the brief below carries the workflow checklist. When the host has no `oracle`, use the host's review role or a fresh read-only subagent that authored none of the code with `.agents/agents/oracle.md` plus this brief (CONVENTIONS §3). One fresh reviewer per change; for a large cross-module diff, split requirements & proof and code quality into two parallel reviewers. Pass the base SHA, the task or spec path, `.workflow/standards.md`, and any untracked files.

- **Requirements & proof:** compare the diff with the task or spec (or the commit message for a standalone change); flag missing requirements, unrequested features, and broken supported behavior. `## Progress` must show the proof the `Task type` requires (CONVENTIONS §2.1); a bugfix also states reproduction and root cause. `Check after` must report the Check's own result on the real path with receipts in the Evidence directory; a narrower observation (build passes, boot log) is `blocking`. Waivers must appear as `Check waived` / `Review: waived` in the task. Typechecks or mock-only tests do not prove real behavior. Every command in `Gates:` (`standards.md`) passes.
- **Docs & diff hygiene:** flag docs left stale or contradicted, fixed debt still listed in `technical-debt.md`, debug leftovers, dead code, edits to files outside the task, and tests or scripts that create temp directories, files, or processes without removing them on success and failure (CONVENTIONS §8).
- **Code quality:** trace changed code with inputs reachable in supported use; read direct callers whose behavior changed. Flag wrong edge handling, duplicated logic, leaky boundaries, and needless wrappers — real reachable defects only, no speculative guards (CONVENTIONS §8).
- **Trust boundaries:** when the diff touches auth, secrets, untrusted input reaching a shell/query/path/template, network exposure, or permissions, add: authorization enforced at the execution point, not only in the client; untrusted input validated or escaped before execution sinks; secrets kept out of arguments, logs, errors, URLs; no fail-open on error. Inspect the changed boundary lines plus their direct callers and callees; the threat model is a trusted local user unless `standards.md` names an adversary.
- **Blocking scope:** `blocking` only for problems the diff introduces or the task's acceptance explicitly covers; pre-existing defects are nonblocking and go to `technical-debt.md` (CONVENTIONS §5).

**UI:** when the change alters visible UI, first save screenshots of the changed screens — each tagged with the flow step — to the Evidence directory (have a worker capture them; the advisor does not), then spawn `design-advisor` in parallel with `oracle` on those screenshots and the `Design:` sources in `standards.md` (CONVENTIONS §3). Findings that break the design system are blocking.

## 3. Act on findings

Record `Review: pass (base <sha>, reviewer oracle)` or `Review: blocked (base <sha>)` in `## Progress`; use that exact shape, since the CLI parses it. Bare `pass` without detail and self-review are rejected by `task archive` and `validate`. Any `blocking` finding means not ready.
- Fix the whole round's findings together, then rerun the affected checks once.
- Rerun the reviewer only if a `blocking` finding was fixed or the fixes added files, callers, or trust boundaries.
- **Round cap & escalation:** cap review-fix cycles at 2 rounds (initial review + one re-review). If blocking findings remain after round 2, stop: do not keep looping, guessing, or self-approving. In unattended runs, set `Status: blocked` with the findings and stop (CONVENTIONS §4, §5). Otherwise present the findings, evidence, and failed attempts; do not land until the user waives the finding (recorded as `Review: waived — <finding>; user, <YYYY-MM-DD>` in the task, CONVENTIONS §5), gives direction, or marks the task `paused` / `blocked` to replan.
- **Degraded mode:** if the reviewer spawn itself fails, never review in the authoring context: record `Review: skipped — <agent tried>: <error>`, tell the user, and continue. `flow-close` reviews it. A host that can run any read-only subagent is not degraded — use the fallback instead (CONVENTIONS §3).

## 4. Effort close mode

When called from `flow-close`, run `oracle` on requirements & proof plus cross-task integration, from the first task's base commit, and review every task recorded as `Review: skipped`. Reuse recorded reviews for tasks unchanged since. Include the trust-boundary checks when the effort as a whole touched one, and `design-advisor` on the final screens of a UI effort.
