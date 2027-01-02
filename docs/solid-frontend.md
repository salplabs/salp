# Solid rules

Rules for the app (`apps/ide`) and the component library (`packages/ui`), both written in Solid 2. For Solid itself, see `CHEATSHEET.md` in the installed `solid-js` package, its `solid-2.0` skill, and its `reactivity-diagnostics` skill for `[CODE]` warnings. Fix the cause of a warning instead of suppressing it.

Rules with a name in parentheses are enforced by a lint rule.

## Structure

- Each folder of `app/` owns one area. Its components are in its `ui/` folder, next to the state and logic that they show. Code outside of `ui/` may not import components (`salp/no-component-in-model`), apart from `boot/`, `session/workbench/` and `features/editors.ts`, which load them.

  | Folder | Contents |
  | --- | --- |
  | `boot/` | Start of the app, and what differs between desktop, browser and development (`#host/…`) |
  | `session/` | One open window: creates the modules below and connects them |
  | `shell/` | The window around the editors: commands, menus, command bar, sidebar, notifications, tours |
  | `settings/` | Stored settings and the settings window |
  | `project/` | The open project, its metadata, and the library |
  | `files/` | Opening, saving, closing and moving files |
  | `workbench/` | Tabs, editor panes and their files, and the tools around them, such as the explorer, search, source control, output, debugger and agent |
  | `workbench/studio/` | What the studios share |
  | `features/` | One folder for each studio. Only `boot/` and `session/` may import from here |
  | `language/`, `builds/`, `minecraft/`, `extensions/`, `vanillaPacks/` | The language service, builds and exports, devices and servers, installed extensions, and Minecraft's own packs |
  | `shared/` | Small helpers that know nothing about Salp |

- Import from the same area with a relative path and from another area with `~/`.

## State

