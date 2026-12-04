---
name: flow-break
description: >-
  Split a settled spec or clear scope into small task files with dependencies and
  runnable checks. Use for "break this down", "split into tasks", or to amend a plan.
---

# Flow: Break

Turn settled scope into task files under `.workflow/tasks/<effort>/` (fields: CONVENTIONS §2.1).

## 1. Size tasks

Each task delivers observable behavior in one session and has its own runnable `Check`. `Check` must be something the agent can run and observe; when it needs a person or a device, say exactly what is observed and where the receipt goes (the Evidence directory, CONVENTIONS §2; never redirect `Check` log/receipt outputs to `/tmp` or `/var/tmp`, as `validate` warns on `/tmp` output redirections). Run each new task's `Check` once on the base commit before writing the task and record the outcome after it (`(on base: passes | fails at …)`) — an infeasible-at-base Check turns the first implementation session into a debugging trap. Task `01` is the thinnest end-to-end slice through the real entry point. Add a preparatory refactor only when it directly simplifies the requested change. Keep shared status, changelog, or summary docs in a single final gate task rather than editing them across parallel tasks, route generated artefacts (dist, bundles, patch counts, locale files) to one owner task instead of letting every task regenerate them, and isolate dev ports and data directories per task when practical so `Resources:` stays reserved for true single-instance resources. When one task `Delivers` something another task must wire up, the consumer's checklist names it (`- [ ] wire <deliverable> from NN`) — `flow-close` checks every `Delivers` has a consumer.

## 2. Confirm the list once

Show the tasks, their `Blocked by` order, and `Check` commands in brief, together with spec approval if the spec is new.

## 3. Write and validate

Number tasks in dependency order (`01`, `02`, ...); never reuse a number:

```markdown
# <NN>: <Title>

**Effort:** <effort>
**Blocked by:** None | <NN>, <effort>/<NN>
**Files:** <where work happens>
**Read first:** <spec sections, glossary terms, files>
**Check:** `<command>` → <result that means it works> (on base: <passes or fails at step>)

- [ ] <acceptance point>
```

Add `**Task type:** bugfix | refactor | spike` when it is not a `feature`, `**Covers:** W1, W2` when the effort has a spec (every spec `W` check is covered by a task or by `flow-close`), and `**Resources:** <names>` when the task needs a shared resource from `standards.md` (tasks sharing one are ordered with `Blocked by` or run one after another). `Blocked by` also accepts `effort:<slug>` when a task waits on a whole upstream effort. `Files` and `Read first` can be omitted when obvious, though `Files` lets `workflow next` flag shared-file overlaps.

When one task `Delivers` what another wires up, the consumer's checklist names it: `- [ ] wire <deliverable> from NN` (§1).

When the effort has a spec, set `**Status:** in progress` in `.workflow/specs/<effort>.md`. Run `.workflow/bin/workflow validate`, then commit the plan on the landing branch before cutting task branches.

## 4. Amend

When a task is `blocked`, an assumption changed, or two attempts at the same `Check` failed:
1. Read the task's `## Blocked` and `## Progress`, plus any updated spec or decisions.
2. Edit affected tasks, delete obsolete ones, repair `Blocked by` links, and give new tasks the next unused number (never renumber). Set a `done` spec back to `in progress`.
3. Run `.workflow/bin/workflow validate` and commit the plan on the landing branch.
