# GPU

The one connection to the graphics card that everything on a page shares. The code editor and the flow editor both draw with it, so opening one after the other doesn't start the GPU twice.

- `connectGpu()` connects, or returns the connection there is. It resolves to null without WebGPU or with one that runs on the processor.
- `takeScreen()` and `returnScreen()` hand out canvases. The last one that was closed is used again, because a new one starts empty.

An engine keeps its own programs, and lets them go when `device.lost` resolves. Listen to that **once per connection, not once per view**: the connection holds on to every listener, and with it to everything the listener knows.
