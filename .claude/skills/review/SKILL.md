---
name: review
description: Gets a change or an architecture reviewed by an independent agent and processes the findings. Use before merging a large or risky change, after a restructuring, and when asked for a review or second opinion.
---

# Review

## Brief the reviewer

Start a new agent without the history of the work. Include:

- The goal of the change, its invariants, the branch and the base commit. Leave out your reasoning and suspicions, because they bias the review.
- `AGENTS.md` and the docs of the area. State that Salp isn't public, so missing compatibility with older versions of our own formats isn't a finding. Older Minecraft formats are supported.
- Restrictions: read only, without edits, builds, tests or benchmarks, which would disturb other work on the computer.
- The format of a finding: file and line, an input or sequence of events that fails, and its effect on the user. At most five minor remarks. No findings is a valid result.

For large changes, start several reviewers with different questions, such as data loss, concurrency, performance and readability.

For an architecture review, ask for a comparison with `main`: what each version makes easy or hard, ownership, what a new contributor has to learn, which version the reviewer would rather maintain, and the one or two most useful changes.

## Process the findings

1. Verify each finding in the code or with a failing test before changing anything.
2. Fix confirmed findings at their cause, with a test that fails on the old code. Check similar code for the same mistake.
3. Reject the others with a reason. `AGENTS.md` and decisions of the user take precedence.
4. If the fixes are more than details, have their diff reviewed once more, together with the findings. Stop after this round unless it finds another serious bug.

Report what was found, fixed and rejected, and what wasn't reviewed.
