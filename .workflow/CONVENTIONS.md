# Workflow Conventions

Shared reference for the `flow-*` skills. Read only the section the current step needs. `.workflow/standards.md` overrides this file.

## 1. Ask or decide

Search code, tests, configs, docs, and git history before asking. Never invent product requirements.
- **Reversible details:** pick a sensible default and move on.
- **User-owned choices** (goals, scope, risk, costly trade-offs): ask in batches of up to 5, most impactful first, each with options and `My pick: <option>, because <reason>`.
- **Logging:** skip choices already captured in a spec, `standards.md`, or module docs; add a choice to `decisions.md` only when it is cross-cutting, costly to reverse, and rejected a real alternative. Before recording a user correction or objection as a decision, restate it and get the user's confirmation. On parallel branches, qualify `Decided by` or `Effort` with the task ref (e.g. `Decided by: agent (core/04)`) so git union merge never shares identical trailing lines.

## 2. File layout

```
AGENTS.md                        workflow block points here
.agents/skills/<name>/SKILL.md   skill steps
.agents/agents/<name>.md         read-only review/advisor agents (oracle, design-advisor)
.workflow/
  bin/workflow                   project CLI
  bin/workflow-core.py           validate and next (Python 3 stdlib)
  CONVENTIONS.md                 this file
  STYLE.md                       writing and reporting rules
  standards.md                   project commands, layout, Landing/Docs/Gates/Design lines
  glossary.md                    project terms
  decisions.md                   append-only decision log
  technical-debt.md              tracked code debt
  specs/<effort>.md              spec for multi-task efforts
  tasks/<effort>/<NN>-<slug>.md  open task files
  research/<slug>.md             durable research notes cited by specs and tasks
  done/<effort>/                 archived tasks, closeout.md, archive ledger (.ledger)
  worktrees/<effort>-<NN>/       parallel task worktrees (root configurable, §7)
  .gitignore                     local-only state (mode-dependent allowlist, §2 Docs mode)
```

- **Docs mode:** `Docs: tracked | local` in `standards.md` (absent = `tracked`) selects what git carries. Under `local`, only the shared set is committed — `AGENTS.md`, `.agents/**`, `.gitattributes`, and `.workflow/`'s `bin/`, `CONVENTIONS.md`, `STYLE.md`, `standards.md`, `.gitignore`, `.workflow-version` — while everything else under `.workflow/` (specs, tasks, done, research, decisions, handoffs, and any scratch files agents put there) stays local through the CLI-generated `.workflow/.gitignore` allowlist. Linked git worktrees get symlinks into the main checkout's local docs, so every worktree sees one queue. Never run `git clean -x` (it follows those symlinks and wipes the originals), and keep a backup before checking out commits from before the switch — old history still carries the docs in its tree. In local mode the queue, archives, and the archive ledger (`done/.ledger`) are read from disk, never from git trees.
- Run `workflow [-C <dir>] <command>` (or `.workflow/bin/workflow [-C <dir>] <command>`) from any directory. Keep `standards.md` under one screen.
- An `<effort>` groups `tasks/<effort>/`, `done/<effort>/`, and an optional `specs/<effort>.md`. A spec has `**Status:** proposed | in progress | done`, `**Priority:** critical | high | normal | low`, optionally `**Blocked by:** <effort>` (or `<effort>/<NN>`, or `None`) when waiting on an upstream effort, and optionally `**Integration branch:**` (§7). Edit specs in place when facts change.
- `decisions.md` is append-only; its header defines the entry format. Its optional `**Effort:**` names the effort a decision belongs to. `decisions.md` and `glossary.md` use git union merge, so concurrent additions may interleave; cite by date and title. `Revisit when` is consumed by `flow-grill` (a request that meets a recorded condition reopens that decision as a question) and `flow-architect`.
- **Evidence:** `standards.md` names one directory (`Evidence: <path>`) for check logs, screenshots, design captures, and receipts. It may be in the repo, gitignored, or outside it; `Check after` cites paths there (§2.1), never `/tmp` or another temporary directory. Agent scratch output (draft reports, review dumps) goes there too — never at the repo root.
- `workflow init` installs the pre-commit `validate` hook (`--no-hook` opts out; a fresh clone runs `workflow hook install`) and writes `.workflow/.gitignore`. Under `Docs: local` the hook judges only what a commit carries — no staged local docs, and `standards.md` — so another task's half-written card never blocks a code commit; `validate`, `next`, and `task archive` still judge the docs on disk. `workflow update` refreshes unmodified format headers in `decisions.md`, `technical-debt.md`, and `glossary.md` (`--force` upgrades legacy unmarked headers above `## Entries` / `## Terms`). When a global `workflow` and the project's copy differ in version, the CLI says so on stderr: run `workflow update`.
- Run `git status --short` before editing. Never touch or stage files that were already dirty without asking; stage with `git add -- <paths>`.
- **Gates and design:** `Gates:` in `standards.md` lists project-wide check commands (lint, type-check for every target, dead-code, ratchets) every task must pass before landing, in addition to its own `Check`; `flow-verify` enforces them. `Design:` names the design-system sources (tokens, component library, accepted screens) that UI work follows and `design-advisor` reviews against (§3, §5).

