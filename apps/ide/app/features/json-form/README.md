# Visual JSON editor

A form for any JSON file: the **Visual Editor** tab (`json-form`), the form next to a card in the flow editor, texture sets, and the structured values of Particle Studio.

Rows, controls and edits are in [`@salplabs/editor-json-form`](../../../../../packages/editor-json-form/README.md). This folder connects them to the IDE.

| File                 | What it does                                                                       |
| -------------------- | ---------------------------------------------------------------------------------- |
| `jsonForm.ts`        | A form with everything the IDE adds: schemas, code fields, menus, shortcuts        |
| `jsonPane.ts`        | A Visual Editor tab: the form of a file and what the bars around it show           |
| `keptPane.ts`        | Keeps the forms of tabs that were just hidden, to show them again at once          |
| `formSchemas.ts`     | Asks the language server about the groups on the screen, and collects problems     |
| `formCode.ts`        | Molang and commands, in the text editor of the IDE within a row                    |
| `transformerFile.ts` | The transformers in the comment at the top of a file                               |
| `buildSettings.ts`   | What the build settings show of those statements, and how each choice changes them |
| `localText.ts`       | A text for forms whose value isn't a file of its own                               |

The Solid components in `solid/features/json-form` are the bars around a form. `JsonFormSurface` puts one on the page. `JsonValueForm` is a form for a single value.

The [user docs](../../../../site/content/docs/2.app/3.studios/8.visual-editor.md) explain how to use it. Three things are easy to break:

- Everything works from the keyboard. In a form for a part of a file, `Left` or `Up` on its first row goes on to the group around it.
- Going to the text editor ends up at the active setting, or at the syntax error if there is one.
- **Build settings** are the transformers in the comment at the top of the file. The form shows only the other notes in that comment.

## Schemas and problems

The language server resolves schemas and validates. The form shows what it answers, and never reads JSON Schema itself. To show more, extend the editor model in the Rust catalog.

- `FormSchemas` asks one question at a time, about whatever is on the screen then. Schemas can depend on values, so it asks again after a pause in the edits.
- The server names the shape of each answer and doesn't send one again that the IDE still has.
- Problems are the ones published for the file. The server adds the JSON Pointer of the value (`data.pointer`) and fixes (`data.fixes`), which are buttons in the form.

## Rules

- Nothing in Solid runs while somebody scrolls, types or drags. Bars listen to a `Cell` that only changes when what they show does.
- The form never copies the file or parses it as a whole.
- A hidden form does nothing. It catches up with the file when it's shown again.
- `bench/limits.json` and the size test of the package are limits, not goals.

```sh
pnpm --dir packages/editor-json-form test
pnpm -C apps/ide test app/features/json-form solid/features/json-form solid/runtime/editor/json-form
```
