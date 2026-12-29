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
