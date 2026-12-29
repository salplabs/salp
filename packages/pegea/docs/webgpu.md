# WebGPU and the DOM

```ts
import { connectGpu, drawWithGpu } from '@salpland/pegea/gpu'

void connectGpu() // While the application starts. Also loads the font, so the editor's CSS has to be there.
const view = new EditorView(parent, model)
const stop = drawWithGpu(view)
```

The IDE draws all files and text comparisons this way, unless the user turns off **GPU rendering**. Expression fields stay with the DOM.

## How the GPU draws

Every row has a slot in a buffer on the GPU, with 8 bytes per character, where it stays until its text changes. So scrolling only sends where the rows are, and typing sends one row. Glyphs come from a texture that the browser's own text renderer fills. No row is in the DOM.

## Where the keyboard is

With both renderers, an invisible field has the keyboard, because a browser styles, lays out and paints an editable row with every key. The editor handles keys by itself, so the field gets the text around the caret only after a pause of 50 ms, or as soon as an IME asks for it. It has the line of the caret or the selection for screen readers.

Touch devices edit the rows themselves, because their selection handles need the text in the DOM.

## When the DOM draws

The DOM renderer has to stay, because `drawWithGpu` leaves some work to it. `EditorView.setSurface` changes between both without losing anything:

- Until the GPU is ready, and after it failed until it is back.
- Without WebGPU: in WebKitGTK, so in our Linux app, without a graphics card, and on pages without HTTPS other than localhost.
- On touch devices.
- For people with a screen reader, who can enable **Screen reader mode** in Settings → Editor before opening a file. It takes precedence over the saved GPU setting. F8 and Shift+F8 announce the selected diagnostic. Folding commands announce changes without speaking on each edit. A page cannot find out about them.
- Single rows with joined letters or text from the right, such as Arabic.

A surface reads fonts and colors when they change: with attributes of the root element, the color scheme, loaded fonts and the scale of the display. After any other change, call `measure()`.
