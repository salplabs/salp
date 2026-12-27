# Visual JSON editor

A schema-driven form for JSON documents. It powers the **Visual Editor** tab
(`json-form` tab kind, any `.json`/`.jsonc` file), the Flow inspector and
Particle Studio's structured event values.

## Where schema logic lives

Schema resolution (`$ref`, combinators, conditionals, format versions) and
validation happen once, in the Rust catalog (`salp_bedrock`). The form only
renders the language server's editor model and shows its diagnostics; it
does not interpret JSON Schema or re-validate values. To show more in the
form, extend the editor model (`BedrockSchemaProperty`): it already carries
validation keywords used to pick controls (`constraints`), `examples`,
embedded languages and, in shallow models, the item schema of lists.

## Layers

- **Model** — `@salpland/editor-json-form`:
  - `formSchema.ts`: `FormSchema`, adapted from editor models
    (`formSchemaFromEditorModel` / `formSchemaFromEditorProperty`).
  - `formValues.ts`: type resolution, starter values for new entries (newest
    version for version pickers) and shape inference for schema-less values.
  - `formRows.ts`: `FormRowBuilder` flattens schema + value into rows (source
    order, then missing required and inline optional properties), picks each
    row's widget and reuses unchanged rows by identity.
  - `formEdits.ts` / `jsoncSourceEdit.ts`: `FormEdit` gestures (set, remove,
    append, rename, move, reorder) applied to JSONC source (comments and layout
    preserved) or to in-memory values (Flow drafts).
- **Components** (`../../../solid/features/json-form/`). `SolidJsonForm.tsx`
  renders schema-derived rows and passes edits to the host.
- **Visual Editor tab**. `JsonVisualEditor.tsx` renders the form and outline
  from the native feature model. `jsonFormActions.ts` contributes the editor
  action bar, and `jsonFormPanels.ts` registers the outline and settings panels.

## Hosting the form

Pass `schema` and `value` to `SolidJsonForm`. Use `onGesture` to group edits
between `start` and `end` into one undo step.

## Interaction

- Large files: the Visual Editor shows one group at a time (`drillIn`). The
  outline panel and the breadcrumb (in the settings panel header) move
  between groups; nested groups appear as one row with a one-line preview and
  open from anywhere on the row, → or Enter, ← goes back to the parent. Searching shows matching fields of
  the whole document as a tree.
- Not-added optional properties sit behind "Add property (N)" by default;
  `optionalProperties="inline"` lists them with Add buttons.
- Keyboard: ↑/↓ select, ←/→ collapse/expand (← on a leaf selects its
  parent), Enter edits or toggles, Delete removes, Alt+↑/↓ moves, Mod+D
  duplicates a list item. Keys typed into a control stay with the control.
- Row tools (drag grip, type, "…") show on hover, focus or selection. "Reset
  to default" lives in the "…" menu and removes the value so the default
  applies.
- Collapsed groups preview their contents in words (`Value 20 · Max 40`);
  `showKeys` switches labels to JSON keys and previews to compact JSON.
- Problems are the language server's published diagnostics for the file
  shared with the text editor and status bar. The server tags each with the JSON Pointer of its value
  (`data.pointer`) and, for schema findings, structured quick fixes
  (`data.fixes`: set or remove a value). `FormIssues.tsx` shows the full
  message under the control, the server's help below it and each fix as a
  button; the text editor offers the same fixes as code actions. A group's
  own problems show under its title; the action bar's problem pill lists them
  all. Without a language server the editor model's schema findings are used.
- Transformers: on the document level, `JsonTransformers.tsx` edits the
  top-level comment's statements (`@import(./base.json)`, `@omit`, …). The
  language server parses the comment and describes every transformer it knows
  (options, argument kind) through the `jsonTransformers` query and checks the
  statements (unknown transformers and options, invalid values, missing
  files) in text and visual editing alike. `transformerComment.ts` only
  writes statements back at the reported offsets, preserving documentation.
  The expandable comment editor also supports prose and repairs malformed
  directives. Structured edits advance their known source ranges locally so
  consecutive changes do not wait for a server reparse; external edits and
  free-form comments still refresh the server snapshot.
- Phones: the focused group's "Add property" is a floating button.

## Performance rules

- Rows are immutable; derived schemas are memoized so rebuilt rows keep
  identity and a changed leaf re-renders one row.
- Language-server models are requested non-recursively: the focused group and
  ancestors load first, then speculative child groups. Each batch uses one
  `jsonEditorModels` query; child catalogs never hold up the visible group.
  Hosts with published diagnostics set `skipValidation` so schema queries do
  not synchronously validate the whole file again. Other callers retain the
  existing validation behavior. Initial schema loading shows a skeleton for
  at most 150 ms before existing values become editable.
- Conditional schemas refresh after JSON edits, but top-level transformer
  comment edits reuse their cached models. Structured transformer changes
  commit with deferred parsing and need no query between edits. Empty models
  from unregistered documents are retried; models remain cached per file.
- Unresolved groups show one fixed placeholder; descriptions live behind "?"
  so rows never change height when schemas arrive.
- Heavy controls (combobox, row menus, code popovers) mount on first use.

## Regression checks

```sh
pnpm --dir packages/editor-json-form test
pnpm -C apps/ide test app/features/json-form solid/features/json-form app/features/flow app/features/particle
```
