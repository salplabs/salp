# Sharing a frame across the IDE

Pegea, Catena and Pyrosome already use the same WebGPU device. The IDE now schedules their display callbacks together and submits independent passes to its queue as a group. This leaves input handling, model updates and background work with their respective owners. It also keeps the DOM and WebGL fallbacks on the same display clock.

| IDE URL | Display callbacks | WebGPU display passes | WebGL terrain |
| --- | --- | --- | --- |
| Default | One per busy window | Batched | Own context |
| `?renderHost=isolated` | Per view | Immediate | Own context |
| `?renderHost=shared` | One per busy window | Batched | Shares with compatible previews |

Reload when switching modes. These switches affect one window. Existing model previews can still pool their WebGL contexts in every mode. Terrain uses antialiasing and only joins antialiased views. The shared canvas is sized for each draw and copied to the output before another view can use it. Changing sizes can add allocation costs. The last user releases the context. A context loss affects every participant.

## What changed in Chromium

The three-engine check draws a real text editor, flow graph and Pyrosome entity pass. On one device the browser received **one submission with three command buffers** in place of three individual submissions. Disposing Catena with an invalidation pending left one submission with two buffers. Both runs passed WebGPU validation.

The heavier fixture draws two 1280 × 720 views with 50,000 cubes, 50,000 particles and 262,144 terrain quads. Each frame has 135 draws. Both views use antialiasing in both runs. The table shows the median of three run-level p95s from alternating fresh Chromium processes on a Mac. Each run warmed up for 12 frames and measured 40. The control drives both draws in sequence after a single animation frame. The hosted version requests two callbacks and includes the final queue submission in CPU time.

| Measurement | Control | Shared |
| --- | ---: | ---: |
| WebGPU submissions per frame | 2 | 1 |
| WebGPU CPU time | 5.025 ms | 4.855 ms |
| WebGPU pass timestamps | 5.702 ms | 5.767 ms |
| WebGL CPU time | 1.455 ms | 4.600 ms |
| WebGL elapsed queries | 13.160 ms | 5.146 ms |
| Frame interval on both backends | 16.67 ms | 16.67 ms |

The WebGL control adds two context timers, which can include waits on each other. The pooled run measures one interval around both draws and copies. The difference cannot establish a presentation speedup. Two additional paired runs forced both outputs through a synchronous canvas readback. WebGL p95 rose from 9.77 and 13.70 ms to 13.51 and 14.50 ms. WebGPU moved from 13.44 and 13.03 ms to 12.91 and 13.24 ms. Readback includes the blocking copies and excludes fingerprinting. Neither test measures the compositor or establishes 120 Hz performance.

Live JS heap above the starting point after collection was 10.77 → 10.79 MB for WebGPU and 10.74 → 10.78 MB for WebGL. These figures exclude graphics memory. There is no demonstrated memory win. The independently compressed Pyrosome and scene distribution grew from 43,907 to 44,000 bytes. Standalone distribution checks exclude the IDE's opt-in scheduler.

## Reproduce

From `packages/pyrosome`, with Chromium and hardware WebGPU available, run the following commands.

```sh
node bench/shared.mjs
CASES=combined:50000 FRAMES=40 node bench/browser.mjs --stress --aa
CASES=combined:50000 FRAMES=40 node bench/browser.mjs --stress --aa --shared
```

The first command checks all three engines, forces WebGL context and WebGPU device loss in the hosted combined fixture, and verifies recovery, draw counts, submissions, full initial and final hashes and sampled pixel fingerprints from both outputs every frame. For timings, alternate the last two commands. Add `--readback` to both for the separate blocking diagnostic.

Before enabling pooled terrain by default, measure presentation on high-refresh displays and WebKit, especially with differing canvas sizes, scrolling text and active model manipulation. Keep the isolated switch available while checking whether a slow view delays input feedback in another.
