# JSON form

**The form behind Salp's Visual Editor**, the cards of the flow editor, and the values in Particle Studio and texture sets.

The browser benchmark opens about 26,000 rows. At 120 Hz a frame has 8.33 ms for all work, including rendering. The form keeps the visible rows and three more on each side in the DOM.

## Use it

```ts
import { FormDocument } from '@salpland/editor-json-form'
import { FormView } from '@salpland/editor-json-form/view'

const form = new FormDocument(document, {}) // An `EditorDocument` of Pegea
const view = new FormView(form, {})
parent.append(view.element)
view.setLayout(isTouch, isPhone)
```

The form edits the text of that document, so it shares undo and redo with every other view of it. It works without schemas. `form.wanted(first, last)` says which groups on the screen could use one, and `form.setModels()` takes them. For a list, that is the schema of its items. Everything that needs an IDE, such as code fields, menus and shortcuts, comes from the host (`FormHost`).

## How it works

- **The file is numbers in arrays.** The `Tape` of `@salpland/json-source` has one entry per value: its kind, where it starts, how long it is and how many entries are inside. An edit reads only the entries it touches again, and several edits at once are followed together. The document has one tape for all forms, graphs and previews that show it. What a form knows about an entry is in a column of its own (`Tags`).
- **Rows are numbers too.** `Rows` says which entry each row shows and how deep it is. Values are cut out of the text when a row is drawn, and only then.
- **A change lists one group again,** not the file. Opening, sorting or adding to one moves the rows after it as they are.
- **What only depends on the schema is found out once** per kind of group, however many groups of that kind a file has.
- **All rows are equally high,** so the row at a position is a division. Elements that scroll out of one end come back in at the other.
- **There is one input.** It moves to the value that is being edited.
- **Edits are as small as possible.** Comments and layout around them stay as they are.
- **Entries that move keep their place.** What is open, selected or being edited belongs to an id that follows its value through edits.

| File              | What it does                                               |
| ----------------- | ---------------------------------------------------------- |
| `formDocument.ts` | The rows of a file, and everything that can change them    |
| `rows.ts`         | Which entry each row shows, and how deep it is             |
| `textSearch.ts`   | Finds text in the file, and replaces it in strings         |
| `shapes.ts`       | What all groups of the same kind have in common            |
| `formSchema.ts`   | What the language server says about a group, as a schema   |
| `control.ts`      | Which control a value gets                                 |
| `view/`           | Rows, the input, lists to pick from, gestures and commands |

## Comment rendering

Pass `{ comments: true }` to a standalone form. The parser records sorted, disjoint comment ranges during its normal scan. Each range uses two 32-bit columns with trailing and multiline flags in the length. A shared suffix offset moves later comments during local typing. Moving the edit point materializes only the intervening offsets. Structural edits splice the affected ranges and can move the suffix. This avoids a third column, per-comment objects and a lookup table between rows and ranges.

The row builder merges ranges in source order and skips closed subtrees. Each block line uses a fixed-height row. Desktop trailing line comments reuse a named field's detail slot. The view reads at most 512 characters per visible line and opens the complete body in the shared editor on click. Setting filters omit comments. Embedded forms leave them out.

Use **Comment out** or Ctrl/Cmd+/ on one authored object property. **Restore** validates a single property on demand. A quoted line comment also gets its own row after another member. The command wraps the original key, value and following comma, leaving a legal JSONC trailing comma when disabling the last member. Embedded block terminators split the wrapper into adjacent comments. Restore joins these fragments and checks the current neighbours and schema before committing one edit. Use Source for ambiguous groups of properties.

The browser benchmark opens the file with everything in it unfolded. "Open" is one frame, from the text to the first painted rows. "Schemas" is the frame in which the first answer about the visible groups arrives. Creating the file, the list of open groups and the first use of a font in the page are not part of either.

## Cache audit

- **Removed** — the lowercased document, lowercase labels, filtered suggestion arrays, sorted open pointers, the last shape, per-shape member and position caches, the global property conversion cache and the validation regex map. Each lazy property owns its normalized schema.
- **Search** — the row filter and the search for strings to replace go through Pegea pieces with the same code (`textSearch.ts`). The search for strings keeps the first and last place in each value. A replacement is one change per value, however often the text is in it, and values that have it once share the new text. Only strings with an escape are decoded. Only possible cross-piece matches need a short joined slice. Queries longer than 1,024 code units use a contiguous scan to bound overlap work. Open pointers are emitted in tape order on save.
- **Schema identity** — a schema stays with the shape that the language server named, so all files get the same object and it goes when the shape is forgotten (`requestJsonEditorViews`). In a form, every group holds on to its `Kind`, which says what the server said and goes with the last group. New groups find theirs by looking at all kinds, of which there are only a few. A `Shape` leads to the shapes of its members and items, so listing takes no lookup by schema. A list puts together what the server and the group around it say when it is listed, and again only if either of them changes. The names of members are the tape's numbers, sorted for a binary search. The tape has one scratch column by name, which says which members the group at hand has. Display labels are shared by interned key.
- **Diagnostics** — schema and diagnostic results delivered together trigger one row pass. Diagnostics at unchanged positions update their contents without rebuilding the list. A forward cursor merges sorted problems into rows.
- **Shared text** — Pegea’s weak reference to the most recent large text helps reopen similar files. It can hide full tree construction on cold loads.
- **View state** — pooled rows retain the last drawn values to skip DOM writes. Scroll offsets, selection, schema versions and the comment ranges are live document or view state. No comment text is cached outside the visible row pool.

## Check the speed

```sh
pnpm test
node bench/browser.mjs # In a browser without a window, against bench/limits.json
node bench/browser.mjs --cpu=1 --comments # 2,880 standalone and 2,880 trailing comments
node bench/browser.mjs --cpu=6 --profile=search # As slow as a phone, and where the time goes
```
