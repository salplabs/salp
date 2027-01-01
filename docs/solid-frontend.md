# Solid rules

Rules for the app (`apps/ide`) and the component library (`packages/ui`), both written in Solid 2. For Solid itself, see `CHEATSHEET.md` in the installed `solid-js` package, its `solid-2.0` skill, and its `reactivity-diagnostics` skill for `[CODE]` warnings. Fix the cause of a warning instead of suppressing it.

Rules with a name in parentheses are enforced by a lint rule.

## State

- `app/` contains state and logic, `solid/` contains components. The components of a feature are in `app/features/<name>/ui/`. Nothing else in `app/` may import components (`salp/no-solid-in-app`).
- The other folders of `app/` are ordered by what they own: `project/` the open project and the library, `files/` opening, saving and closing files, `language/` the language service and diagnostics, `builds/` builds and exports, `minecraft/` devices and servers, `shell/` panels, settings and commands, `extensions/` installed extensions, `workbench/` tabs and editors. `app/session/` connects them.
- `app/session/createSession.ts` creates the modules of `app/session/`. Each owns its signals and returns getters and commands. Create a module after everything it uses, also in callbacks (`no-use-before-define`). If an earlier module has to react to a later one, let the later one subscribe to an event or register a handler. Components use the modules through `SessionContext`.
- Each file has one document, which all editors of the file share: its text, undo history, saved version and saves. Get it with `resources.acquireDocument(path)`, which loads the file, or find an open one with `documentAt(path)`. `missing` is true if the file doesn't exist yet. Moving a file keeps its document. Moving it to the path of another open document fails.
- A rename changes the path of an open file in one place, `openFiles.ts`. An editor resource gets the file with `resources.file(path)`, keeps that object and reads `file.path` each time, also after an `await`. `resources.acquireAt` finds the resource that is open for a path. If a resource has to do something after a rename, such as subscribing again, it implements `filesMoved`. `move` in `useIdeWorkspace.ts` also moves what isn't a resource: the tabs, the unsaved bytes and the remembered places.
- Save a document with `document.save()`. It passes itself to `saveText`, which writes the file or finds that somebody else has changed it, and then changes its own state with the result. `saveText` and `saveBytes` don't look for open documents. They report a failure by rejecting.
- `fileSync.ts` decides for texts and binary files what a save, a reload, a conflict, a restored draft or a new version on disk means. `documentResource.ts` and `binaryResource.ts` only supply how to read, compare and replace their contents. Of a document, `documentText.ts` has the text, `documentEdits.ts` the queue of edits with undo and redo, and `typingPause.ts` what waits until typing pauses. `subscribeBytes` reports changes on disk, and leaves out what editors publish.
- `app/utils/openProject.ts` opens, switches and closes the project. `documents.controller` is the open project with its unsaved files, running writes and abort signal. The next project gets a new one after the documents and the session of the previous one are closed. A new name or build mode changes it in place. `useProjectWorkspace` prepares the projects that it opens, and `useProjectCatalog` has the list of projects and linked folders.
- `app/files/` has one module for each step of an edit in a project: `useProjectOverlays` tells builds, diagnostics and previews about unsaved edits, and `useProjectSaves` writes files. `useProjectDocumentServices` connects them.
- `documents.unsavedWork` knows which files would be lost if tabs, files, folders or the whole project closed. `app/files/closing.ts` asks the user about them, with one dialog for everything that closes, deletes, reverts or replaces files. Before such a command, call its `withFileGuard` or `withDirtyGuard`. If a pane has input that no file takes, such as a draft, its `hasPendingEdits` has to return true, so that the dialog appears for it, too. `inputNow` returns that input, so that the dialog appears again if it changes after the user discarded it.
- `useIdeFileOpeners` decides which editor opens a file. What it uses is in `app/files/`: which open counts and may take the focus (`openRequests.ts`), the type of the file, the group and tab that show it, and going to a place in it.
- New editors call `sourceResource(path)` in their session factory. Pass `{ readsJson: true }` only if the editor uses `parsed`, since the JSON is parsed only while such an editor is open.
- `EditorServices` is all that editors get of the open project: its files, the contexts of the studios, formatting, and parsers. `app/session/editor.ts` creates it together with each `documents.controller`, also for the time without a project, and its calls fail once that controller ends. Read it from `resources.services` in the session factory and not later, because the next project gets new ones. `app/files/fileServices.ts` decides for each path whether it belongs to the project or to a file that was opened by itself. Creating and deleting files fails for the latter.
- A feature declares what its studios read in its contracts, by extending `EditorContexts`, and `featureContexts` creates it. Tests use `editorServices` for a few functions, or `provideProjectEditors` for all of them, connected as in the app.
- Components read a document with `resource.read()`, which keeps the last valid value while the JSON is invalid. Commands use `resource.snapshot()`, whose `parsed` is null in that case.
- Change a document with `resource.edit`. Its callback gets the current document and returns changes, a new text, or null to cancel. Use `commit` only to replace the whole text, with `{ allowInvalid: true }` for an incomplete draft.
- Return the getter of a signal and commands such as `close()`. Return the setter only if another module has to write the value.
- Pass components the model that owns the signals, such as `SourceControl`, and call `scm.busy()`. Use one signal per value, and `createStore` for forms. For state that resets with the project, use `createSignal(() => (revision(), null))`.
- Solid applies writes later. If a command has to read a value right after it was written, keep it in a `Cell`, or in the `EditorGroupStore` for tabs.
- If an object reads better than functions, such as for a row, use getters: `get title() { return thread().title }`. Don't spread or destructure it in setup code, because the copy doesn't update (`salp/no-state-copy`).
- Models expose the service they show, such as `ui.agent.stop(id)`. Don't wrap its methods or add command types to dispatch. Editor groups are called directly with typed actions (`salp/direct-editor-commands`).
- Write project files with the commands below, which also notify all listeners once:
  - `writeEntries` for imports, moves and deletions, `editProjectJson` for settings (`app/utils/projectFiles.ts`)
  - `createFilePlan` for several related files, with a rollback if a write fails, `prepareDraft` for edits that the user reviews first, `writeStudioFile` and `writeWorld` (`app/utils/filePlan.ts`)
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
- Test which values a change updates with `followChanges` in `solid/testState.ts`.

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

