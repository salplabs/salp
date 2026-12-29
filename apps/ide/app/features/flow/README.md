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
3. `FlowDocument` updates the rows and wires of that object only.
4. Catena uploads the slots that changed, in the next frame.

In an entity of 776 KB with 5,100 cards, that takes 0.03 ms for a value and 0.2 ms for a name.

While the text has a syntax error, the graph stays as it was and can't be edited.

## Editing

- **Pull a wire** from a pin. Pins it can go to light up. On an empty place, a list opens with everything that fits: a pin of a group also offers every component the group doesn't have yet, and the pin on the left of an event offers new components that can trigger it. `Alt` removes a group instead of adding it.
- Pins at the header of an event or a step **make something new**. Every other pin on the right **is a link in the file**, and a new wire from it changes that link. With `Ctrl` or `⌘`, the wire that is there moves to another pin.
- A component that can trigger events in several ways asks which one. Where events can go comes from `x-salp-reference` in the schemas, never from names of properties.
- Components are called what the visual JSON editor calls them: the title from the schema, or else their key in words. **Show JSON keys instead of names** in the toolbar shows the keys, on cards, in lists and in the form. Lists find both.
- **Double-click** a value, or press `Enter`, to edit it where it is. `Tab` goes to the next one. A double-click on a header opens a form next to the card, which is the [visual JSON editor](../json-form/README.md). It starts with the component, and `Left` or `Up` on its first row goes on to the group around it, up to the whole entity.
- **Drag** a component into another group to move it there.

There are no panels at the sides. Everything opens next to what it belongs to.

## Where the cards are

`salp/flow-layouts.json` has the places of the cards for all files of a project. It is only created once somebody moves something. Until then, cards arrange themselves: components, the events they trigger, and the groups those change, from left to right.

- Cards that grow push others down, and let them back when they shrink. This is never saved.
- Cards that were added or renamed elsewhere are brought up to date when the file is saved.
- A broken layout file is never replaced unless the user asks for it.
- Undo goes through both files in the order things happened. It never takes back what was moved in another entity.
- Older layout files can have drafts: responses that no event has. They are offered under **Unused drafts** when something is added to an event.

## Check it

```sh
pnpm -C packages/catena test
pnpm -C packages/editor-flow test
pnpm -C apps/ide test app/features/flow solid/features/flow
```

The tests of `editor-flow` edit random files in random ways and compare the graph with one that is read from scratch. They also fail when opening or typing gets slow.

## Animation controllers

The file opener records the Bedrock controller side on the Flow tab. The native adapter mounts `ControllerFlow` for these tabs and binds edits to the canonical document. Both Flow and Model Studio render `studio/ControllerEditor`, which uses the shared `ControllerCanvas` and `controllerEdits` from `@salpland/editor-model`. Model Studio supplies live transition values. Both editors use `salp/controller-layouts.json`, with server layouts keyed separately from client layouts.

Animation aliases belong to the owning entity or attachable. `controllerLinks` resolves them through the project index and shows every matching owner when a controller is shared.
