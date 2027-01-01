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

- The last large text stays reachable through a weak reference, so opening it again with the same content is almost free. Handing over an existing `Text` is cheapest.
- Glyph textures and row buffers on the graphics card start small and grow with what is on the screen.

## Commands and search

- `@salplabs/pegea/commands` has all editing commands. The root export only has those that small fields need. Import it statically next to the key handler, so the first shortcut doesn't wait for a download.
- Search remembers the selection from when it opens. `query.inSelection` looks for matches inside it, and the ranges follow edits.
- `await search.replaceAll()` returns the count. Large jobs pause between batches, and return zero when an edit, another search or another document cancels them.
- A tab saves its folds as pairs of line and hidden count. Restore children before their parents, on the same text.

## Narrow screens

- Wrapping, moving the caret and hit testing share the same break positions.
- Rows with text in both directions use the browser's text ranges for the caret and selections.
- On touch screens, files can scroll past the last line, so a software keyboard doesn't cover it.

## Tried and dropped

- **Following each lexer state on its own** was several times slower when comments overlap, and on one long line. The lexer skips bytes that no possible state cares about instead.
- **Custom highlights for colors:** see above, browsers go through all ranges again.
