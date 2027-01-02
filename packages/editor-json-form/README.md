# JSON form

The form of the Visual Editor, which is also used in the flow editor, Particle Studio and texture sets. Rows are virtualized.

## Usage

```ts
import { FormDocument } from '@salplabs/editor-json-form'
import { FormView } from '@salplabs/editor-json-form/view'

const form = new FormDocument(document, {}) // An `EditorDocument` of Pegea
const view = new FormView(form, {})
parent.append(view.element)
view.setLayout(isTouch, isPhone)
```

The form edits the text of the document and shares undo and redo with its other views. Schemas are optional. `form.wanted(first, last)` returns the visible groups that need one, and `form.setModels()` sets them. For a list, that is the schema of its items. The host (`FormHost`) provides code fields, menus and shortcuts.

## Design

- The `Tape` of `@salplabs/json-source` stores the document as arrays with one entry per value: kind, start, length and number of descendants. An edit rereads only the affected entries. All forms, graphs and previews of a document share one tape. Form-specific data is in separate columns (`Tags`).
- `Rows` stores the entry and depth of each row. Values are read from the text when a row is rendered.
- A change lists only its own group again. The rows after it are moved.
- Data that depends only on the schema is computed once per kind of group.
- All rows have the same height. Row elements are reused while scrolling.
- There is one input element, which moves to the edited value.
- Edits are minimal and preserve comments and formatting.
- `Tags.follow` releases IDs of deleted values and updates the positions of surviving IDs. Selection, expansion and editing use these IDs.
- Each problem keeps its ID, current entry, original JSON pointer and diagnostic together. The form orders problems by entry for row lookup.
- While filtering, `FormMatches` counts text and label matches together with schema suggestions. A new schema can change the suggestions without another text scan.

| File               | Contents                                                 |
| ------------------ | -------------------------------------------------------- |
| `formDocument.ts`  | The rows of a document and all changes to them           |
| `formTree.ts`      | Form root, page restoration and initial expansion        |
| `formEntries.ts`   | Handles, selection, open groups and schema requests      |
| `rows.ts`          | The entry and depth of each row                          |
| `textSearch.ts`    | Row filtering, schema suggestions and string replacement |
| `shapes.ts`        | Data shared by groups of the same kind                   |
| `formSchema.ts`    | Converts editor models of the language server to schemas |
| `control.ts`       | Selects the control for a value                          |
| `view/`            | Rows, input, pickers and gestures                        |
| `view/commands.ts` | Row commands and their default shortcuts                 |

Lifetimes: the shape named by the language server owns its schema, which all files share. Each group references its `Kind`, which is freed with the last group of that kind. Rows compare with what they last rendered and skip unchanged DOM writes.

## Comments

`{ comments: true }` shows comments as rows. Only standalone forms use it, not settings or forms inside other views.

- The parser records the positions of comments. Their text is read only for visible rows, up to 512 characters per row.
- **Comment out** wraps one property with its comma, so the file stays valid. An existing comment inside splits the wrapper, and **Restore** joins the parts again. It works for single properties only.

## Checks

```sh
pnpm test
node bench/browser.mjs                          # headless, compared with bench/limits.json
node bench/browser.mjs --cpu=1 --comments       # a file with thousands of comments
node bench/browser.mjs --cpu=6 --profile=search # throttled CPU with a profile
```

The benchmark shows about 26,000 rows. "Open" is the frame that renders the first rows, "Schemas" the frame that applies the first editor models.