- `app/session/createSession.ts` connects the areas of one window. Keep each area’s state and commands together in its folder. Declare the services a consumer needs at its entry point. Give components their own models instead of indexing the session type. Create a module after everything it uses, also in callbacks (`no-use-before-define`). If an earlier module has to react to a later one, let the later one subscribe to an event or register a handler. `app/shell/mount.ts` creates the session and its editor workspace. `app/session/workbench/createShell.ts` connects the models that components read.
- Each file has one document, which all editors of the file share: its text, undo history, saved version and saves. Get it with `resources.acquireDocument(path)`, which loads the file, or find an open one with `documentAt(path)`. `missing` is true if the file doesn't exist yet. Moving a file keeps its document. Moving it to the path of another open document fails. Acquire the document before editing a closed file. Publishing an overlay only updates consumers of the edit.
- `resources.acquireDocument(path)` returns a handle. Return it in the session's `resources`, or release it in `finally` after a temporary read or edit. A tab leases its files as soon as it enters the layout, even before its editor loads. `documents.openInBackground` gives the workspace a handle until an editor takes over or the file closes. A rename keeps all handles. Unsaved changes and shared undo steps keep a document available after the last handle leaves.
- A resource that saves related files lists their resources in `members()`. Use `navigationPaths()` for additional files the editor can show. Close a tab with `await documents.closeTab(id)` after the unsaved work check. This also waits for its session to finish.
- The open file owns read-only access. Use `resources.file(path, true)` for a read-only view and `resources.isReadonly(path)` before changing a linked file. Access follows a rename until the view closes or the project adopts the file. Pending opens check their original location through `OpenFiles` and stop if it moved or disappeared.
- The binary resource and the workspace source index share one encoded revision. Replace its bytes on edit. Copy bytes supplied by mutable callers and isolate readers, listeners and transport from the shared array.
- A rename changes the path of an open file in one place, `openFiles.ts`. An editor resource gets the file with `resources.file(path)`, keeps that object and reads `file.path` each time, also after an `await`. `resources.acquireAt` finds the resource that is open for a path. A resource that needs to subscribe again implements `filesMoved(move)`. For paths outside the open files, use `documents.subscribeMoves(listener)` and release the subscription on cleanup. Each listener gets one `WorkspaceMove` after the files and tabs move. Use `move.destination(path) ?? path` for a remembered path. It covers the file or folder, curves and layers together.
- Save a document with `document.save()`. It gives `saveText` the path, a live snapshot reader and a check for this write. The writer checks the file under the path reservation. The document applies the result. `saveText` and `saveBytes` don't look for open documents. Wait for `saveText(...).published` to finish a save. Only file sync uses `onDisk` to record the new baseline before a watcher reports it.
- `fileSync.ts` decides for texts and binary files what a save, a reload, a conflict, a restored draft or a new version on disk means. `documentResource.ts` and `binaryResource.ts` only supply how to read, compare and replace their contents. Of a document, `documentText.ts` has the text, `documentEdits.ts` the queue of edits with undo and redo, and `typingPause.ts` what waits until typing pauses. `subscribeBytes` reports changes on disk, and leaves out what editors publish.
- `app/project/activeProject.ts` owns the controller of the window, including files opened without a project. Use `project()` for rendering, `projectNow()` for commands and `lifetime.capture()` for work that can outlive a project. `subscribeProjectChange` reports a change of project immediately. Renaming and configuring a project keep its controller. `configurationNow()` gives drafts the profile and targets accepted by the host. `useProjectWorkspace` prepares candidates and `useProjectCatalog` lists projects and linked folders.
- `app/files/` has one module for each step of an edit in a project: `useProjectOverlays` tells builds, diagnostics and previews about unsaved edits, and `useProjectSaves` writes files. `useProjectDocumentServices` connects them.
- `app/session/fileWorkspace.ts` assembles file services. `activateWorkspace` uses them to connect language events, guard project changes and start recovery. The window supplies navigation, notifications and Git refresh. Keep panel visibility and startup decisions in `session/`.
- `app/workbench/editor/editorCommands.ts` creates commands from the documents before file openers need them. Each mounted group registers with `bindGroup` and releases its registration on cleanup. Keep view effects such as drop targets in `useSalpEditorWorkspace`.
- `app/session/project.ts` creates the save, format, revert and close commands in `app/files/editorFiles.ts`. They work before the editor mounts. A studio calls `pane.connect` to register its handle with `TabHost`. The handle stays connected while the studio is hidden. Report input awaiting transfer to the file with `hasPendingEdits` and transfer it in `flush`. A recovery checkpoint flushes only those panes and reads live snapshots so typing can continue.
- Use the commands of `useProjectWorkspace` to open, create or import a project. They ask about unsaved work before opening a picker or reading an archive. Each `activeProject.change` request owns its candidate. The guard in `closing.ts` keeps the answers until the request finishes or is cancelled. Cancelling a picker leaves an earlier request in charge. Choosing a project releases the earlier decision, even if its candidate is still loading. Pass `catalogId` when opening a listed project. `activeProject.remove` cancels pending opens for that ID and blocks new ones until removal finishes. If removal fails after closing the project, it tries to reopen it unless the selection changed. Once a candidate is ready, the decision checks newer edits, stores recovery and finishes pending work. If that work fails, the old project stays open. A failed recovery copy is only reported, because nothing is unsaved by then. The last check and retirement run together. Cleanup waits for writes, closes the editors through `TabHost.clear` and releases the old session. A direct switch creates only the destination controller. If a loose file arrives while the previous session is closing, `controllerForIntake()` gives it a workspace until the new project opens. Activation starts recovery through `subscribeProjectChange`. Startup waits for the saved layout while draft replay continues. Window disposal and confirmed native shutdown skip the questions. Removing the editor view leaves open files and their drafts intact.
- `documents.unsavedWork` knows which files would be lost if tabs, files, folders or the whole project closed. `app/files/closing.ts` asks the user about them, with one dialog for everything that closes, deletes, reverts or replaces files. Use `withFileGuard` for selected files and `withDirtyGuard` for a command that can replace edits across the workspace. Project changes already own their decision. For native quit or restart, pass the action to `confirmLeave`. Return true only if the host accepted it. A failure or cancellation resumes recovery. If a pane has input that no file takes, such as a draft, its `hasPendingEdits` has to return true, so that the dialog appears for it, too. `inputNow` returns that input, so that the dialog appears again if it changes after the user discarded it.
- `useFileOpeners` decides which editor opens a file. What it uses is in `app/files/`: which open counts and may take the focus (`openRequests.ts`), the type of the file, the group and tab that show it, and going to a place in it.
- For a single document use `defineDocumentEditor`. Explicit session factories can call `sourceResource(path)`. Pass `{ readsJson: true }` only if the editor uses `parsed`, since the JSON is parsed only while such an editor is open.
- `EditorServices` is all that editors get of the open project: its files, the contexts of the studios, formatting, and parsers. `app/session/editor.ts` creates it together with each `documents.controller`, also for the time without a project, and its calls fail once that controller ends. Read it from `resources.services` in the session factory and not later, because the next project gets new ones. `app/files/fileServices.ts` decides for each path whether it belongs to the project or to a file that was opened by itself. Creating and deleting files fails for the latter.
- A feature extends `EditorContexts` in its contracts. Build the context in the feature from `PreviewInputs` and add it to `featureContexts`. The shared inputs work for files opened by themselves. The project inputs are null without a project. Use `readText` and `readBytes` for layered reads, `readProjectText` and `readProjectBytes` for the project's own files including edits, and `readExternalText` and `readExternalBytes` for disk contents. Tests use `editorServices` for a few functions, or `provideProjectEditors` for all of them, connected as in the app.
- Components read a document with `resource.read()`, which keeps the last valid value while the JSON is invalid. Commands use `resource.snapshot()`, whose `parsed` is null in that case.
- Change a document with `resource.edit`. Its callback gets the current document and returns changes, a new text, or null to cancel. Use `commit` only to replace the whole text, with `{ allowInvalid: true }` for an incomplete draft.
- Return the getter of a signal and commands such as `close()`. Return the setter only if another module has to write the value.
- Pass components the model that owns the signals, such as `SourceControl`, and call `scm.busy()`. Use one signal per value, and `createStore` for forms. For state that resets with the project, use `createSignal(() => (revision(), null))`.
- Solid applies writes later. If a command has to read a value right after it was written, keep it in a `Cell`, or in the `EditorGroupStore` for tabs.
- If an object reads better than functions, such as for a row, use getters: `get title() { return thread().title }`. Don't spread or destructure it in setup code, because the copy doesn't update (`salp/no-state-copy`).
- Models expose the service they show, such as `ui.agent.stop(id)`. Don't wrap its methods or add command types to dispatch. Editor groups are called directly with typed actions (`salp/direct-editor-commands`).
- Write project files with the commands below, which also notify all listeners once:
  - `useFileMutations` for explorer actions including moves (`app/files/useFileMutations.ts`), `writeEntries` for direct creates, imports, copies and deletions, `editProjectJson` for settings (`app/files/projectFiles.ts`)
  - `createFilePlan` for several related files, with a rollback if a write fails, `prepareDraft` for edits that the user reviews first, `writeStudioFile` and `writeWorld` (`app/files/filePlan.ts`)
