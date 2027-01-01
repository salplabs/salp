---
name: speed-up
description: Makes code faster or lighter on memory with proof, from the first measurement to deleting the old path. Use when something is slow, stutters or needs too much memory, when asked to optimize, profile or benchmark, and when a speed limit fails.
---

# Speed up

The goal is work that follows what changed, in code that people still like to read. Goals, rules and commands are in [backend performance](../../../docs/backend-performance.md) and [UI performance](../../../docs/ui-performance.md).

## 1. Measure first

Reproduce the slow case with a number before you change anything. Use what exists:

| Area                               | Where                                                                                                                  |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Rust                               | `crates/*/benches` with `cargo bench --locked -p <crate> --bench <name>`, and probes in `crates/*/examples`            |
| A key press in the language server | `cargo run --locked --release -p salp_lsp --example key_cost` counts instructions, so it also works on a busy computer |
| The app                            | `pnpm -C apps/ide bench:ui --quick --only="<action>"`, with `--browser=webkit` on a Mac                                |
| Editor, graph, renderer            | the README of `packages/pegea`, `packages/catena` and `packages/pyrosome`                                              |

If nothing covers the case, add it to the closest bench. Measure the first time as well as the repeated one, because a cache can hide a full scan.

## 2. Find the cause

Look for work that repeats or that depends on how much exists: a whole file parsed, copied, compared or sent for one edit, a list searched once per row, waits that follow each other without needing to. Name the cause with its file and line and its share of the time.

## 3. Change the structure

1. Do the work once, only for what changed, or not at all.
2. Lay data out for how it is read: flat arrays and indices instead of hash tables, one array per field, borrowed text instead of copies.
3. Only then tune the loop. If a trick wins less than the noise between runs, drop it.

Add a cache only if no structure removes the work. Say why, and add it to the table in backend performance with what clears it.

## 4. Prove it

- **Same results.** Run the old and the new code on the same inputs, including broken and random ones, and compare. Turn that into a test if the old path can be replaced by a simple, slow version in the test.
- **Honest numbers.** Compare with the commit your branch starts from, built the same way. Alternate the two, take several runs and give the median and the spread. Measure while nothing else builds or tests. For the app, `--against=<old build> --dist=<new build>` runs both under the same load.
- **Memory and size too.** Use `/usr/bin/time -l` on macOS or the `memory` numbers of `bench:ui`, and the [`measure-size`](../measure-size/SKILL.md) skill if code was added.
- **Both browsers** for the app. WebKit is often the slower one.

## 5. Clean up

Delete what the new path replaced, with its caches, flags and helpers. Lower the limit if the gain is lasting.

Report the numbers before and after, how you measured, what got worse, and what you didn't measure. If the change brought nothing, take it back and say so.
