# App development

Development of the app in `apps/ide`. See the [Solid rules](solid-frontend.md) for components.

## Extension points

Paths are relative to `apps/ide/app`. The [Solid rules](solid-frontend.md#structure) list its folders. Installable UI extensions use `@salplabs/ide-extension-api` instead and load at runtime, see [Architecture](architecture.md#extensions).

| To add | Edit |
| --- | --- |
| A command | An `AppAction` in `shell/actions/actions.ts`, used by menus, toolbars, shortcuts and command search |
| A way to open a file | `files/fileOpeners.ts`, also used by **Open With** |
| A setting | Add a definition to `APP_PREFERENCES` in `settings/preferenceDefinitions.ts`. Settings creates the control from it |
| A sidebar pane | Put the model in its area and call `definePanel` in `ui/sidebar.tsx` there. Give it the activity item, model factory, lazy view and any badge. Add the definition to `session/workbench/sidebarPanels.ts` in navigation order. Explorer loads at startup. |
| An output tab | Export the view as the default in its area's `ui/` folder. Next to it, write an `OutputTab` with its label, scope, lazy import and any activity indicator. Add it to `session/workbench/outputTabs.ts` in tab order. |
| A panel in an editor | `defineEditorPanels`. Change size and visibility through its layout controller |
| An editor | `features/editors.ts`, and a folder for it in `features/` |

## Add an editor

The [Solid rules](solid-frontend.md#add-an-editor) describe the steps. Use the most similar editor as a template:

- Flow edits a text file and shares its document and undo history with the code editor. It renders with [Catena](../packages/catena).
- Texture edits a binary file.
- Model edits several files as one.

Rules:

- Load the editor dynamically. Keep what the app needs before that, such as its name, settings and **Open With** entry, in a separate module without imports of the editor.
- Put logic that doesn't depend on the app into a package, such as `packages/editor-flow`.
- Use `acquireLinkedFiles` to change related files. They stay unsaved until the user saves and are part of the same undo step. Don't write them to disk directly.
- Store selection, scroll position and panel sizes in the view state, which is restored after a restart. A view state with a different version is ignored.

## Projects

| Kind | App | Can Salp delete it? |
| --- | --- | --- |
| Browser storage | Web | Yes |
| In a linked library folder | Web | Yes, but not the library folder |
| Single folder opened by the user | Web | No, only remove it from the list |
| Folder on disk | Desktop | No, only remove it from the list |

The browser can ask for folder permission again after a reload, and the user can deny it.

## Workspace recovery

`useWorkspaceRecovery.ts` stores unsaved work 200 ms after the last edit and brings it back when the project opens. Its state is `closed`, `restoring`, `failed`, `recording` or `stopped`. Stored work only changes while it is `recording`, so a failed restore can be repeated.

Each window has its own copy of the unsaved work of a project and writes only that one. A copy has these parts:

| Part | Written when |
| --- | --- |
| One draft per file | The file has another revision, or the version on disk that the draft is based on changed |
| Layout: groups, tabs, open documents | It differs from the stored one |
| View state per tab | It differs from the stored one |

- **Closed windows:** a window takes over the copies of closed windows when it loads a project. They are locked first and deleted together with the first save, which stores everything.
- **Order:** the layout waits for the editors that are visible in it, so that none of them appears late. One that fails to load doesn't stop it. Then the files with a draft get it, and the hidden editors load in the background.
- **Drafts that can't be opened** stay stored until the user discards them.
- **Browser:** the parts are separate records in IndexedDB. Large texts are split, so an edit writes only the pieces it touches.
- **Desktop:** the shell keeps one journal per project, which is written as a whole if a part changed.
- **Other versions:** older formats are deleted. Newer or unknown records are kept, and recovery reports an error.

## Minecraft connection

The debugger and live reload share one connection, `MinecraftLink` in `crates/service/src/minecraft_link.rs`. The service handles each reload according to the project's **Reload after builds** setting and reports it to the debugger with a `ReloadEvent`:

| State | Meaning |
| --- | --- |
| `sent` | The command was sent. Minecraft doesn't confirm it. The connection drops when the world reopens, and the debugger reconnects with the same session ID |
| `ran` | The Dedicated Server reloaded |
| `waiting` | Minecraft is still in its world after 5 seconds, probably because it is paused in the background. It reloads when its window is focused. Later builds don't send another command, but the user can |
| `held` | Scripts are paused. The most extensive requested reload runs when they continue |
| `needed` | The setting is off or requires confirmation. **Reload Minecraft World** runs it |

- **Port:** Minecraft connects to 19155 (`MINECRAFT_LINK_PORT`). The default 19144 is used by VS Code's Minecraft debugger. The port is closed while no open project builds into Minecraft and no debugger runs.
- **Several Salp processes:** one process holds the port. Others, such as `salp dev` next to the app, find it through a private file and send reloads through it. The debugger and Performance request the port with `Holder::hand_over`. An idle holder releases it. While a world is open, the user has to choose **Rejoin world**. A running debugger or Performance view keeps the port until it stops.
- **Reloading packs:** only the host player can run `/reload all`, and debugger commands don't run as a player, so Salp sends `execute as @a run reload all`. Minecraft leaves the world and reopens it. Builds in the meantime share one more reload. Salp waits 10 seconds after a world opens, because it may not have a player yet. Dedicated servers ignore the command, so Salp sends `/reload` to its own.
- **Leaving the world:** **Leave World** opens `minecraft://?load=<world folder>` (`crates/world/src/open.rs`), which leaves the world if it is open. It only works on Windows with one connected game. `front.rs` restores the focus if the game takes it.
- **Games that reload:** local games that loaded a script module of the project. Without scripts, games whose world lists a pack of the project, if the number of such open worlds matches the number of unidentified games. Other games need one manual reload, which is valid until another world opens.
- **Setup:** `crates/world/src/options.rs` enables two debugger settings in `options.txt`. Minecraft overwrites the file when it quits, so the change is made afterwards.
- **Performance:** the desktop app records the charts of every connected game in the background (`crates/service/src/debugger/connection/diagnostics.rs`), up to the limits in that file. The CLI doesn't.
- **Without a debugger:** the link resumes worlds and pauses immediately. A waiting debugger has 15 seconds to set breakpoints.

## Development notes

- Add new CommonJS dependencies to `optimizeDeps.include`. Without it, the desktop window can stay blank.
- Run `pnpm -C packages/ide-runtime generate` after changing file types or their icons.
- `SALP_CONTENT_LOG_DIR` sets the folder of the content logs, `SALP_COM_MOJANG_PATH` the `com.mojang` folder.
- Serve a built app with `pnpm -C apps/ide preview`. Run `window.__salpStartupScoreboard()` in DevTools to see the duration of each startup phase.
- `?worldPerf` and `?studioPerf` in the URL show frame rate and draw calls.

## Manual tests

Browser file access and the native window aren't covered by automated tests. After changes to opening or saving projects:

1. Create a project, edit a file, save, build and reload the app.
2. Web: open a folder, revoke its permission in the browser settings, and open it again.
3. Desktop: rename and delete files with unsaved changes.
4. Cancel a build that doesn't end, such as a generator with an endless loop, and build again.
5. Switch projects while something is loading.
