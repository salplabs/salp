<p>
  <a href="#try-it">
    <img src="images/hero.webp" width="100%" alt="Pegea: Open a gigabyte. Keep typing. Salp's own code editor, with no dependencies. A file with 12 million lines is open at line 9,300,000.">
  </a>
</p>

# Pegea

Open a file with twelve million lines, jump to the middle and start typing. It feels like an empty one.\
**Tiny, drawn by your graphics card, and made for Salp.**

[**Try it**](#try-it) ·
[How fast](#how-fast-is-it) ·
[How it works](docs/how-it-works.md) ·
[Salp](https://github.com/salpland/salp)

> [!NOTE]
> Pegea is the editor inside Salp and isn't on npm. It's named after _Pegea_, a salp that drifts through warm seas in long chains.

![A file of 1 GB, open at line 9,300,000 of 12,165,667](images/gigabyte.webp)

## Why another editor?

Add-on projects have big files, and an editor should never make you wait for them. We used CodeMirror before, and it's a great editor. But we wanted every key to show up in the very next frame, even on a 120 Hz screen and even in a file that's far too big.

So Pegea has one rule: **a bigger file never makes typing or scrolling slower.** It only works on the lines you can see, and leaves everything else for a quiet moment.

<p>
  <img src="images/flow.svg" width="100%" alt="Keys and touch, a file and a language server go into Pegea. A text tree, a model and a view turn them into rows. WebGPU or the page draws the rows, and your app gets every change.">
</p>

[How Pegea works](docs/how-it-works.md) walks through the parts.

## How fast is it?

At 120 Hz, a frame lasts 8.3 ms. This is how much of it each editor needs:

| Milliseconds, lower is better | **Pegea** | CodeMirror 6 | Monaco |
| ----------------------------- | --------: | -----------: | -----: |
| Type a character              |  **0.68** |         2.99 |   1.56 |
| Type in a 19 MB file          |  **0.90** |         5.51 |   1.79 |
| Scroll by a line              |  **0.45** |         0.59 |   0.86 |
| Jump three pages              |  **0.85** |         5.54 |   2.58 |
| Open a 1 MB file              |   **3.1** |          5.1 |   11.6 |
| Open a 19 MB file             |     **9** |           17 |     63 |

It's small, too: 42 KB to download, where CodeMirror takes 112 KB and Monaco, with all of its languages, 813 KB.

We measured this on an M1 Mac in Edge, and results vary from run to run. Scrolling is too close to CodeMirror to call. [All the numbers](docs/speed.md) include Monaco with WebGPU, which jumps through huge files a little faster than we do, and Pegea without it.

## Try it

From the root of this repository:

```sh
pnpm install
pnpm -C packages/pegea dev
```

Open <http://localhost:5199>, pick the 1 GB sample and scroll. You can open it on a phone in the same network as well.

To put an editor on a page of your own in this repository:

```ts
import { EditorDocument, EditorModel, EditorView, json } from '@salpland/pegea'
import { drawWithGpu } from '@salpland/pegea/gpu'

const model = new EditorModel(new EditorDocument('{ "hello": "world" }', json))
const view = new EditorView(document.body, model)
drawWithGpu(view) // Leave this out to draw with the page.
```

## What's in it

- **Everything you expect from an editor.** Several carets, folding, search, bracket colors, sticky lines and comparisons of two versions.
- **Help while you type.** Completions, errors and hints come from a language server, through [`packages/lsp-client`](../lsp-client).
- **Room for your own ideas.** [Add highlights, hints or whole blocks](docs/decorations.md) between the lines. They move along as the text changes.
- **A way out without WebGPU.** On phones and on Linux, [the page draws the text](docs/webgpu.md) instead. You'll hardly notice.

## What's missing

- Text that runs from right to left.
- Tests on real phones, on Linux and with screen readers. If you use one, turn off **GPU rendering** in Salp's settings for now.

Want to change something? [Speed and limits](docs/speed.md) shows how to test and measure your change.
