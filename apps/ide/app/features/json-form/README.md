# Visual JSON editor

Connects [`@salplabs/editor-json-form`](../../../../../packages/editor-json-form/README.md) to the IDE. It is used for the **Visual Editor** tab (`json-form`), forms in the flow editor, texture sets, and structured values in Particle Studio. See the [user docs](../../../../site/content/docs/2.app/3.studios/8.visual-editor.md) for its features.

| File                 | Contents                                                        |
| -------------------- | --------------------------------------------------------------- |
| `jsonForm.ts`        | A form with schemas, code fields, menus and shortcuts           |
| `jsonPane.ts`        | A Visual Editor tab with the state of its toolbars              |
| `keptPane.ts`        | Keeps the forms of recently hidden tabs                         |
| `formSchemas.ts`     | Requests editor models for visible groups and collects problems |
| `formCode.ts`        | Molang and command fields                                       |
| `transformerFile.ts` | The transformers in the comment at the top of a file            |
| `buildSettings.ts`   | Conversion between these transformers and the build settings    |
| `localText.ts`       | A document for values that aren't a file                        |

`solid/features/json-form` contains the toolbars, `JsonFormSurface` mounts a form, and `JsonValueForm` is a form for a single value.

## Schemas and problems

The language server resolves schemas and validates. To show more information in the form, extend the editor model in the Rust catalog.

- `FormSchemas` sends one request at a time for the visible groups. Schemas can depend on values, so it repeats the request after a pause in editing.
- Each response names its shape. The server omits shapes that the IDE already has.
- Problems come from the published diagnostics, with the JSON Pointer of the value (`data.pointer`) and quick fixes (`data.fixes`).

## Rules

- All actions must work with the keyboard. In a form for a part of a file, `Left` or `Up` on the first row moves to the enclosing group.
- Switching to the text editor selects the active setting, or the syntax error if there is one.
- **Build settings** shows the transformers in the comment at the top of the file, the form the remaining notes.
- Scrolling, typing and dragging must not run Solid code. Toolbars read a `Cell` that changes only with their content.
- The form must not copy or parse the whole file.
- Hidden forms do no work and update when they are shown again. A group keeps its two most recent studios mounted. Of the forms that other studios replaced, `keptPane.ts` keeps up to four without their Solid view.

```sh
pnpm --dir packages/editor-json-form test
pnpm -C apps/ide test app/features/json-form solid/features/json-form solid/runtime/editor/json-form
```