### 2.1 Task files

`workflow validate` checks these fields. The template is in `flow-break`.
- **Path and heading:** `tasks/<effort>/<NN>-<slug>.md` with `# <NN>: <Title>` (at least 2 digits); cite as `<effort>/<NN>`.
- **Required:** `Effort` (slug `[a-z0-9]+(-[a-z0-9]+)*`), `Blocked by` (`None`, or a comma list of `NN` / `<effort>/NN`), `Check` (command and expected result, or a `## Check` section).
- **Optional:** `Delivers`, `Files`, `Read first`, `- [ ]` items, `Task type` (`feature` by default, `bugfix`, `refactor`, `spike`), `Covers` (spec `W` IDs), `Base commit`, `Base branch` (an unlanded blocker's branch to build on), `Status` (`active | paused | blocked`), `Resources` (comma list of `Shared resources:` names, §7), `Executor` (who or what runs the task, e.g. a paid-call runner); `Blocked by` also accepts `effort:<slug>` to wait on an entire effort.
- **Proof lines** in `## Progress`:
  - `Check before: <result>` — the state before the change.
  - `Check after: <result>` — the result of running `Check` on the final code. It is the Check's own result, cites receipts in the Evidence directory (`standards.md`), and never a temporary path. A placeholder (`n/a`, `not run`, `todo`, `skipped`) is no result at all, and a narrower observation (build passes, boot log) does not satisfy a Check that asked for more.
  - `Check waived: <reason; who; date>` — the user waived the Check; replaces `Check after`.
  - `Review: <outcome> <detail>` — the `flow-verify` outcome; the last `Review:` line wins. The first word is the outcome, case-insensitive: `pass`, `blocked`, `skipped`, or `waived`. `pass` requires a base SHA or reviewer detail (`pass (base <sha>)` or `pass (base <sha>, reviewer <id>)`); `skipped` and `waived` require a reason after the outcome. Self-review is rejected (`validate` and `task archive` fail on self-review). Canonical: `pass (base <sha>, reviewer oracle)`, `blocked (base <sha>)`, `skipped — <agent tried>: <error>`, `waived — <finding>; user, <YYYY-MM-DD>` (§5). The base SHA is 7–40 hex and must resolve to a commit.
- **Proof by task type**, recorded as those lines:
  - `bugfix`: fails before, passes after.
  - `refactor`: passes before and after.
  - `feature`: passes after, plus one run through the real entry point.
  - `spike`: runs a bounded experiment to answer an open question; keeps throwaway code off main, and archives on `## Findings` instead of `Check after:`.
- **Progress is state, not a log:** task specs and checklists have no file-size cap, while open `## Progress` sections stay compact — keep proof lines, root cause, and handoff state; collapse superseded attempts to one line each; replace stale handoff notes on resume; and move logs or code blocks over ~25 lines to the Evidence directory (`validate` warns on oversized `## Progress` sections or long inline log fences). A spec states the contract; dated remediation journals belong in tasks or research notes.
- Tests using mocks verify only isolated logic. Check behavior that depends on external services or real runtimes against those real environments, and note what remains mocked.
- **Archive:** tick the `- [x]` items, collapse `## Progress` to proof lines, root cause, and one line per review or rework round — full reports move to the Evidence directory and `Review:` lines cite those Evidence paths, never agent session or transcript IDs or machine-local absolute paths. Then move the file to `done/<effort>/` and run `workflow validate`. `workflow task archive` strips both `Status` and `Base branch` and removes an emptied `tasks/<effort>/` directory (`validate` checks `Base branch` only on open tasks). The file needs a non-placeholder `Base commit`, a `Check after` or `Check waived` with a real result, and a `Review:` line; spikes need `## Findings`. A complete checklist left under `tasks/` is unarchived: `workflow next` lists it until `workflow task archive` moves it. `workflow task show <task>` prints one task's proof state and the problems `task archive` would report, without changing anything.

## 3. Sizing and routing

Size by blast radius and ease of revert, after reading the direct callers:
- **Question:** answer directly.
- **Small change or bugfix:** edit, run tests and a real-path check, then commit (§6 for bugs, `oracle` review at trust boundaries, §5). No task file and no `flow-verify`. Log in `decisions.md` only if a temporary shortcut was taken; open a `bugfix` task if the root cause remains.
- **1–3 clear tasks:** `flow-break` → `flow-implement`. No spec and no `flow-close`.
- **Multi-task or contract/schema/boundary change:** `flow-spec` → `flow-break` → `flow-implement` → `flow-close`.
- **Unclear scope or open trade-offs (any size):** run `flow-grill` first, then follow the matching path above.

| Situation | Skill |
|-----------|-------|
| Start, resume, or lost context | `flow-start` |
| Unclear requirements or open trade-offs | `flow-grill` |
| Multi-task design settled; needs a spec | `flow-spec` |
| Clear scope or settled spec; needs task files | `flow-break` |
| Ready task or queue to build | `flow-implement` |
| Review changes before landing | `flow-verify` |
| Last task of a spec effort landed | `flow-close` |
| A session hit avoidable friction | `flow-retro` |
| High change friction or code debt audit | `flow-architect` |

**Advisory agents** (`.agents/agents/`; read-only, zero-shot — the caller hands them the full brief):
- `oracle`: every `flow-verify` review (requirements, proof, and code quality, with the security checklist when the change touches a trust boundary), `flow-close` effort reviews, small changes at trust boundaries (no task file), unresolved high-impact design calls in `flow-grill`/`flow-spec`, and the replan when the same `Check` failed twice with no clear cause.
- `design-advisor`: any change to visible UI, after the implementer saved screenshots tagged with the flow step to the Evidence directory — it advises; it never captures evidence itself. It runs in parallel with `oracle` in `flow-verify`, sets visual direction for new screens in `flow-grill`/`flow-spec`, and reviews the final screens of a UI effort in `flow-close`. Findings that break the project's design system (`Design:` in `standards.md`) are blocking.
- **Fallback:** when the host has no agent by that name, use the host's review or advisor role, or a fresh read-only subagent with `.agents/agents/<name>.md` as its brief. `Review: skipped — <agent tried>: <error>` is valid only after a spawn attempt failed; a host that can run any subagent is not degraded.

**Unknowns.** `flow-grill` settles what the code and the user can answer in chat. An unknown that needs an experiment becomes a `spike` task. One that spans sessions becomes a research note at `.workflow/research/<slug>.md`: durable notes (audits, prior art, experiment results) that specs and tasks cite in `Read first`. Unresolved items are `- [ ]` under `## Open questions`; `workflow next` lists notes that still have some. Tick or remove settled questions; delete a note only when nothing cites it.

**Reference acceptance.** When the work ports or must match a reference (upstream version, design mock, previous behaviour), at least one spec `W` check compares against the reference itself, not an item list derived from it.

**Replan.** When a plan assumption fails — including a blocking review finding that proves one false, which goes to replan and is never waived — or the same `Check` fails twice for any task type, set `Status: blocked`, add `## Blocked` (assumed vs. observed, decision needed), update the spec or `decisions.md`, and run `flow-break` amend. When the cause is unclear, consult `oracle`. Fix the plan instead of coding around it.

## 4. State and handoff

Plan in one session when practical; implement from committed files. Resume `paused` tasks before starting new ones. A new task under a `done` spec returns it to `in progress`.

`workflow next` reports current state: started and ready tasks, efforts ready to close, checklists complete but unarchived, specs without tasks, open research questions, shared-resource overlaps, and stale worktrees. `--brief` condenses each to one line.

**Handoff.** Before pausing or leaving an unfinished task, set `Status: paused`, record verified work, failed attempts, the branch or worktree, and the next step under `## Progress`, then commit. If working without a task file, record the same state in `.workflow/HANDOFF.md` instead (gitignored, left uncommitted; `flow-start` loads and removes it on resume).

**Unattended runs.** When delegated to run without user interaction, never invoke interactive question tools. Pick conservative defaults for reversible details, log costly choices in `decisions.md` (`Decided by: agent (<effort>/<NN>)`), and reserve `Status: blocked` strictly for falsified plan assumptions or a second `Review: blocked` — count the lines mechanically and never start a third round (never for task size, missing build/install steps, or routine test fixes).

## 5. Review

Never review a change in the context that wrote it. Self-review never counts as `Review: pass`. `flow-verify` hands its brief (the requirements, proof, and code-quality checklist in the skill, plus the trust-boundary checks when they apply) to `oracle` — the agents in `.agents/agents/` are zero-shot and project-agnostic, so the workflow-specific checklist travels in the brief, and the same agent file serves review, trust-boundary, design-call, and replan consultations. One fresh reviewer per change; split into two only for large cross-module diffs.
- `design-advisor` runs alongside `oracle` whenever the change touches visible UI, reviewing the implementer's Evidence screenshots (§3).
- Findings are `blocking` or `nonblocking`. Blocking scope: only problems the diff introduces or the task's acceptance explicitly covers; pre-existing defects are nonblocking and go to `technical-debt.md`. Only the user can waive a `blocking` finding; record it as `Review: waived — <finding>; user, <YYYY-MM-DD>` in the task, not in `decisions.md`.
- **Record:** the outcome is the last `Review:` line in `## Progress` — canonical pass is `pass (base <sha>, reviewer oracle)`; also `blocked (base <sha>)`, `skipped — <agent tried>: <error>`, or `waived — <finding>; user, <date>`. Closeout also lists tasks with `Check waived` or `Review: skipped|waived`.
- **Degraded mode:** never review inside the authoring context. Only when the spawn attempt itself failed (no `oracle` and no fallback that can run, §3), record `Review: skipped — <agent tried>: <error>` and tell the user. `flow-close` reviews every task marked `skipped` before the effort can close; a spec-less effort's final report lists them.
- **Review-fix cap:** cap review-fix cycles at 2 rounds, counted mechanically by the `Review: blocked` lines in `## Progress`. If blocking findings remain after two rounds, stop: do not continue looping or self-approve. In unattended runs the second `Review: blocked` means `Status: blocked` and stop — never a third round. Otherwise escalate to the user with the findings and evidence; the user decides whether to waive the finding (recorded as `Review: waived …` in the task), provide direction, or mark the task blocked/paused for replanning. A blocking finding that shows a plan or design assumption is false goes to replan (§3), never to a waiver.
- **After `Review: blocked`:** a task that stays open fixes the findings and re-reviews, gets a user waiver, or becomes `Status: blocked` with a `## Blocked` section and a `flow-break` amend. `task archive` refuses an open task whose last `Review:` is `blocked` and names these paths forward.

## 6. Fixing bugs

1. **Reproduce** with the exact command or input. If it won't reproduce, report that and stop.
2. **Pin** it with a failing check or test.
3. **State the root cause** in one or two lines (`## Progress` or the commit message).
4. **Fix the cause** and any sibling callers with the same flaw.
5. **Verify** the check passes and the real path works. When the same `Check` fails twice, stop guessing and replan (§3).

**Pre-existing failure claims.** Calling a check failure pre-existing is valid only after reproducing it on a clean checkout of the merge-base — not on the task's HEAD. Record the command and the receipt (an Evidence path) next to the claim.

## 7. Branches and parallel work

`Landing:` in `standards.md` selects one mode:
- `direct`: commit on the current branch.
- `local-merge`: cut `<effort>/<NN>-<slug>` (or `small/<slug>`, `hotfix/<slug>`) from the landing branch, merge locally after verification, then delete the branch and its worktree.
- `pr`: push the task branch and land through a pull request; `git fetch` first.

Rules for every mode:
- Commit planning docs on the landing branch before cutting task branches.
- Before landing, check whether the landing branch moved (`git merge-base <landing branch> HEAD`). If it did, rebase and rerun the checks.
- **Atomic land:** `workflow task land <effort>/<NN> [--cleanup]` verifies a clean working tree and that the target branch (`Integration branch` or main) is an ancestor of the task commit, acquires a repository-wide lock, and merges `--no-ff` onto the target branch (`--cleanup` removes the task worktree and branch when outside that worktree). When the merge itself fails it runs `git merge --abort` so the target worktree is clean again: merge the target into the task branch, rerun the `Check`, and retry.
- **Integration branch:** when tasks cannot land on main one at a time, the spec sets `**Integration branch:** <effort>/integration`. Tasks branch from and merge into it; `flow-close` lands it on main.
- **Worktrees:** one worktree per task (`git worktree add <worktrees>/<effort>-<NN> -b <effort>/<NN>-<slug> <landing branch>`). `<worktrees>` is `Worktrees:` in `standards.md`, default `.workflow/worktrees/`, ignored via `.workflow/.gitignore`. Then `git worktree remove <worktrees>/<effort>-<NN>` after landing (or pass `--cleanup` to `workflow task land`). `workflow next` names stale worktrees whose branch is already merged; remove them.
- **Shared resources & isolation:** prefer per-task port and data-directory isolation over `Resources:` serialization when isolation is practical. Reserve `Shared resources:` in `standards.md` (with how to claim and release) for true single-instance resources (hardware device, fixed external port, GUI app, license seat). Tasks that need one list it in `Resources:` and run one after another; `workflow next` reports overlaps among ready tasks.
- **Slice parallelism & conflict prevention:** within a multi-file task, lock shared interfaces and types first, then fan out parallel workers over disjoint files with one integrator. Route shared status, changelog, or ledger files to a single final convergence task rather than parallel tasks.
- Never share a worktree. Subagents run `Check` before returning; the main session confirms `Check`, the real-path run, and `flow-verify` before landing.

## 8. Keep implementations lean

Report every real bug reachable in supported use; keep the fix minimal.
- **Reuse first:** check repo code → stdlib → platform → installed dependencies before writing new code.
- **Threat model:** assume a trusted local user unless `standards.md` or an exposed interface accepts untrusted input. Skip guards for impossible local states.
- **No dead weight:** no speculative caching, guards for impossible states, single-use interfaces, passthrough wrappers, or unrequested flags and compatibility layers.
- **Checks:** skip rerunning checks when inputs haven't changed; never skip the task `Check` or the real-path run before landing.
- **Leave no leftovers:** every test, script, and check run removes the temp directories, files, processes, and ports it created, in teardown that also runs on failure; a run keeps its scratch only behind an explicit opt-in (e.g. `KEEP_TEST_TMP=1`) and prints the path. Before finishing a task, look for what the task's runs left in the system temp directory, the home directory, and the repo root (`git status --short --ignored`), fix the code that leaked it, and delete what can be attributed to this project; never delete what you cannot attribute.
