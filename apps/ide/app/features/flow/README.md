# Flow editor

Shows a behavior entity as a graph. Components, component groups and events are nodes, and wires show which event triggers what. The JSON text is the source of truth: the graph follows each text edit, and each change in the graph is a text edit.

## Structure

| Path                                                                                                            | Contents                                                                            |
| --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `packages/catena`                                                                                               | Graph rendering and pointer input                                                   |
| `packages/json-source`                                                                                          | `Tape`, the incremental JSON reader shared with previews                            |
| `packages/editor-flow`                                                                                          | `FlowDocument` converts the tape to nodes, `FlowActions` converts gestures to edits |
| `flowPane.ts`                                                                                                   | An open editor. Connects the parts below, and answers the canvas and the workbench  |
| `flowFiles.ts`                                                                                                  | The entity and the layout file: edits, places, undo, saving, reverting              |
| `flowSelection.ts`, `flowOverlays.ts`, `flowHeaderButtons.ts`                                                   | What is selected, the open list or form, and the buttons in headers                 |
| `flowAdding.ts`, `flowConnecting.ts`, `flowEditing.ts`, `flowArranging.ts`, `flowClipboard.ts`, `flowSearch.ts` | Commands, by topic                                                                  |
| `flowMarks.ts`, `flowCards.ts`                                                                                  | Finding a row or wire again after an edit, and the names of cards                   |
| `flowPalettes.ts`, `flowMenu.ts`                                                                                | Entries of lists and menus                                                          |
| `flowCatalogs.ts`                                                                                               | Data from the language server                                                       |
| `app/features/flow/ui/`                                                                                         | UI on top of the canvas: lists, values and forms                                    |

Moving, zooming and typing don't run Solid code. The pane and its parts have a `Cell` for each UI element on top of the canvas.

The parts with state don't know the pane: they get what they need when they are created. Commands get the pane, because they use several parts.

An edit is processed in these steps:

1. Pegea's document passes the changed range to `FlowDocument`.
2. `Tape.update` rereads the smallest enclosing object and shifts the entries after it.
3. `FlowDocument` rebuilds the affected rows. Once a card has pins, `FlowLinks` connects its references. After all definitions are known, `FlowDocument` creates cards for names that still have no definition.
4. Catena uploads the changed slots in the next frame and reads the text of visible nodes from `FlowDocument`.

While the text has a syntax error, the graph keeps its last state and is read-only.

## Editing

See the [user docs](../../../../site/content/docs/2.app/3.studios/4.flow-studio.md) for the available actions.

- Pins in the header of an event or step create something new. Other pins on the right are links in the file, and a new wire changes the link.
- Targets of events come from `x-salp-reference` in the schemas, not from property names.
- Labels match the [visual JSON editor](../json-form/README.md). Double-clicking a header opens its form. Lists search both labels and JSON keys.
- The editor has no side panels. Forms and lists open next to the node.

## Layout

`salp/flow-layouts.json` stores the node positions of all files in a project. It is created when the user first moves something. Without it, nodes are arranged from left to right: components, the events they trigger, and the groups those change.

- Growing nodes push others down temporarily. This isn't saved.
- Nodes that were added or renamed elsewhere are updated when the file is saved.
- An invalid layout file is only replaced if the user confirms it.
- Undo covers both files in chronological order, but only layout changes of the current entity.

## Checks

```sh
pnpm -C packages/catena test
pnpm -C packages/editor-flow test
pnpm -C apps/ide test app/features/flow app/features/flow/ui
```

The tests of `editor-flow` apply random edits and compare the graph with one built from scratch. They also limit the time for opening and typing.
