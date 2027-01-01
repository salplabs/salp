---
name: review
description: Gets a change or an architecture reviewed by an agent that hasn't seen your reasoning, and works through its findings. Use before merging a larger or risky change, when asked for a review or a second opinion, and after a restructuring.
---

# Review

A fresh reader finds what you have stopped seeing. The reviewer finds, and you check and fix.

## Brief the reviewer

Start a new agent with no history of the work. Give it:

- **The goal** of the change, what has to stay true, and the branch and commit to compare with. Leave out your doubts, your reasons and where you think bugs are: it would look there and agree with you.
- **The rules:** `AGENTS.md` and the doc of the area. Say that Salp isn't public yet, so missing support for our own older formats is no finding, while Minecraft's own older formats stay supported.
- **Its limits:** it only reads. No edits, builds, tests or benchmarks, because they disturb other work on the computer and its measurements.
- **What a finding needs:** file and line, an input or order of events that fails, and what the user would notice. At most five small remarks. "No findings" is a good answer.

For a large change, use a few reviewers with different questions, such as lost data, races, speed and readability, rather than several with the same one.

**Architecture.** Ask it to compare with `main`: what each version makes easy and hard, who owns what, what a new person would have to learn, and which of the two it would rather maintain, and why. Ask for the one or two changes that would help most.

## Work through the findings

1. **Check each one against the code** before you touch anything. Reviewers sound just as sure when they are wrong. Follow the input through, or write the failing test.
2. **Fix what is real,** at its cause, with a test that fails on the old code. Look for the same mistake elsewhere.
3. **Refuse the rest with a reason.** A rule in `AGENTS.md` or a decision of the user weighs more than a reviewer's taste.
4. **Have the fixes looked at once more** if they changed more than details: only the new diff, with the findings. Stop after this second round, unless it finds another serious bug.

## Report

Say what was found, what you fixed, what you refused and why, and what nobody has checked.
