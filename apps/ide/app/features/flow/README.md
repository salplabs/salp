# Flow Editor

The source document is authoritative for Minecraft behavior. The graph is a
projection of that source; canvas layout and detached response drafts live in
the optional `salp/flow-layouts.json` sidecar.

## Authoring model

- **Library** (left): components, built-in events, responses and every filter
  test. Click to add, or drag an entry onto the canvas (components dropped on a
  cluster join that component group).
- **Canvas**: drag from a port to a highlighted port to connect. Release a wire
  on empty canvas to open a palette scoped to that port; the chosen node is
  created _and_ connected as one undo step (responses, conditions, new events,
  new component groups). `Space`, `Shift+A` or a double-click opens the same
  palette unscoped at the cursor. Right-click anything for its actions.
- **Inspector** (right): properties of the selected component/response/filter,
  event name, "triggered by" and group-change cross-references, connection
  weight/operation, and alignment for multi-selections.

Cards snap to a 20-unit grid (hold `Alt` to bypass); the grid moves with pan
and zoom. Zoom has three tiers (`detail`, `overview`, `far`) that progressively
hide card detail while cluster titles stay legible.

## Schema data

All schema knowledge comes from the language server; Flow keeps no generated
or hand-maintained copies of components, responses, filters or events.

- Catalogs: components from the `components` model; event responses from the
  model of an event definition; filter tests and logical groups from the model
  of an empty filter; built-in events from the `events` model.
- Unplaced drafts and those probes live in a hidden scratch copy of the entity
  (`flowLspScratch.ts`, `workbench/lsp/lspScratch.ts`) so the server answers
  their properties, per-test fields and completions in the real file's
  context. Scratch diagnostics never reach the Problems panel.
- Component event wiring uses the schema's `x-salp-reference` annotation,
  exposed on editor-model properties as `reference` (for example
  `{ kind: 'entity', key: 'event' }`), never property names or descriptions.
- Graph structure follows Bedrock's shape, not a list of response names: keys
  of an event or step are responses; inside a response, only `filters` and
  nested containers become cards.

Without a language server the canvas still renders and edits the source, but
the library and inspector show loading or unavailable states.

## Ownership

- `flowModel.ts` projects parsed source into nodes, ports, groups and edges.
  `flowGraphIndex` (package) caches constant-time lookups per immutable graph;
  use it instead of `graph.nodes.find` in anything that runs per frame.
- `flowCanvasGeometry` (package) measures every node, group and port once per
  graph/layout revision; rendering, edges, fit, hit testing and the minimap read
  from it. `flowConnectionRules` (package) decides which port pairs connect.
- `flowCanvasView.ts` turns graph + geometry + interaction state into node and
  edge view models. Unchanged views are reused by identity so
  `FlowNodes`/`FlowEdges` skip rendering; the canvas also culls to the
  visible area (snapped to tiles) and pans by translating a single world layer.
- `flowSourceEdit.ts` and `flowClipboard.ts` produce
  JSONC-preserving source edits. Component names are schema identities: never
  invent a suffix to resolve a component collision. Event/group renames update
  known incoming references as well as the definition.
- `flowLayouts.ts`, `flowLayoutReconcile.ts`, `flowSelection.ts`,
  `flowViewport.ts` and `flowMinimap.ts` contain layout, alignment, snapping and
  coordinate math independent of the UI.
- `flowQuickAdd.ts`, `flowContextMenu.ts` and `flowInspectorModel.ts` are pure
  models behind the palette, context menu and inspector. Property editing in
  the inspector uses the shared visual JSON editor (`~/features/json-form`):
  `runtime/schemas.ts` exposes the selected node as a form and the inspector
  applies its `FormEdit`s to the source or, for drafts, `flowDraftEdit.ts`.
- `runtime/schemas.ts` owns every language-server catalog and the selected
  node's schema; `runtime/library.ts` owns library search, favorites and drag
  payloads; `runtime/connections.ts` owns port wiring and connection editing.
- `flowEditorState.ts` defines the complete pane snapshot used by the workbench.
  Keep transient drafts and pending layouts when switching or restoring panes.
- `flowTransactions.ts` owns the headless `FlowEditingSession`: source commits,
  undo/redo and their detached draft, position and selection snapshots share
  one queue. The workspace remains the source authority. A gesture's local
  updates run inside its commit callback, before releasing that queue; a stale
  source snapshot or replaced document cannot publish those updates.
- `flowLayoutPersistence.ts` serializes sidecar read/merge/write operations per
  shared resource. Revert restores only the active document's layout entry.
- `flowCommandCatalog.ts` supplies defaults for workbench actions and shortcut
  help, so remapped shortcuts and the displayed guidance stay aligned.
- `runtime/createFlowController.ts` coordinates these modules.
  `../../../solid/features/flow/FlowEditor.tsx` renders the panels and canvas.

## Persistence invariants

Detached drafts are unfinished user work, not disposable UI state. Publishing
them to the sidecar must create a dirty resource that participates in Save and
close confirmation. A failed explicit `flush()` rejects so closing cannot lose
drafts. Background persistence reports errors and retains the pending snapshot.
Malformed sidecars are never replaced without the explicit repair action.

Local-only gestures have undo boundaries without changing the source. Source
gestures use distinct history groups and restore their companion local state on
undo/redo. Source changes from another editor must not be overwritten by a
gesture calculated against an older source revision. A wire-drop creation
captures local state before placing its draft, so undo removes both together.

## Regression checks

From the repository root:

```sh
pnpm -C apps/ide test app/features/flow app/features/editorActionAdapters.test.ts
pnpm --dir packages/editor-flow test
pnpm exec vp lint apps/ide/app/features/flow apps/ide/solid/features/flow
```

Mounted interaction tests cover keyboard/pointer connections, wire-drop
creation, quick add, snapping, context menus, immediate and repeated undo/redo,
draft persistence, revert, multi-selection and collision rejection. Gesture
tests exercise the mounted canvas. Pure tests cover the graph index, geometry,
connection rules, view-model reuse, layout preservation and reconciliation,
alignment, shared saves, malformed files, JSONC edits and clipboard semantics.

The native controller keeps one plain command draft for selection, layout,
library state and wire gestures. Commands capture that draft immediately;
Solid memos observe immutable native publication. Source and layout operations
keep the shared `FlowEditingSession` queue and canonical resource history.
Catalog, port and inspector-schema requests are separate cancellable async
memos. Selected-node forms derive directly from the current schema result, so
adding a component does not require a second selection to populate its editor.
