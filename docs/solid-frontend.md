# Solid rules

Rules for the app (`apps/ide`) and the components (`packages/ui`). The app uses Solid 2, which behaves differently from Solid 1.

The installed `solid-js` package explains Solid itself: `CHEATSHEET.md` lists every API and what changed from Solid 1, `skills/solid-2.0/SKILL.md` is a short introduction, and `skills/reactivity-diagnostics/SKILL.md` says how to fix each `[CODE]` warning. Coding agents get the last two as skills.

## State

- **`app/` holds state and logic, `solid/` holds components.** `solid/` imports `app/`, never the other way round (`salp/no-solid-in-app`).
- **One owner per file.** Components show documents, undo history and saves; they never keep their own copy. Use `resource.read()` in JSX and `resource.snapshot()` in a command. Change a document with `edit`, and use `commit` only for a whole new text.
- **Name both parts of a signal** where you make it: `const [busy, setBusy] = createSignal(false)` (`salp/no-signal-tuple`). Return `busy` and a command such as `close()`. Return the setter only if another module has to write the value.
- **Read signals where they are.** Give a component the model that owns the signals, such as `SourceControl`, and call `scm.busy()`. Don't add a layer that passes the same values on. Use one signal per value and `createStore` for a form. For state that starts over with a project, use `createSignal(() => (revision(), null))`.
- **Publish only what a command must read at once.** Solid applies a change later, so the owner of such a value keeps it and publishes it: `Cell` for one value, `EditorGroupStore` for the tabs.
- **Write getters for state that looks like an object.** Where an object reads better than functions, such as for a row or the shell's `state`, write getters: `get title() { return thread().title }`. In the setup of a component or hook, don't copy it with `{ ...state }` and don't destructure it: the copy never updates (`salp/no-state-copy`).
- **Call the service.** A model offers the service it shows (`ui.agent.stop(id)`) and has functions of its own only for what the service doesn't do. There is no list of command types to dispatch.
- **Look up by id in a map.** When rows, tabs or threads find something by id, make one `createMemo(() => new Map(…))` where the list lives. `list().find(…)` in a component searches the whole list for each reader.
- **Test what a change reaches.** `followChanges` in `solid/testState.ts` names every value that a change updated, so a new panel can check that nothing else did.
- **Keep list items the same object.** Make them with `mapArray` and a key, and give them getters, so that a change reaches one row and focus stays where it is.
- **Effects have two parts**, `createEffect(compute, apply)`. Read every value in `compute`. If you return a whole store and read its fields in `apply`, the effect won't run when they change.
- **Clean up in `onSettled`.** Return a cleanup function for every listener, timer and observer.
- **Read a JSX slot once.** To check whether a slot is filled and also render it, use `children(() => props.children)`. Each read can create the content again.
- **Load data with `createMemo(() => promise)`**, and show it inside `Loading` and `Errored`. Use `refresh` to try again. Give the memo a `loadingValue` if setup code reads it straight away.
- **After an `await`, check that the project and file are still the same**, or use `captureProjectOperation`. An answer for a closed file must never show up in the next one.
- **Use `createOptimistic` only for state you can undo.** Never show a file as saved before it is.
- **Publish long lists raw** (`markRaw`), and keep each item the same object until it changes. A store creates a signal for every field that someone reads. It also freezes what you put in, so class instances need `markRaw` as well.
- Never hide a Solid warning. It points to a bug.

## Loading

- Everything the workbench imports statically lands in the startup download, also through an `index.ts` that exports it again. Load what is only needed later with a dynamic import of its own module.
- Studios load when someone opens one. `apps/ide/build/checkWebBuild.mjs` fails the build if one ends up in the startup code.
- A service that startup doesn't need is a `createLatePart`, like the agent. It is null until its code is there, and a command waits for `load()`, so its first press works.
- Show a loading state only where something is loading, not over the whole app.
- Nothing may arrive late and move what is already on screen. Keep its place free, or show both together.

## Components

