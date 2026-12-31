<p>
  <a href="#try-it">
    <img src="images/hero.webp" width="100%" alt="Pegea: Just a fancy text box, really. A glowing chain of salps rises from a sea of code that reaches to the horizon.">
  </a>
</p>

# Pegea

**It draws, colors and edits the text.**\
Files, language servers and everything else come from the app around it, like Salp.

[**Try it**](#try-it) ·
[How fast](#faster-than-the-editors-you-know) ·
[How it works](docs/how-it-works.md) ·
[Performance measurements](docs/performance.md) ·
[Salp](https://github.com/salplabs/salp)

> [!NOTE]
> Pegea is the editor inside Salp and isn't on npm. It's named after _Pegea_, a salp that drifts through warm seas in long, glowing chains.

![A file of 1 GB, open at line 9,300,000 of 12,165,667](images/gigabyte.webp)

_This is one file of 1 GB. The status line shows how long Pegea takes to draw: 0.3 ms._

## Faster than the editors you know

A 120 Hz screen gives an editor 8.3 ms for a frame. **Pegea types a letter in 0.66 ms.** Monaco, the editor in VS Code, needs almost three times as long, and CodeMirror more than four times. Even without WebGPU, Pegea types about twice as fast as Monaco.

| Milliseconds, lower is better | **Pegea WebGPU** | Pegea DOM | Monaco | CodeMirror 6 |
| ----------------------------- | ---------------: | --------: | -----: | -----------: |
| Type a letter                 |         **0.66** |      1.00 |   1.91 |         2.83 |
| Type in a 10 MB file          |         **0.74** |      1.06 |   1.39 |         3.45 |
| Scroll by a line              |             0.52 |  **0.31** |   1.27 |         0.56 |
| Jump three pages              |         **0.63** |      1.60 |   3.56 |         4.64 |
| Open another 1 MB file        |          **1.8** |       2.7 |     26 |           10 |
| Open another 10 MB file       |          **6.8** |       7.2 |     79 |           26 |
| Load the page with 1 MB       |              116 |    **58** |    230 |          100 |

It's also small, and takes little more memory than the file itself:

|                                     | **Pegea WebGPU** | Pegea DOM | Monaco | CodeMirror 6 |
| ----------------------------------- | ---------------: | --------: | -----: | -----------: |
| Download                            |            50 KB | **43 KB** | 609 KB |       101 KB |
| JavaScript memory with a 10 MB file |        **13 MB** | **13 MB** |  77 MB |        31 MB |

All editors had the same features turned on: JSON colors, folding, search, bracket matching, indent guides, several carets and more. We measured on an M1 Mac in Edge. Scrolling with WebGPU is too close to CodeMirror to call. [All the numbers](docs/speed.md) have the details, and the results with only the basics.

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

The browser shapes mixed Arabic, Hebrew and Latin rows, even with WebGPU enabled. At a change in direction two insertion points can share the same screen position. If you use a screen reader, enable **Screen reader mode** in Settings → Editor before opening a file. This keeps visible rows in the DOM.

## Try it

See for yourself what a gigabyte feels like. From the root of this repository:

```sh
pnpm install
pnpm -C packages/pegea dev
```

Open <http://localhost:5199>, pick the 1 GB sample and scroll. It works on a phone in the same network, too.

A few lines put an editor on a page of your own in this repository:

```ts
import { EditorDocument, EditorModel, EditorView } from '@salplabs/pegea'
import { drawWithGpu } from '@salplabs/pegea/gpu'
import { json } from '@salplabs/pegea/languages'

const model = new EditorModel(new EditorDocument('{ "hello": "world" }', json))
const view = new EditorView(document.body, model)
drawWithGpu(view) // Leave this out to draw with the DOM.
```

Want to make it even faster? [Speed and limits](docs/speed.md) shows how we measure, and which limits a change has to keep.

### Define a language

Import `defineLanguage` from `@salplabs/pegea/lexer`. Compile once, then reuse the
language across documents. The editor does not import the builder.

```ts
import { defineLanguage, FUNCTION, PROPERTY } from '@salplabs/pegea/lexer'

const shader = defineLanguage({
  name: 'Shader',
  comments: { line: '//', block: ['/*', '*/'] },
  brackets: '{}[]()',
  types: 'float vec3 vec4',
  keywords: 'uniform void return',
  numbers: true,
  wordRole(text, from, to, before, after) {
    return after === 40 ? FUNCTION : before === 46 ? PROPERTY : 0
  }
})
```

`manifestLanguage(name, data)` validates JSON and rejects callbacks. Only trusted
application code may supply `wordRole` or `triggers`. A trigger is keyed by one
ASCII character, adds runs with `runs.add(from, end, role)` and returns the first
unconsumed UTF-16 offset. It must advance within the line and respect structural
delimiters. See [the examples](src/lexer/examples.ts) and [the data fields](src/lexer/spec.ts).
Use `verifyLanguage(language, [{ source, tokens, brackets }])` from
`@salplabs/pegea/lexer/test` with independent examples. It checks the table, tree,
brackets and token cuts against each other and reports the first disagreement.

The tree composes up to nine states in one integer. Over-budget grammars fail at
definition. Nesting, interpolation and regex literals require a hand-written
`Language`. The low-level kit exports word scanners, roles, run readers,
`TokenRuns`, `BracketList`, types and `withContext`. Table storage and shared
scratch state remain internal. At a cut, supply the document and line part to
`tokenize` as the view does. Structural state is exact. Word and key lookaround
extends 256 UTF-16 units on each side so one enormous line cannot stall scrolling.
Longer unresolved context can use the general name or string color.

Run `node bench/geometry.mjs` for the phone-width mixed-script checks and
`node bench/lexer.mjs [--dom] [--molang] [--rounds=5]` to alternate fresh browsers
between hand-written and compiled lexers. The latter prints individual samples,
including probe-adjusted times, retained heap and heap after closing.
It also checks the state at the end of a 50,000-line script after inserting a
comment opener at the start. The 95th percentile of 101 edits must stay under
or at 1 ms. For the standard suite, `node bench/browser.mjs --samples` prints
each browser's load, raw and probe-adjusted results, including the distribution
of 300 scroll frames. Pass `--dom` to test without WebGPU.

## Extensions

An `Extension` is a function from an editor view to a cleanup function. Use the
returned function to detach early. Switching documents and disposing the view
also detach the extension. Install the next document's features before its first
flush. Import only the entries the host uses.

```ts
import { guides } from '@salplabs/pegea/extensions/guides'
import { stickyLines } from '@salplabs/pegea/extensions/stickyLines'
view.use(guides) // indentation guides and the whitespace option
const remove = view.use(stickyLines(3))
remove()
```

Search, selectionMatches and directives have separate entries. Git markers use
`@salplabs/pegea/extensions/git`. The comparison view loads from
`@salplabs/pegea/extensions/diff` only when requested.

## Token faces

Use CSS variables such as `--salp-code-keyword-weight: bold` and
`--salp-code-keyword-style: italic` on the editor. Supported weights are normal,
bold and 700. Types use bold and comments use italic by default. Call
`view.measure()` when changing the editor theme directly. Styled glyphs share the
regular atlas texture and baseline. Only rows with styled runs need DOM spans.

### Document overview

Use `view.use(overview())` from `@salplabs/pegea/extensions/overview` for a clickable
ruler. Git, matches and diagnostics have independent lanes. Pass the
`@salplabs/pegea/extensions/minimap` module to `overview` to add the draggable token
map. The ruler tracks the whole document, the adjacent map tracks a window around
the slider. Both follow folds, wrapping and block heights. Use a dedicated parent
for the view. In the IDE, enable Minimap in Editor settings on a wide desktop.
Narrow panes, touch and screen reader mode keep the space for code. Use Find,
Go to Problem and Previous/Next Change without the map.

### Editing commands

On desktop press Mod+K then Left/Right to move by a part of an identifier, or use
Mod+Alt+Shift+Left/Right to select one. Mod+Alt+Backspace/Delete removes one part.
Mod is Command on Mac and Control elsewhere. For a rectangle, press Mod+K then
Shift and an arrow. Mod+K followed by J joins lines, A/R sorts ascending/descending, T trims trailing
spaces and tabs, and U/L changes case. The IDE also offers these transformations
in the editor menu. Rebind shortcuts in Settings.

Paste at an indented blank prefix to rebase a multiline fragment. Whole lines
copied without a selection still paste above the caret. In Replace, Preserve case
adapts the replacement to upper, lower or initial capitals after expanding groups.

Use the mouse or pen to drag selected text, including multiple selections.
Hold Option on Mac or Control elsewhere to copy. Escape cancels. Dragging from
a read-only pane always copies, and dropping inside the original selection does
nothing. Moving within a file is one undo step. Between files each document
owns its undo step. On touch, use the native selection handles and Cut, Copy
or Paste. File drops continue to belong to the host.

### Language features

With the Salp language server, Alt+Shift+Right expands the selection and
Alt+Shift+Left restores the previous one. The editor menu has both commands.
The folding gutter combines local folds with ranges from the server. Resting
the caret highlights nearby occurrences. The star in the gutter and the Quick
fix button in the hover appear after a positive response. Mod+. asks for
actions at any time.

Linked editing mirrors a temporary Molang name within one expression. Wait
for the matching names to highlight before typing. Escape exits, as do
composition, a second cursor or an unrelated edit. Turn off Linked editing
in Editor settings to always edit one occurrence. Names with different
capitalization, redirects and ambiguous expressions stay independent.
Snippet choices use a list or Alt+Up/Down. Filename variables come from the
document URI.

CodeLens is off by default. Enable it in Editor settings to see how many other
files in the project connect to each definition. Select the count above the line
or in its context menu to choose a file. An entity's connections include matching
spawn rules and client entities. Each file appears once. If no connections are
known, the editor leaves the line alone. Use **Find References** for individual
occurrences. Names assembled at runtime can be missed.

### Comparing versions

The comparison constructor accepts strings for read-only review. Pass a live
`EditorDocument` as the new version to edit it with its own history. Calling
`update` on a shared comparison never writes the supplied snapshot into it.
Use `sideBySide(true)` to compare in two synchronized panes. The original is
always read-only. The IDE switches back to unified below 760 CSS pixels.

In a Git working tree comparison choose **Edit working tree**. This pins the
source document so edits survive closing the comparison. Save the file from
the comparison or the source tab. Patch selection uses the Git patch on disk,
so save before selecting new edits. Staged snapshots, conflicts and agent
reviews retain their review workflows.

### Suggestions and definition peek

The demo's **Suggest** button supplies a sample string. Tab accepts the rest,
Alt+Right accepts a word, Escape dismisses it. Touch clients can call the same
actions. The host can announce the current suggestion through its accessible
status area and must report completion or snippet activity through `blocked`.
No provider runs in the IDE.

The IDE loads **Peek** on demand for Go to Definition (F12 or a modifier click).
It opens with the first target. When there are several, F12 and Shift+F12 or the
buttons in its header go through them. **Open in tab** opens a persistent text
view, beside the source for same-file results. Read-only targets remain previews.
The demo uses the same bounded, colored preview for **Peek at line**. Click or press Enter to edit,
Escape to return. Editing follows the parent renderer, with separate drawing
targets and a shared GPU device and glyph atlas. A host must provide an
abortable acquisition function that returns null for read-only previews or a
lease on the canonical document. Use the same resource for every view and
keep its language-server subscription alive. Implement `retainUnsaved` by
pinning the source in the workspace before releasing the peek's reference.
The host owns saving and the close guard. Always close the peek when removing
its containing block or switching documents. Never copy a preview back to disk.

Run `node bench/extensions.mjs` to check a seven-line preview with its 1 MiB
file already open. It times preview, activation and editing with both views
drawing, checks renderer inheritance and scroll position, then checks live
nodes, listeners and heap after closing. Run `node bench/geometry.mjs` for the
two-way split scroll, minimap repaint and exact-fit regressions.

Use `node bench/browser.mjs --mode=many` for 10,000 synthetic CodeLens rows,
or `--mode=lens` for 80. Other modes are `marks`, `map`, `sticky`, `search`,
`git` and `full`. Full combines all drawing modes with 80 lenses, drag, selection
matches and directives. The baseline uses the editor with guides. Each mode
uses the same limits and checks that typing actually inserts every character.