- A save waits for the edits already accepted by the resource. Later edits can proceed during disk I/O. The controller reserves paths for file operations. `prepareMove` in `useFileMutations.ts` finds the file and its curves and layers together. Its `commit` holds studio saves before document saves because a studio can save related documents. It releases destinations and remaps open files synchronously, then publishes live text and dirty binary files under their new paths while saves still wait. A returned result means the disk move succeeded and all holds have ended. Apply reference edits then, even if publication failed, because they can save files.
- Use `projectChanges(session).commit` for text saves, `publish` for changes already on disk and `publishDraft` for editor revisions. Each file keeps its newest waiting draft. Send binary overlays as `Uint8Array`. The session copies the visible bytes when it accepts the change, and the host receives a frame blob. Builds and development exports wait for admitted changes and for file plans to finish publication or recovery. Both require the session to accept outstanding disk changes before using a tracked revision. Publication waits for earlier draft notifications on the affected paths (`waitFor.language`). Flushing edits waits for the session and all language notifications (`waitFor.index`).
- A failed write leaves drafts intact. If a watcher later confirms that the write reached disk after Undo, the resource republishes the restored draft. The next tracked build reconciles the saved files. After a rejected move or deletion, the next publication, build or development export retries the old path removal and the current destination draft together. The retry sends the pending notifications with the revision that accepted the move. Once the session accepts a revision, an index failure goes back to the publisher. A later save or rescan updates the index. The coordinator never repeats a physical write.
- Read the props of a studio through their accessor and look up callbacks when an event occurs, so that new props don't create the studio again.
- For lookups by ID from many rows, create one `createMemo(() => new Map(…))` next to the list instead of calling `list().find(…)` in each row.
- Create list items with `mapArray`, a key and getters, so that a change updates one row and keeps focus.
- In `createEffect(compute, apply)`, read all values in `compute`. Fields read in `apply` aren't tracked. If `apply` runs a command that needs the current value of something else, call it in `untrack`.
- A warning from Solid fails the test that causes it (`packages/ui/test/solidWarnings.ts`). A test that causes one on purpose takes it with `takeSolidWarnings`. Create effects in a test under an owner that the test disposes, such as `mountOwner` or `trackLifetimes`.
- Return a cleanup function from `onSettled` for listeners, timers and observers.
- Use `children(() => props.children)` if you read a slot more than once. Each read can create its content again.
- Load data with `createMemo(() => promise)` inside `Loading` and `Errored`, and retry with `refresh`. Set a `loadingValue` if setup code reads the memo immediately.
- Before the first `await` of a command, save its path and pack roots and call `lifetime.capture()`, or `captureProjectOperation` outside the session. Afterwards, check that the project and file are still the same. Reset what belongs to one project in `lifetime.onEnd`. `createCreationDialog` does this for dialogs that create files. Render them in a `CreationWindow`.
- Use `createOptimistic` only for state that can be rolled back. Don't show a file as saved before it is.
- Publish long lists and class instances with `markRaw`. Stores create a signal for each field that is read and freeze their contents. Keep unchanged items identical.
- Test which values a change updates with `followChanges` in `test/testState.ts`.