An editor consists of a folder in `app/features/` and one line in `solid/editors.ts`. The smallest one is `solid/extensions/definition.ts`. `app/features/flow` edits a file and loads its code late.

1. Add the type of its tab to `ContributedEditorTabs`. `editors.ts` doesn't compile until it lists an editor for that kind. A tab is plain data, because recovery stores it as it is.
2. Write a `SessionDefinition`. `createSession` gets the resources of a tab, and `actionAdapter` creates its commands.
3. Write the component. It takes one prop, `model`, whose type you choose.
4. Write the pane, a function that gets a `SessionPane` and returns `{ open }`. `open` makes the model. `isReady` delays it until the file has loaded. For an editor that only needs props, use `documentStudioPane(pane, () => props)`.
5. Connect the three with `editorParts({ session, createPane, component })`. It doesn't compile if the pane makes another model than the component takes.
6. Describe the editor with `defineEditor` in `definition.ts`. Its `tab` says what the workbench has to know before the editor has loaded: the icon, the fields with paths, and how to `restore` a stored tab. See `tabDefinition.ts` for all of it. This file is part of the startup bundle: pass a large editor as `load`, which imports its parts, and a small one as `parts` with a `lazy` component.

- Ask about a tab through `app/workbench/editor/tabs.ts`, such as `isEditableTab(tab)`. Don't check its `kind` in the workbench.
- `solid/runtime/editor/group.ts` is the editor group. It gets the session and releases it, and `pane.ts` opens the editor for it. A pane lasts as long as its session is shown, and the old pane closes before the new one opens, so that the new one reads what the old one saved.
- Create memos in the pane function and not in `open`, which runs in an effect. Hidden studios can't create memos there. Clean up what `open` creates with `onCleanup`.
- Read `pane.context()` in memos and effects, so that a new font size or connection doesn't create the editor again. In commands that continue after an `await`, check `pane.isCurrentNow()`.
- `pane.connect(handle)` gives the workbench the commands of the editor, such as `flush`. Report changes with `pane.emit`. Both do nothing once the pane is closed.
- Actions and toolbar controls get these commands as `pane()`, which is null until the editor has connected. Call it when the action runs, because the editor can connect after the action was created.

