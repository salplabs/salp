# GPU

The WebGPU device shared by all engines on a page, such as the code editor and the flow editor.

- `connectGpu()` creates the device or returns the existing one. It resolves to null without WebGPU or with a software adapter.
- `takeScreen()` and `returnScreen()` lend out canvases. A returned canvas is reused, because a new one starts empty.

Engines own their GPU programs and release them when `device.lost` resolves. Listen to it once per device instead of once per view, because the device keeps every listener and what it references in memory.