## Names

- `now` marks a value as it is at this moment: `cell.now`, and functions that end in `Now` and return such a value, such as `isDirtyNow(path)`. Commands, event handlers and code after an `await` use them. They aren't tracked.
- Everything else is reactive, such as `cell.value` and `isDirty(path)`. Memos, effects and components read these (`salp/no-tracked-now`).
- Don't use `now` in any other name. Name a function that skips a queue or a delay after what it skips, such as `saveUnqueued`.
- Name both parts of a signal where you create it: `const [busy, setBusy] = createSignal(false)` (`salp/no-signal-tuple`).

```tsx
<Button disabled={!docs.isDirty(path)} onClick={() => docs.isDirtyNow(path) && save(path)} />
```

## Loading

- Static imports of the workbench end up in the startup bundle, including re-exports through an `index.ts`. Import optional parts dynamically from their own module.
- Studios are loaded when they are opened. `apps/ide/build/checkWebBuild.mjs` fails if one is part of the startup bundle.
- Use `createLatePart` for services that startup doesn't need. It is null until loaded, and commands wait for `load()`.
- Show a loading state only for the part that is loading.
- Content that arrives late must not move visible content. Reserve its space or show both together.

## Add an editor

Register each tab kind in `app/features/editors.ts`. Its order there determines the order of Open With. Both workbench loaders pass the list to the window at startup. Its catalog at `documents.editors` has the tab descriptions in `editors.tabs` before any studio loads. Use those for labels, file ownership and recovery. Calls to `ensure(kind)` share a pending import and retry after failure. Declare the tab in `ContributedEditorTabs` in the same file as the definition or in the feature's contracts. A tab is plain data because recovery stores it.

