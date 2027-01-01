# JSON form

**The form behind Salp's Visual Editor**, the cards of the flow editor, and the values in Particle Studio and texture sets.

The form only keeps the visible rows in the DOM, and a few more on each side.

## Use it

```ts
import { FormDocument } from '@salplabs/editor-json-form'
import { FormView } from '@salplabs/editor-json-form/view'

const form = new FormDocument(document, {}) // An `EditorDocument` of Pegea
const view = new FormView(form, {})
parent.append(view.element)
view.setLayout(isTouch, isPhone)
```

The form edits the text of that document, so it shares undo and redo with every other view of it. It works without schemas. `form.wanted(first, last)` says which groups on the screen could use one, and `form.setModels()` takes them. For a list, that is the schema of its items. Everything that needs an IDE, such as code fields, menus and shortcuts, comes from the host (`FormHost`).

## How it works

- **The file is numbers in arrays.** The `Tape` of `@salplabs/json-source` has one entry per value: its kind, where it starts, how long it is and how many entries are inside. An edit reads only the entries it touches again, and several edits at once are followed together. The document has one tape for all forms, graphs and previews that show it. What a form knows about an entry is in a column of its own (`Tags`).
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

## Comments

`{ comments: true }` shows comments as rows. Only a form that stands alone does this. Settings and forms inside of other views leave them out.

- The parser notes where comments are while it reads the file. No comment text is kept outside of the rows on the screen, and a row reads at most 512 characters.
- **Comment out** wraps one property with its comma, so the file stays valid. A comment inside of it splits the wrapper, and **Restore** joins the parts again.
- Restore only works on one property. Groups of them have to be edited as text.

## What holds on to what

Keep to these, because each replaces a cache we had before:

- A schema belongs to the shape that the language server named. All files share the object, and it goes when the shape is forgotten.
- Every group holds on to its `Kind`, which goes with the last group of that kind.
- Rows remember what they last showed, so an unchanged value writes nothing to the DOM.

## Check the speed

```sh
pnpm test
node bench/browser.mjs                          # In a browser without a window, against bench/limits.json
node bench/browser.mjs --cpu=1 --comments       # A file with thousands of comments
node bench/browser.mjs --cpu=6 --profile=search # As slow as a phone, and where the time goes
```

The benchmark opens about 26,000 rows with everything unfolded. "Open" is the frame from the text to the first rows, and "Schemas" the one in which the first answer about the visible groups arrives.