## Studios that stay open

A studio is an editor whose code loads on first use. If its `EditorPaneHandle` has `heldBytes`, it stays mounted while another tab is shown, and its camera, selection, scroll position, open panels and unsaved input stay with it. `solid/runtime/editor/groupPanes.ts` decides which ones stay and provides `ViewShown` for everything in them.

- A hidden studio must not work when files change, and shows the latest files in its first frame after it returns. Only what has to be loaded again, such as a changed texture, comes later. Add new studios to `hiddenStudios.test.tsx`, which checks both.
- Values of a shared model that components follow are held for hidden studios by their owner. Resources use `resourcePort(read)`, others `heldWhileHidden(read)`. Event handlers and commands still read the current value.
- Wrap listeners for changed assets in `viewAssetListener`. It reports the last change of each file when the studio returns. Pause a `TapeReader` while the studio is hidden.
- Animations, timers and listeners on the window check `ViewShown`. Popups close with their view. Use `closesWithView` for dialogs, and cancel requests that would open something in `onViewHidden`.
- A text field saves its text when it loses the focus, which also happens when the studio is hidden.
- `heldBytes` returns about how many bytes the studio holds besides its elements, its canvases and its document. When all hidden studios of the window hold more than the limit in `keptStudios.ts`, those shown longest ago close, and are built again from their saved state when they return. If `hasPendingEdits` is true, the studio first runs `flush`, and stays if that fails.

## Components

- Check the gallery (`pnpm dev:ui`) for an existing component first. If two places need a new one, add it to `packages/ui` and the gallery.
- Features that every editor needs belong in the shared editor code, such as `defineEditorPanels` and `solid/editor`.
- Show messages through the notification system, which code receives as a `NotificationSink`, usually named `toast`.
- Use our dialogs, menus, popovers and tabs instead of those of ui-sdk. They open faster.
- `packages/ui` contains presentation and interaction only. Commands, files and storage belong to the app.
- Use `Tooltip` instead of the HTML `title` attribute. A tooltip names the action in one to three words, such as `Reset`. Put context in `label` or `aria-label`, keys in `shortcuts` and explanations in visible text.
- Components that appear many times render one element. List their attributes and forward the rest with `applyRest` instead of `omit` and `{...rest}` (`salp/no-row-spread`). For a hint, use `hintRef(props)` as the `ref` instead of a `Tooltip`.
- Menus create their items when they open. Pass `groups` as an expression, not as the value of a memo that runs while the menu is closed.
- Define getters in the object literal under a fixed name. Chrome leaks the first getter that is added to an object with other properties through `get [name]()` or `Object.defineProperty`.
- The commands of the app are in `app/shell/appActions/`, one module per topic. `useIdeAppActions` joins them and recreates the list when a value that a topic reads directly changes. Read frequently changing state inside the functions of an action, such as `disabled` or `pressed`.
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
pnpm -C apps/ide test:solid-lint      # incorrect use of Solid 2
pnpm -C apps/ide test:attribution     # slow or stuck async updates
pnpm -C packages/ui test              # *.production.test.tsx use Solid's production build
pnpm -C packages/ui check:architecture
```

## Updating Solid or ui-sdk

- Solid's signals, renderer and compiler must have the same version, supported by `@ui-sdk/solid`.
- `@solidjs/signals` is patched, see `patchedDependencies` in `pnpm-workspace.yaml`. Remove the patch once `solidOrder.production.test.tsx` passes without it.
- Update `@ui-sdk/core` and `@ui-sdk/solid` together. Test pickers, menus inside dialogs, and tooltips in the gallery.