### One source document

In `ui/definition.ts`, give the editor a tab, an icon, a file category and a component to load.

```ts
import { fileCategory } from '~/files/editorDefaults'
import { sourceTab } from '~/workbench/editor/tabDefinition'
import { defineDocumentEditor } from '~/workbench/studio/ui/documentEditor'

const noteTab = sourceTab('note', 'Note')
declare module '~/workbench/tabs/editorTabs' {
  interface ContributedEditorTabs { note: ReturnType<typeof noteTab> }
}

export const noteEditor = defineDocumentEditor({
  tab: noteTab,
  icon: 'i-lucide-pencil',
  category: fileCategory('note', 'Notes', 'pencil', {
    balanced: 'note',
    matches: target => target.path.endsWith('.note.json'),
    sample: { path: 'example.note.json' }
  }),
  load: async () => (await import('./NoteEditor')).NoteEditor
})
```

Add `note: noteEditor` to `byKind` in `app/features/editors.ts` before the general JSON form. The factory uses the same tab for opening and recovery. It waits for the text, connects undo and redo to the shared document, provides the local actions and starts with empty view state.

In `NoteEditor.tsx`, import the type `DocumentModel` from `~/workbench/studio/ui/documentEditor`. The component takes `{ model: DocumentModel }`. Read `props.model.source.source.value` in JSX, check `props.model.readonly()` before calling `props.model.source.edit`, and call `props.model.openSource()` to show the text editor. See `contributedSourceEditor.test.ts` for the working registration and history test.

Each category provides its settings label, icon, sample and matching rule. The default rule checks the Bedrock file type against the category ID. Lower `order` values match first, with general JSON last. `balanced` and `artist` select opener IDs for Hybrid and Visual. The catalog checks opener support for the sample in settings and the actual target when opening.

For a custom model, return `{ component, createPane, ... }` from `load`. The factory still acquires the document. The Visual Editor in `features/json-form/ui/parts.ts` connects the form's commands and pauses it while hidden. Dialogue Studio in `features/dialogue/ui/definition.ts` also supplies initial view state and a preview context. Its `quiet` list lets the toolbar change without updating the whole studio.

### Several files or specialized resources

Use `defineEditor` and `editorParts` when the session owns more than one document, a binary resource or a preview. Flow edits an entity and its layout file. In `features/flow/ui/definition.ts` it declares how to open and restore the tab and when to load its code.

```ts
export const flowEditor = defineEditor({
  kind: 'flow',
  paneLifetime: 'close',
  tab: {
    icon: 'i-lucide-git-branch',
    titlePrefix: 'Flow',
    editable: true,
    restore: createFlowTab
  },
  openers: flowFileOpeners,
  keybindings: 'Flow',
  load: async () => (await import('./parts')).flowParts
})
```

In `ui/parts.ts`, describe what the session owns. The collection in `flowEditorResource.ts` lists both files as members and releases their handles when they are no longer in use.

```ts
const session = {
  kind: 'flow',
  createViewState: () => ({ ...flowEditorViewState() }),
  createSession(context) {
    const { sourceResource } = createSessionTools(context)
    return { resources: [acquireFlowResource(context.tab.path, context.resources, sourceResource)] }
  },
  controls: flowControlGroups,
  actionAdapter: flowActionAdapter
} satisfies SessionDefinition<FlowTab>

export const flowParts = editorParts({
  session,
  component: FlowEditor,
  createPane: flowPane
})
```

Use `satisfies` so TypeScript keeps the types of the resources, context and initial state. The component takes the model returned by `open`. The pane function can declare its parameter as `PaneFor<typeof session>`. See `flowPane` for waiting on a document with `isReady` and Texture for commands that update the toolbar through `state-change`. Use `documentParts` when the shared studio pane only needs a props mapping. Small editors can supply `parts` at startup and load just their component with `lazy`.

