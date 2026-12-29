# GPU

The one connection to the graphics card that everything on a page shares. The code editor and the flow editor both draw with it, so opening one after the other doesn't start the GPU twice.

- `connectGpu()` connects, or returns the connection there is. It resolves to null without WebGPU or with one that runs on the processor.
- `takeScreen()` and `returnScreen()` hand out canvases. The last one that was closed is used again, because a new one starts empty.

An engine keeps its own programs, and lets them go when `device.lost` resolves. Listen to that **once per connection, not once per view**: the connection holds on to every listener, and with it to everything the listener knows.

## Sharing a display frame

The IDE calls `shareFrames()` once before opening views. Standalone clients can do the same, or keep the native clock and immediate submissions. Each engine still owns its state, animations, surfaces and invalidation rules.

- Request and cancel display work through `clock`. Repeated invalidations of one view use its pending handle. One native callback drains the requested views with a common timestamp. Work requested during that callback waits for the next display frame. An idle page has no pending callback.
- Within that callback, `batch?.add(queue, command, owner)` groups independent WebGPU display passes in order. With no batch, submit immediately. A different GPU queue starts another group.
- Call `batch?.flush(owner)` **before** overwriting or releasing a previous draw's resources, changing its canvas size or reading the result. Shared resource replacement needs an unconditional flush. Queue writes take effect before any commands still waiting to be submitted. Synchronous Pyrosome redraws finish with `finishFrame?.()`.
- A thrown callback is reported independently. A GPU validation failure can still invalidate a whole submission. Keep captures, dependent passes and unrelated queue work immediate.

See the [shared rendering experiment](../../docs/shared-rendering.md) for mode switches, limitations and measurements.

## Scheduling work

Pass a lane as the second argument to `clock.requestAnimationFrame`. The host runs input work (`-1`), ordinary display work (`0`), then background work (`1`). Callbacks within a lane retain registration order. Cancellation works across lanes and a callback can request the next frame. The browser ignores the extra argument when the host is off.

Use `framePlan(dependencies, draw, background)` when several changes feed the same render. Entry _i_ is a mask of the stages that depend on bit _i_. A plan compiles the transitive dependencies once, supports 32 bits and coalesces requests. For example, with `[2, 4]`, requesting bit 1 runs work 7 and requesting bit 2 runs work 6. Call `rest()` to discard pending work or `dispose()` to retire the plan.

Background plans use their measured CPU cost, the remaining time in an 8.33 ms frame with 2 ms reserved for the browser, and a sampled queue completion signal. They can defer three times. The fourth frame runs with every pending bit. No callback waits for the GPU. A plan must stop requesting work when its view leaves the screen.

Use `batch?.retain(owner)` when replaying a bundle in another surface's pass. This lets a subsequent `batch?.flush(owner)` protect the bundle's resources even on frames that skip compute.
