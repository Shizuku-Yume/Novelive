---
name: flow-close
description: >-
  Wrap up a spec effort after its last task lands: run the spec checks and the main
  user flow, get user sign-off, write the closeout note, and mark the spec done.
argument-hint: "<effort>"
---

# Flow: Close

Only for efforts with a spec. A spec-less effort ends when its last task lands.

## 1. Check readiness

`workflow next` reports the effort under `Ready to close` (`flow-close <effort>`). If not, `.workflow/tasks/<effort>/` still has open tasks or an unarchived task. If `closeout.md` already exists (reopened effort), review only tasks added since the last close.

## 2. Run checks on what ships

On the landing branch head, built the way users get it, verify every `W` check under `## How we will know it works` and walk the main user flow end to end, with receipts in the Evidence directory. When a final gate task already ran the `W` checks and real user flow on the exact shipping code tree (only `.workflow/` files changed since, with receipts in the Evidence directory), verify and cite those receipts instead of rerunning identical suites; run only uncovered `W` checks and `Review: skipped` reviews. When closing an effort whose code already landed earlier with user authorization, verify merge ancestry (`git merge-base --is-ancestor`) and the recorded gate receipts. Check every task `Delivers` has its consumer wired up. Run `flow-verify` in effort close mode. Small fixes may land with the close; larger gaps go through `flow-break` amend.

## 3. Get sign-off

Show the check results, the user-flow run, review status, and the tasks with `Check waived:` or `Review: skipped` / `Review: waived`; review the skipped ones first (`flow-verify` effort close mode). If the same friction recurred across tasks, suggest `flow-retro` in one line. When 2 or more tasks of the effort had rework or more than 2 review rounds, draft a retro entry (what recurred, evidence, proposed fix) instead of the one-line suggestion. The spec stays `in progress` until the user explicitly accepts.

## 4. Record and mark done

Write `.workflow/done/<effort>/closeout.md`. On a reopened effort, append a `## Reopened` section with a new `**Accepted:**` line instead:

```markdown
# Closeout: <effort>

**Accepted:** <YYYY-MM-DD> by <who accepted>

## Shipped
<what shipped, with W-check results; then one line per task: ref, Check result, Review outcome, base SHA>

## Key decisions & plan changes
<notable decisions or plan changes, or None>

## Waived checks & skipped reviews
<tasks, or None>

## Remaining debt & follow-ups
<open technical-debt.md items or follow-up tasks, or None>
```

Set `**Status:** done` in the spec, run `.workflow/bin/workflow validate`, commit `closeout.md` together with the spec, and land, including the integration branch if the effort has one (CONVENTIONS §7). Anything `Delivers` shipped but never wired up is a follow-up under Remaining debt. Last, remove the effort's merged worktrees and branches and sweep what its runs left in the system temp directory and the home directory (CONVENTIONS §8).