Use `paths` for additional file fields and `view` for other fields that distinguish two tabs of the same file. Validate stored values in `restore`, since recovery reads them from disk.

- `EditorGroupStore.openTab` in `app/workbench/tabs/editorGroups.ts` places tabs and replaces previews. The editor's `tab.reuse` can match the full view in the pane or the workspace, and `tab.refresh` updates a match in place. `tabGroups.ts` keeps each group's members and recent selection. The strip reads them from the same publication as the panes and tabs.
- Ask about a tab through `app/workbench/tabs/tabs.ts`, such as `isEditableTab(tab)`. Don't check its `kind` in the workbench.
- `app/workbench/editor/group.ts` is the editor group. It gets the session and releases it, and `pane.ts` opens the editor for it. A shared pane lasts as long as its session is shown, and the old pane closes before the new one opens, so that the new one reads what the old one saved.
- Create memos in the pane function and not in `open`, which runs in an effect. Hidden studios can't create memos there. Clean up what `open` creates with `onCleanup`.
- Read `pane.context()` in memos and effects, so that a new font size or connection doesn't create the editor again. In commands that continue after an `await`, check `pane.isCurrentNow()`.
- `pane.connect(handle)` gives the workbench the commands of the editor, such as `flush`. Report changes with `pane.emit`. Both do nothing once the pane is closed.
- Actions and toolbar controls get these commands as `pane()`, which is null until the editor has connected. Call it when the action runs, because the editor can connect after the action was created.

## Studios that stay open

Choose `paneLifetime` in the definition independently of how the editor loads. Use `shared` for the group’s common pane, `close` for a studio that closes after handing over pending input, or `keep` to retain its camera, selection, scroll position, open panels and unsaved input. `defineDocumentEditor` uses `keep`. The group provides `ViewShown` for each studio. `keptStudios.ts` saves state, flushes input and limits memory across groups.

- A hidden studio must not work when files change, and shows the latest files in its first frame after it returns. Only what has to be loaded again, such as a changed texture, comes later. Add new studios to `hiddenStudios.test.tsx`, which checks both.
- Values of a shared model that components follow are held for hidden studios by their owner. Resources use `resourcePort(read)`, others `heldWhileHidden(read)`. Event handlers and commands still read the current value.
- Wrap listeners for changed assets in `viewAssetListener`. It reports the last change of each file when the studio returns. Pause a `TapeReader` while the studio is hidden.
- Animations, timers and listeners on the window check `ViewShown`. Popups close with their view. Use `closesWithView` for dialogs, and cancel requests that would open something in `onViewHidden`.
- A text field saves its text when it loses the focus, which also happens when the studio is hidden.
- A pane can implement `park()`. Release drawing targets that the next frame can recreate, keep the last displayed image and return the bytes still held by the renderer. Count private buffers and offscreen images here. The workbench budgets DOM elements and displayed canvases separately. Leave out the document, which lives as long as its tab.
- The window caches the most recently hidden studios across all groups, up to eight and 256 MiB in total. A studio larger than the budget closes even if it is the only one hidden.
- A pane with pending input stays mounted outside the cache until its document accepts the input. A failed transfer gets one retry after 250 ms and another chance when a studio hides. A successful transfer keeps the pane's original place in hide order.

## Components

