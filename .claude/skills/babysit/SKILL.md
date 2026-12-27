---
name: babysit
description: See a change through until it is merged into main - open the PR, have it code reviewed, fix the findings, keep it up to date, squash merge and clean up. Use when the user says "babysit", as in "babysit the PR", "babysit your work" or "tell the agent to babysit it", for work you do yourself and for work you hand to another agent.
---

# Babysit

You own the change until it is on `main`. "Babysit" includes the merge: don't stop at an open PR to ask whether to merge it.

## Steps

1. **One PR per task.** Branch from the current `origin/main`. Several unrelated fixes get a PR each, one after the other, unless the user asks for a single PR.
2. **Prove it.** For a bug, write a test that fails on `main` first. If you can't reproduce the bug, say so and don't fix something else instead. Then run the checks that `AGENTS.md` asks for. GitHub Actions are disabled, so nothing else runs them for you.
3. **Open the PR** with a conventional title. Say what users noticed, the cause, the fix, what you tested, and what is left open. If speed matters there, add numbers from before and after.
4. **Review the full diff** as a critical reviewer who didn't write it. If you can start agents, let a fresh one do it: give it the diff and the task, not your conclusions. Look for bugs, missed callers, tests that pass without the fix, and slower code.
5. **Fix the findings** and any comments on the PR, then run the affected checks again. Review once more if the fixes changed more than details. Say in the PR which findings you left alone, and why.
6. **Update the branch** if `main` moved, and run the checks of whatever the update touched again.
7. **Squash merge into `main`** with a conventional message, and check that it arrived.
8. **Clean up:** delete the branch on GitHub, then the worktree, as `AGENTS.md` describes.
9. **Report briefly:** the PR, what changed for users, what the review found, and what is left open. List other bugs you came across, but don't fix them in this PR.

While you wait for something outside, such as a person's review, use a way to be notified. Don't poll in a loop.

## When not to merge

Leave the PR open, say why, and go on with the next task if there is one:

- The user asked you not to merge, or wants to look at it first.
- The PR is somebody else's and you were only asked to watch it.
- A check fails, or a finding is unresolved.
- The change needs a decision that nobody has made, or changes behavior beyond the task.
- A benchmark got clearly slower.

Never force a merge, bypass a protection, or push to `main` directly.

## Handing it to another agent

An agent that doesn't have this skill doesn't know the word. Write the steps into its task, with the reasons not to merge, and ask for a message after each merge.
