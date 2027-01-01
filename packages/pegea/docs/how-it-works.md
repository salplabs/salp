# How Pegea works

Work per key press and per frame is bounded by the number of visible lines and the logarithm of the file size. Anything that needs the whole file runs in the background in slices.

| Part        | Path                     | Design                                                                                                                                                |
| ----------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Text        | `src/text`               | Immutable balanced tree of chunks. A change is applied in one traversal that copies only the affected paths                                           |
| Lexer state | `src/text/flow.ts`       | Each tree node stores the lexer state transition of its text, packed into an integer. Any line can be highlighted without reading the lines before it |
| Brackets    | `src/text/brackets.ts`   | Each tree node stores the change in bracket depth, which provides pairs, colors and folds without a parser. Evaluated lazily                          |
| Model       | `src/model`              | Selections, changes and undo, independent of the DOM. Undo shares text with the document                                                              |
| Marks       | `src/marks`              | Ranges that move with the text. An edit only touches adjacent ones                                                                                    |
| Line layout | `src/layout`             | Heights of wrapped, folded and separated lines. The position of all other lines is computed                                                           |
| Rows        | `src/view/rows.ts`       | Renders visible rows and reuses their elements. A wrapped line has several rows                                                                       |
| Painter     | `src/view/painter.ts`    | Writes a row as a single text node, colored by a gradient                                                                                             |
| Scrolling   | `src/view/scrollAxis.ts` | Native scrolling, including documents taller than the maximum element size                                                                            |
| Input       | `src/view/input.ts`      | Turns events into edits. Reads IME input back from the input field, or from the row on touch devices                                                  |
| Input field | `src/view/inputField.ts` | Hidden field with the keyboard focus and the text around the caret for IMEs, screen readers and menus. Not used on touch devices                      |
| Surface     | `src/view/surface.ts`    | Optional renderer that replaces the DOM rows. `src/gpu` implements it with WebGPU                                                                     |

## Implementation notes

- While scrolling, the DOM renderer adds rows in groups of twenty and writes nothing in between. After a jump, it draws the visible rows first and the surrounding ones when scrolling stops.
- Bracket colors, sticky lines and the guide of the current block depend on all text above them. In files over 2 MB they can appear slightly later after a jump. Code that searches brackets while drawing must check `view.knowsBrackets`.
- A DOM row is a single text node whose colors come from a gradient clipped to the text. Rows with tabs, labels or characters of other widths use spans, as do all rows on touch devices. Custom highlights are slower: a change makes the browser process all highlighted ranges again, and Chromium computes highlight styles for every element.
- `src/text/reading.ts` caches the bracket and lexer state of each block of 512 characters. Leaves cut from the same chunk share this data.
- Code that runs per key press or frame reuses rows, buffers and the window object and stores numbers in typed arrays. Check changes with Chromium's allocation profiler.
- Touch devices use the browser's caret, selection handles and magnifier.
- A weak reference keeps the last large text, so reopening the same content is fast. Passing an existing `Text` avoids the comparison.
- Glyph textures and row buffers start small and grow with the visible content.

## Commands and search

- `@salplabs/pegea/commands` contains all editing commands, the root export only those for small fields. Import it statically next to the key handler so that the first shortcut doesn't wait for a download.
- Search stores the selection at the time it opens. `query.inSelection` restricts matches to it, and the ranges follow edits.
- `await search.replaceAll()` returns the number of replacements. Large jobs yield between batches and return zero if an edit, another search or a document switch cancels them.
- Tabs store folds as pairs of line and hidden line count. Restore inner folds before outer ones, on the same text.

## Small screens and mixed text directions

- Wrapping, caret movement and hit testing share the same break positions.
- Rows with mixed text directions use DOM ranges for the caret and selections.
- On touch screens, files can scroll past the last line to keep it visible above the software keyboard.

## Rejected approaches

- Tracking each lexer state separately was several times slower with overlapping comments and on very long lines. The lexer skips bytes that are irrelevant to all possible states instead.
