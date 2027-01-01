# Flow editor

Shows a behavior entity as a graph: its components, component groups and events are cards, and wires say which event triggers what. The JSON file is the only truth. The graph follows every edit of its text, whoever makes it, and every change in the graph is an edit of the text.

## The parts

| Where                            | What it does                                                                |
| -------------------------------- | --------------------------------------------------------------------------- |
| `packages/catena`                | Draws the graph and handles the pointer. Knows nothing about Minecraft      |
| `packages/json-source`           | `Tape` incrementally reads JSON for both Flow and live previews             |
| `packages/editor-flow`           | `FlowDocument` turns it into cards, `FlowActions` turns gestures into edits |
| `flowPane.ts`                    | One open editor. Every command, menu and list ends up here                  |
| `flowPalettes.ts`, `flowMenu.ts` | What the lists and menus offer                                              |
| `flowCatalogs.ts`                | What the language server knows                                              |
| `solid/features/flow/`           | What floats over the canvas: the list, a value, a form                      |

Solid doesn't take part in moving, zooming or typing. The pane has a `Cell` for each thing that floats over the canvas, and components only run when one of those changes.

## From a letter to the graph

1. Pegea's document tells `FlowDocument` which part of the text changed.
2. `Tape.update` reads the smallest object around it again and shifts everything behind it.
3. `FlowDocument` updates the rows and wires of that object only. It makes no texts for them.
4. Catena uploads the slots that changed, in the next frame. It asks `FlowDocument` what the cards on the screen say, which comes straight from the text.

While the text has a syntax error, the graph stays as it was and can't be edited.

## Editing

The [user docs](../../../../site/content/docs/2.app/3.studios/4.flow-studio.md) show what people can do. These rules are behind it:

- **Pins at the header of an event or a step make something new.** Every other pin on the right is a link in the file, and a new wire from it changes that link.
- **Where events can go comes from `x-salp-reference`** in the schemas, never from names of properties.
- **Names are those of the [visual JSON editor](../json-form/README.md),** and a double-click on a header opens the same form. Lists find both the name and the JSON key.
- **There are no panels at the sides.** Everything opens next to what it belongs to.

## Where the cards are

`salp/flow-layouts.json` has the places of the cards for all files of a project. It is only created once somebody moves something. Until then, cards arrange themselves: components, the events they trigger, and the groups those change, from left to right.

- Cards that grow push others down, and let them back when they shrink. This is never saved.
- Cards that were added or renamed elsewhere are brought up to date when the file is saved.
- A broken layout file is never replaced unless the user asks for it.
- Undo goes through both files in the order things happened. It never takes back what was moved in another entity.

## Check it

```sh
pnpm -C packages/catena test
pnpm -C packages/editor-flow test
pnpm -C apps/ide test app/features/flow solid/features/flow
```

The tests of `editor-flow` edit random files in random ways and compare the graph with one that is read from scratch. They also fail when opening or typing gets slow.
