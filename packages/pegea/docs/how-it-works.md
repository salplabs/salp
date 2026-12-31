# How Pegea works

The one rule behind all of it: **work per keystroke and per frame never grows with the file.** It may grow with the number of visible lines, and with the logarithm of the file size. Anything that needs the whole file runs in the background, in parts.

| Part        | Where                    | What it does                                                                                                                                             |
| ----------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Text        | `src/text`               | An immutable balanced tree of chunks. All edits of a change happen in one walk that copies only the paths to their leaves                                |
| Lexer state | `src/text/flow.ts`       | Every tree node knows how its text changes the lexer state, packed in one integer. So the color of any line is known without reading the lines before it |
| Model       | `src/model`              | Selections, changes and undo, without a page. Undo shares text with the document                                                                         |
| Brackets    | `src/text/brackets.ts`   | Every tree node knows how its brackets change the depth, so pairs, colors and folds are found without a parser. Only read as far as needed               |
| Marks       | `src/marks`              | Ranges that move with the text, millions if needed. An edit touches only those next to it                                                                |
| Line layout | `src/layout`             | Heights of wrapped, folded and separated lines. All other lines are arithmetic                                                                           |
| Rows        | `src/view/rows.ts`       | Renders visible rows and reuses their elements. A wrapped line has several                                                                               |
| Painter     | `src/view/painter.ts`    | Writes a row as one text and colors it with a gradient                                                                                                   |
| Scrolling   | `src/view/scrollAxis.ts` | Native scrolling, also for documents larger than the largest element a browser can show                                                                  |
| Input       | `src/view/input.ts`      | Turns events into edits. What an IME writes into the field, or on touch devices into a row, is read back                                                 |
| Input field | `src/view/inputField.ts` | Has the keyboard except on touch devices, with the text around the caret for IMEs, screen readers and menus                                              |
| Surface     | `src/view/surface.ts`    | Optional. Draws everything visible in place of the DOM; `src/gpu` does this with WebGPU                                                                  |

## Good to know

- While the DOM renderer scrolls, rows are added twenty at a time, and nothing is written in between.
- The colors of brackets, the lines that stick to the top and the guide of the current block depend on everything above them. After a jump in a file of more than 2 MB, they can follow a moment later. Whatever searches brackets while drawing asks `view.knowsBrackets` first.
- After a jump, only the rows on the screen are drawn. Those around them follow once nothing moves.
- A row in the DOM is a single text, and a gradient that only shows through its letters has the colors. Rows with tabs, labels or characters of other widths use spans, and so do all rows on touch devices. Custom highlights are no alternative: with those, browsers go through all highlighted ranges again when one changes, and Chromium works out highlight styles for every element.
- Questions about brackets and lexer states inside a chunk use `src/text/reading.ts`, which remembers what each block of 512 characters adds up to. Leaves cut from a chunk share it.
- Code that runs per keystroke or frame avoids allocations: it reuses rows, buffers and the window object, and keeps numbers in typed arrays. Measure with Chromium's allocation profiler before and after you change it.
- Touch devices keep the browser's own caret, selection handles and magnifier.

## Keyboard commands

Import `editorCommands` from `@salplabs/pegea/commands` when binding application shortcuts
for comments, line operations or multiple selections. Import it statically with the key handler.
The root export contains the basic commands used by editing fields. Both use the same
`runCommand` read-only check.

Search captures nonempty selection ranges at opening. Set `query.inSelection` to search
only fully contained matches. The ranges follow edits even as navigation selects matches.
Close and reopen search to capture another selection. Replace all is one undo step.
Use `await search.replaceAll()` for the count. Small edits return it immediately.
Larger jobs yield between batches and return zero if another edit, a change of search,
a switch of documents or a change to read-only cancels the job.

In Salp use Ctrl+Enter (Command+Enter on macOS) for a line below and add Shift for
a line above. Ctrl+D selects the next occurrence. Ctrl+K then Ctrl+D skips the active
one. The editor menu offers the same commands without a keyboard.

A tab saves nested folds as pairs of line number and hidden count. Restore children
before their parents on the same text. Changing the text while the tab is away discards
the snapshot. Wrap heights and block measurements belong to the current view.

## Narrow screens

Continuation rows keep up to a third of the available columns as indentation.
Wrapping, movement and hit testing use the same break positions. A long line with
fixed-size segments can move a boundary one UTF-16 unit to keep a surrogate pair
together. Mixed-direction rows use the browser's text ranges for caret positions
and selection rectangles. Run `node bench/geometry.mjs` from this package to check
both renderers at 390 px.

On touch screens, file views allow extra scroll space past the last line to keep
it above a software keyboard. Desktop files and short input fields stop at the
end of the content.
