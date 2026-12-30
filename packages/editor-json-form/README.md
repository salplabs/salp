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

The form edits the text of that document, so it shares undo and redo with every other view of it. It works without schemas. `form.wanted(first, last)` says which groups on the screen could use one, and `form.setModels()` takes them. Everything that needs an IDE, such as code fields, menus and shortcuts, comes from the host (`FormHost`).

## How it works

- **The file is numbers in arrays.** The `Tape` of `@salpland/json-source` has one entry per value: its kind, where it starts, how long it is and how many entries are inside. An edit reads only the entries it touches again, and several edits at once are followed together.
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
| `shapes.ts`       | What all groups with the same schema have in common        |
| `issuePlaces.ts`  | The rows that problems belong to                           |
| `formSchema.ts`   | What the language server says about a group, as a schema   |
| `control.ts`      | Which control a value gets                                 |
| `view/`           | Rows, the input, lists to pick from, gestures and commands |

## Comment rendering

Pass `{ comments: true }` to a standalone form. The parser records sorted, disjoint comment ranges during its normal scan. Each range uses two 32-bit columns with trailing and multiline flags in the length. A shared suffix offset moves later comments during local typing. Moving the edit point materializes only the intervening offsets. Structural edits splice the affected ranges and can move the suffix. This avoids a third column, per-comment objects and a lookup table between rows and ranges.

The row builder merges ranges in source order and skips closed subtrees. Each block line uses a fixed-height row. Desktop trailing line comments reuse a named field's detail slot. The view reads at most 512 characters per visible line and opens the complete body in the shared editor on click. Setting filters omit comments. Embedded forms do not request the index.

Use **Comment out** or Ctrl/Cmd+/ on one authored object property. **Restore** validates a single property on demand. A quoted line comment also gets its own row after another member. The command wraps the original key, value and following comma, leaving a legal JSONC trailing comma when disabling the last member. Embedded block terminators split the wrapper into adjacent comments. Restore joins these fragments and checks the current neighbours and schema before committing one edit. Use Source for ambiguous groups of properties.

## Progressive opening

Standalone panes starting at the top use `progressive: true`. For large trees the model parses the full tape, then lists roughly the first 96 rows. The view resumes interrupted groups on subsequent frames. It checks a 3 ms budget after each 4,096-row batch. A long comment or group can exceed that target. The scrollbar grows as rows arrive. End finishes the list immediately. A structural edit, schema relist or filter change supersedes pending work. Saved scroll positions, active selections and paged forms use the synchronous path.

The browser benchmark still waits for the full listing, schema answers and diagnostics. Opening rows report the busiest frame, the time to populate the first DOM rows and elapsed time to complete the opening draw. These measurements include fixture generation. The first DOM update precedes browser paint.

## Cache audit

- **Removed** — the lowercased document, lowercase labels, filtered suggestion arrays, sorted open pointers, the last shape, per-shape member and position caches, the global property conversion cache and the validation regex map. Each lazy property owns its normalized schema.
- **Search** — the current query scans Pegea pieces with an escaped literal pattern. Only possible cross-piece matches need a short joined slice. Queries longer than 1,024 code units use a contiguous scan to bound overlap work. Open pointers are emitted in tape order on save.
- **Schema identity** — `propertyLists`, `modelSchemas`, `itemSchemas` and the IDE list wrappers share immutable schema objects. Keeping their identity lets the form skip unchanged responses. `propertyNames` is the shared name-to-position index. `Shapes` keeps required and suggested positions and a scratch column for presence checks. Display labels are shared by interned key.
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