- Look in the gallery (`pnpm dev:ui`) before you build something new. Use the panel, popover or menu that exists instead of a copy. If two places need the same thing, add it to `packages/ui` and the gallery.
- What every editor needs belongs in the shared editor code, such as `defineEditorPanels` and `solid/editor`, not in one studio.
- Every message to the user goes through the one notification system. Code gets it as a `NotificationSink`, usually called `toast`.
- Our own dialogs, menus, popovers and tabs open faster than those of ui-sdk. Keep them, even where the `ui-sdk` skill says otherwise.
- `packages/ui` handles looks and interaction only. Commands, files and storage belong to the app.
- Use the shared `Tooltip`, never the HTML `title` attribute. A tooltip names the action in one to three words (`Reset`, not `Reset shortcut for Import files`). Put context in `label` or `aria-label`, keys in `shortcuts` and explanations in visible text.
- A component that appears many times is one element. Write its attributes by name and pass the rest on with `applyRest`, not with `omit` and `{...rest}` (`salp/no-row-spread`). For a hint, put `hintRef(props)` in its `ref` instead of wrapping it in a `Tooltip`.
- Menus make their items when they open. Pass `groups` as an expression, not as a value from a memo that runs while the menu is closed.
- Write a getter into the object literal, under a fixed name. If an object has other properties, don't add one with `get [name]()` or `Object.defineProperty`: Chrome never frees the first such getter, nor the view that it reaches.
- The list of app actions (`useIdeAppActions`) is only made again when something it reads directly changes. Put state that changes often into the functions of an action, such as `disabled` or `pressed`.
- In menus, pass icons by name (`iconName`). Icons created in an event handler don't work.
- When you add your own ref to a trigger button, keep the one it already has: `[ownRef, attributes.ref]`. Otherwise the menu opens in the wrong place.
- Put related menu buttons in a `MenuGroup`, so that hovering switches between open menus.
- A dialog or menu gives focus back when it closes. Open the next one in `onAfterClose`.
- What takes the focus after waiting asks `claimFocus` first, or the user's next words end up in it.
- Use `FilePicker` instead of a hidden `<input type="file">`.
- Scroll a list with `scrollTo` on the list itself. The browser's `scrollIntoView` can scroll the whole page.
- A `Tree` reuses its rows while it scrolls. What `renderRow` returns has to follow its context, and local state such as an open popover has to reset when the row shows another item.
- A `Tree` needs `rowDisabled` as well as `disabled` on its `TreeRow`.
- A tab or list must not call `onValueChange` because its items changed, only when the user picks one.
- To stop an image from being dragged, write `draggable="false"`. The boolean `false` does nothing.

## Styling

- In parts that a page has many of, mark a class that never changes: `class={/*@static*/ styles.row}`. Anything but a literal gets an effect otherwise.
- Don't write a condition into the property of a component there. `state={props.flat ? 'hidden' : props.state}` makes a new memo each time the component reads `state`. Call a function instead: `state={state()}`.
- Join class names with `classes(...)` from `@salplabs/ui`, not with a list or object in `class`. Solid splits those again each time it applies the attributes (`salp/no-class-list`).
- Use Tailwind classes and the `--salp-*` colors. `packages/ui/src/styles.css` holds only theme values and animations. Don't import `@ui-sdk/core/web.css`.
- Use the text sizes and corner radii listed in the [UI README](../packages/ui/README.md#sizes), not pixel values.
- Hovered rows get a light fill and selected rows a subtle orange one. Selected text doesn't become bold or orange.
- Show keyboard focus with the shared focus colors, not an outline or a glow.
- Each group of editor tabs is its own floating `Surface`. Don't put several groups on one.
- Labels are in sentence case. Don't use spaced-out capitals.
- Prefer CSS for animations and respect `prefers-reduced-motion`. A command must never wait for an animation. Dragging and resizing follow the pointer without any animation.

## Check

```sh
pnpm -C apps/ide typecheck
pnpm -C apps/ide test <file>
pnpm -C apps/ide test:solid-lint      # wrong use of Solid 2
pnpm -C apps/ide test:attribution     # slow or stuck async updates
pnpm -C packages/ui test              # *.production.test.tsx runs on the build of Solid that users have
pnpm -C packages/ui check:architecture
```

## Update Solid or ui-sdk

- Solid's signals, renderer and compiler must have the same version, and `@ui-sdk/solid` must support it.
- We patch `@solidjs/signals`, see `patchedDependencies` in `pnpm-workspace.yaml`. Try each new release without the patch: if `solidOrder.production.test.tsx` passes, delete the patch.
- Update `@ui-sdk/core` and `@ui-sdk/solid` together. Then try pickers, menus inside dialogs, and tooltips in the gallery.
