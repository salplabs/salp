<p>
  <a href="#try-it">
    <img src="images/hero.webp" width="100%" alt="Pegea: Open a gigabyte. Keep typing. A glowing chain of salps rises from a sea of code that reaches to the horizon.">
  </a>
</p>

# Pegea

**The code editor that never makes you wait.**\
Open twelve million lines, jump to the middle and start typing. It feels like an empty file, down to the last color.

[**Try it**](#try-it) ·
[How fast](#faster-than-the-editors-you-know) ·
[How it works](docs/how-it-works.md) ·
[Salp](https://github.com/salpland/salp)

> [!NOTE]
> Pegea is the editor inside Salp and isn't on npm. It's named after _Pegea_, a salp that drifts through warm seas in long, glowing chains.

![A file of 1 GB, open at line 9,300,000 of 12,165,667](images/gigabyte.webp)

_This is one file of 1 GB. The status line shows how long Pegea takes to draw: 0.3 ms._

## Faster than the editors you know

A 120 Hz screen gives an editor 8.3 ms for a frame. **Pegea types a letter in 0.67 ms.** That's less than half of what Monaco needs, the editor in VS Code, whether Monaco draws with WebGPU or the DOM. And it's less than a fifth of CodeMirror.

| Milliseconds, lower is better | **Pegea WebGPU** | Pegea DOM | Monaco WebGPU | Monaco DOM | CodeMirror 6 |
| ----------------------------- | ---------------: | --------: | ------------: | ---------: | -----------: |
| Type a letter                 |         **0.67** |      1.14 |          2.06 |       1.51 |         3.91 |
| Type in a 19 MB file          |         **1.09** |      1.65 |      **1.05** |       1.81 |         7.26 |
| Scroll by a line              |         **0.69** |      0.74 |          1.86 |       0.94 |         0.79 |
| Jump three pages              |         **0.97** |      3.19 |          2.01 |       2.71 |         7.28 |
| Open the first 1 MB file      |          **8.6** |      11.2 |          34.3 |       34.2 |         24.1 |
| Open another 1 MB file        |          **4.0** |       5.5 |          11.8 |       12.1 |          6.6 |
| Open a 19 MB file             |           **11** |        16 |            63 |         65 |           23 |

And there's hardly anything to download: **44 KB** with WebGPU and 37 KB without. CodeMirror takes 112 KB, and Monaco 812 KB with all of its languages.

We measured this on an M1 Mac in Edge. Results vary from run to run, and scrolling is too close to CodeMirror to call. [All the numbers](docs/speed.md) also show where we don't win yet: Monaco with WebGPU types just as fast in a large file and jumps through it a little faster. When both draw with the DOM, Monaco jumps a little faster, too.

## It only works on what you see

<p>
  <img src="images/flow.svg" width="100%" alt="Of a file with 12 million lines, Pegea only works on the rows you see. Typing updates only the row with your cursor, and scrolling reuses the rows that leave the screen. WebGPU draws the rows, or the DOM on phones, Linux and in older browsers.">
</p>

Your screen shows about fifty lines, whether the file has a hundred or twelve million. So those are the ones Pegea works on. When you type, one row goes to your graphics card, and everything else waits for a quiet moment.

Without WebGPU, the DOM draws the same editor. [WebGPU and the DOM](docs/webgpu.md) explains when that happens, and [How Pegea works](docs/how-it-works.md) walks through the parts.

## Small, but all there

- **Edit in many places at once.** Several carets, folding, search, bracket colors, sticky lines and comparisons of two versions.
- **Help while you type.** Completions, errors and hints from a language server, through [`pegea-lsp`](../pegea-lsp). It never sends the whole file twice.
- **Made to be extended.** Put [highlights, hints or whole blocks](docs/decorations.md) between the lines. They move along as the text changes.
- **Nothing else to install.** Pegea has no dependencies.

Two things to know: text that runs from right to left isn't supported yet. And if you use a screen reader, turn off **GPU rendering** in Salp's settings, so it can read more than the current line.

## Try it

See for yourself what a gigabyte feels like. From the root of this repository:

```sh
pnpm install
pnpm -C packages/pegea dev
```

Open <http://localhost:5199>, pick the 1 GB sample and scroll. It works on a phone in the same network, too.

A few lines put an editor on a page of your own in this repository:

```ts
import { EditorDocument, EditorModel, EditorView } from '@salpland/pegea'
import { drawWithGpu } from '@salpland/pegea/gpu'
import { json } from '@salpland/pegea/languages'

const model = new EditorModel(new EditorDocument('{ "hello": "world" }', json))
const view = new EditorView(document.body, model)
drawWithGpu(view) // Leave this out to draw with the DOM.
```

Want to make it even faster? [Speed and limits](docs/speed.md) shows how we measure, and which limits a change has to keep.
