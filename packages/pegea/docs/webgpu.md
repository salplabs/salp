# WebGPU and DOM rendering

```ts
import { connectGpu, drawWithGpu } from '@salplabs/pegea/gpu'

void connectGpu() // At startup. Also loads the font, so the editor's CSS must be present.
const view = new EditorView(parent, model)
const stop = drawWithGpu(view)
```

The IDE renders files and diffs with WebGPU unless **GPU rendering** is turned off. Expression fields use the DOM.

## Rendering

Each row has a slot in a GPU buffer with 8 bytes per character, which is only written when its text changes. Scrolling uploads the row positions, typing uploads one row. Glyphs come from a texture that is filled with the browser's text renderer. There are no DOM rows.

## Keyboard input

Both renderers use a hidden input field, because browsers restyle, lay out and paint an editable row on each key press. The editor handles keys itself. The field receives the text around the caret after a 50 ms pause or when an IME requests it. For screen readers, it contains the line of the caret or the selection.

Touch devices edit the DOM rows directly, because the selection handles need text in the DOM.

## DOM fallback

`EditorView.setSurface` switches renderers without losing state. The DOM is used:

- until the device is ready, and after a device loss until it is restored
- without WebGPU: in WebKitGTK (our Linux app), without a graphics card, and on pages without HTTPS other than localhost
- on touch devices
- in **Screen reader mode** (Settings → Editor), which overrides the GPU setting. F8 and Shift+F8 announce the selected diagnostic, and folding commands announce their changes
- for single rows with ligatures or right-to-left text

The surface rereads fonts and colors when attributes of the root element, the color scheme, loaded fonts or the display scale change. Call `measure()` after other changes.