- Check the gallery (`pnpm dev:ui`) for an existing component first. If two places need a new one, add it to `packages/ui` and the gallery.
- Features that every editor needs belong in the shared editor code, such as `defineEditorPanels` and `app/workbench/editor/ui`.
- Show messages through the notification system, which code receives as a `NotificationSink`, usually named `toast`.
- Use our dialogs, menus, popovers and tabs instead of those of ui-sdk. They open faster.
- `packages/ui` contains presentation and interaction only. Commands, files and storage belong to the app.
- Use `Tooltip` instead of the HTML `title` attribute. A tooltip names the action in one to three words, such as `Reset`. Put context in `label` or `aria-label`, keys in `shortcuts` and explanations in visible text.
- Components that appear many times render one element. List their attributes and forward the rest with `applyRest` instead of `omit` and `{...rest}` (`salp/no-row-spread`). For a hint, use `hintRef(props)` as the `ref` instead of a `Tooltip`.
- Menus create their items when they open. Pass `groups` as an expression, not as the value of a memo that runs while the menu is closed.
- Define getters in the object literal under a fixed name. Chrome leaks the first getter that is added to an object with other properties through `get [name]()` or `Object.defineProperty`.
- Add a stored setting to `APP_PREFERENCES` in `app/settings/preferenceDefinitions.ts`. Define sections and groups in `app/settings/sections.ts`. Its kind determines its value type. Use `as const` on a fixed list of options to restrict the value to those choices. Set `desktopOnly` to hide the field in the browser.
- Shell buttons call `runAction` for commands without arguments. Shortcut storage and matching live in `app/shell/actions/keybinds.ts`. The commands of the app are in `app/shell/actions/`, one module per topic. Add a command to its topic and supply any new dependencies in the matching section of `app/session/actions.ts`. `useAppActions` joins them and recreates the list when a value that a topic reads directly changes. Read frequently changing state inside the functions of an action, such as `disabled` or `pressed`.
- Pass menu icons by name (`iconName`). Icons created in an event handler don't work.
- When you add a ref to a trigger button, keep the existing one: `[ownRef, attributes.ref]`. The menu is positioned with it.
- Wrap related menu buttons in a `MenuGroup` to switch between open menus on hover.
- Dialogs and menus restore focus when they close. Open a following one in `onAfterClose`.
- Call `claimFocus` before you focus something after an `await`, so that it doesn't take the focus from what the user is typing in.
- Use `FilePicker` instead of a hidden `<input type="file">`.
- Scroll lists with their `scrollTo`. `scrollIntoView` can scroll the whole page.
- `Tree` reuses rows while scrolling. The result of `renderRow` must follow its context, and local state must reset when the row shows another item. A `Tree` needs `rowDisabled` as well as `disabled` on its `TreeRow`.
- Tabs and lists call `onValueChange` only for user input, not when their items change.
- Use `draggable="false"` to make an image not draggable. The boolean has no effect.

## Styling

- In components with many instances, mark constant classes: `class={/*@static*/ styles.row}`. Other expressions create an effect.
- There, don't put conditions into component props. `state={props.flat ? 'hidden' : props.state}` creates a memo on each read. Use a function: `state={state()}`.
- Join class names with `classes(...)` from `@salplabs/ui` instead of passing a list or object to `class` (`salp/no-class-list`).
- Use Tailwind classes and the `--salp-*` colors. `packages/ui/src/styles.css` contains only theme values and animations. Don't import `@ui-sdk/core/web.css`.
- Use the text sizes and radii from the [UI README](../packages/ui/README.md#sizes).
- Hovered rows have a light fill, selected rows a subtle orange one. Selected text keeps its weight and color.
- Show keyboard focus with the shared focus colors, without outline or glow.
- Each group of editor tabs is its own `Surface`.
- Write labels in sentence case, without letter-spaced capitals.
- Use CSS animations and respect `prefers-reduced-motion`. Commands don't wait for animations, and dragging and resizing aren't animated.

## Checks

```sh
pnpm -C apps/ide typecheck
pnpm -C apps/ide test <file>
pnpm -C apps/ide test:lint      # incorrect use of Solid 2
pnpm -C apps/ide test:attribution     # slow or stuck async updates
pnpm -C packages/ui test              # *.production.test.tsx use Solid's production build
```

## Updating Solid or ui-sdk

- Solid's signals, renderer and compiler must have the same version, supported by `@ui-sdk/solid`.
- `@solidjs/signals` is patched, see `patchedDependencies` in `pnpm-workspace.yaml`. Remove the patch once `solidOrder.production.test.tsx` passes without it.
- Update `@ui-sdk/core` and `@ui-sdk/solid` together. Test pickers, menus inside dialogs, and tooltips in the gallery.
