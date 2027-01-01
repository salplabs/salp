# Solid rules

Rules for the app (`apps/ide`) and the component library (`packages/ui`), both written in Solid 2. For Solid itself, see `CHEATSHEET.md` in the installed `solid-js` package, its `solid-2.0` skill, and its `reactivity-diagnostics` skill for `[CODE]` warnings. Fix the cause of a warning instead of suppressing it.

Rules with a name in parentheses are enforced by a lint rule.

## State

- `app/` contains state and logic, `solid/` contains components. `app/` must not import `solid/` (`salp/no-solid-in-app`).
- `app/session/createSession.ts` creates the modules of `app/session/`. Each owns its signals and returns getters and commands. Memos may only read modules created before them. Components use them through `SessionContext`.
- Each file has one document, which all editors of the file share: its text, undo history, saved version and saves. Get it with `resources.acquireDocument(path)`, which loads the file, or find an open one with `documentAt(path)`. `missing` is true if the file doesn't exist yet. Moving a file keeps its document. Moving it to the path of another open document fails.
- New editors call `sourceResource(path)` in their session factory. Read project services from `resources.services` there and not later, because they change with the project. Pass `{ readsJson: true }` only if the editor uses `parsed`, since the JSON is parsed only while such an editor is open.
- Components read a document with `resource.read()`, which keeps the last valid value while the JSON is invalid. Commands use `resource.snapshot()`, whose `parsed` is null in that case.
- Change a document with `resource.edit`. Its callback gets the current document and returns changes, a new text, or null to cancel. Use `commit` only to replace the whole text, with `{ allowInvalid: true }` for an incomplete draft.
- Destructure signals where you create them: `const [busy, setBusy] = createSignal(false)` (`salp/no-signal-tuple`). Return the getter and commands such as `close()`. Return the setter only if another module has to write the value.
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
- In `createEffect(compute, apply)`, read all values in `compute`. Fields read in `apply` aren't tracked.
- Return a cleanup function from `onSettled` for listeners, timers and observers.
- Use `children(() => props.children)` if you read a slot more than once. Each read can create its content again.
- Load data with `createMemo(() => promise)` inside `Loading` and `Errored`, and retry with `refresh`. Set a `loadingValue` if setup code reads the memo immediately.
- Before the first `await` of a command, save its path and pack roots and call `captureProjectOperation`. Afterwards, check that the project and file are still the same. `createCreationDialog` does this for dialogs that create files. Render them in a `CreationWindow`.
- Use `createOptimistic` only for state that can be rolled back. Don't show a file as saved before it is.
- Publish long lists and class instances with `markRaw`. Stores create a signal for each field that is read and freeze their contents. Keep unchanged items identical.
- Test which values a change updates with `followChanges` in `solid/testState.ts`.

## Loading

- Static imports of the workbench end up in the startup bundle, including re-exports through an `index.ts`. Import optional parts dynamically from their own module.
- Studios are loaded when they are opened. `apps/ide/build/checkWebBuild.mjs` fails if one is part of the startup bundle.
- Use `createLatePart` for services that startup doesn't need. It is null until loaded, and commands wait for `load()`.
- Show a loading state only for the part that is loading.
- Content that arrives late must not move visible content. Reserve its space or show both together.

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
- `useIdeAppActions` recreates its list when a value it reads directly changes. Read frequently changing state inside the functions of an action, such as `disabled` or `pressed`.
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
