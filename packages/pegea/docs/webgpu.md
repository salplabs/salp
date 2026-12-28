# WebGPU and the page

```ts
import { connectGpu, drawWithGpu } from '@salpland/pegea/gpu'

void connectGpu() // While the application starts, so the first editor does not wait.
const view = new EditorView(parent, model)
const stop = drawWithGpu(view)
```

The IDE draws all files and text comparisons this way, unless the user turns off **GPU rendering**. Expression fields stay with the page.

## How the GPU draws

Every row has a slot in a buffer on the GPU, with 8 bytes per character, where it stays until its text changes. So scrolling only sends where the rows are, and typing sends one row. Glyphs come from a texture that the browser's own text renderer fills. No row is in the page. An invisible field has the keyboard instead, because a browser styles, lays out and paints an editable row with every key. The editor handles keys by itself, so the field gets the text around the caret only after a pause of 50 ms, or as soon as an IME asks for it.

## When the page draws

The page renderer has to stay, because `drawWithGpu` leaves some work to it. `EditorView.setSurface` changes between both without losing anything:

- Until the GPU is ready, and after it failed until it is back.
- Without WebGPU: in WebKitGTK, so in our Linux app, without a graphics card, and on pages without HTTPS other than localhost.
- On touch devices, because their selection handles need the text in the page.
- Single rows with joined letters or text from the right, such as Arabic.
- Screen readers only get the line of the caret or the selection, so their users have to turn the GPU off. A page cannot find out about them.

A surface reads fonts and colors when they change: with attributes of the root element, the color scheme, loaded fonts and the scale of the display. After any other change, call `measure()`.
