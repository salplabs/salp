---
name: speed-up
description: Optimizes the runtime or memory use of code, from a baseline measurement to removing the old code path. Use when something is slow or uses too much memory, when asked to optimize, profile or benchmark, and when a speed limit fails.
---

# Speed up

[Backend performance](../../../docs/backend-performance.md) and [UI performance](../../../docs/ui-performance.md) contain the goals, rules and commands.

## 1. Measure the baseline

| Area | Benchmarks |
| --- | --- |
| Rust | `cargo bench --locked -p <crate> --bench <name>` in `crates/*/benches`, and probes in `crates/*/examples` |
| Key press in the language server | `cargo run --locked --release -p salp_lsp --example key_cost`. Counts instructions, so other load doesn't affect it |
| App | `pnpm -C apps/ide bench:ui --quick --only="<action>"`, with `--browser=webkit` on a Mac |
| Text editor, graph, renderer | README of `packages/pegea`, `packages/catena` and `packages/pyrosome` |

If no benchmark covers the case, extend the closest one. Measure first runs as well as repeated ones, because caches can hide a full scan.

## 2. Find the cause

Look for work that is repeated or depends on the project size: parsing, copying, comparing or sending a whole file for one edit, linear searches per row, and sequential awaits that are independent. Name the cause with file, line and its share of the time.

## 3. Change the structure

1. Avoid the work, do it once, or limit it to what changed.
2. Fit the data layout to its access: flat arrays and indices instead of hash maps, struct-of-arrays, borrowed text instead of copies.
3. Optimize loops last. Revert changes whose gain is within the noise.

Add a cache only if the work can't be avoided. Document the reason and add it to the table in backend performance.

## 4. Verify

- Compare the results of the old and new code on the same inputs, including invalid and random ones. Add a test against a simple reference implementation where possible.
- Compare with the base commit, built the same way. Alternate both versions, take several runs, and report median and spread. Don't build or test anything else meanwhile. For the app, `--against=<old build> --dist=<new build>` runs both under the same load.
- Measure memory with `/usr/bin/time -l` on macOS or the `memory` metric of `bench:ui`. If code was added, check its size with [`measure-size`](../measure-size/SKILL.md).
- Measure the app in Chromium and WebKit.

## 5. Clean up

Remove the replaced code with its caches, flags and helpers. Lower the limit if the gain is permanent.

Report the results before and after, the method, regressions, and what wasn't measured. Revert the change if it had no effect.
