---
name: flow-spec
description: >-
  Write a short technical spec from settled decisions for multi-task work. Run
  flow-grill first if core flows or trade-offs are still open.
---

# Flow: Spec

For multi-task or architecturally open work. Clear 1–3 task work goes straight to `flow-break`.

## 1. Confirm scope is settled

Core user flows, failure handling, and non-goals must be decided. If real trade-offs remain, run a short `flow-grill` round instead of inventing answers. Reuse `.workflow/decisions.md` and `.workflow/glossary.md`. An unresolved high-impact design call goes to `oracle`, visual direction for new screens to `design-advisor` (CONVENTIONS §3) — before the spec, not during implementation.

## 2. Write `.workflow/specs/<effort>.md`

Omit sections like `What it must not do`, `What was considered and rejected`, and `Open questions` when empty—never pad a spec with `None` or `TBD`. Add optional `**Blocked by:** <effort>` (or `<effort>/<NN>`) when the effort must wait for an upstream effort to finish, and `**Integration branch:** <effort>/integration` when tasks integrate off main before landing together (CONVENTIONS §2, §7). A spec is the contract: no dated remediation journals (those go in tasks or research notes), and long background goes in a linked research note (CONVENTIONS §2.1).

When the effort touches visible UI, name the design-system sources from the `Design:` line in `standards.md` inside `How it is built`, so tasks and reviews share one reference.

```markdown
# <Title>

**Status:** proposed
**Priority:** normal

## What this is for
The user problem and why it matters.

## What it does
Concrete, observable behavior.

## How it is built
Modules, boundaries, data shapes, interfaces, and failure handling. No line-by-line code.

## What it must not do
Out-of-scope items, with short reasons.

## What was considered and rejected
- **<Option>.** The strongest case for it, and why it lost here.

## How we will know it works
- **W1.** <command or action, and the passing result>
- **W2.** <command or action, and the passing result>

## Open questions
Remaining choices and how they will be settled.
```

At least one `W` check runs the real user entry point end to end. When the work ports or must match a reference (upstream version, design mock, previous behaviour), at least one `W` check compares against the reference itself, not a list derived from it (CONVENTIONS §3). Keep `W` IDs stable.

## 3. Hand off

Get approval, then continue to `flow-break`; one confirmation can cover the spec and the task list. Later changes: edit the spec in place, and once tasks exist, also run `flow-break` amend.
