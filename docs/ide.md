# App development

How to change the app in `apps/ide`. Read the [Solid rules](solid-frontend.md) as well before you write components.

## Where things go

| To add               | Edit                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------ |
| A command            | An `IdeAction` from `utils/actions.ts`. Menus, toolbars, shortcuts and command search all use it |
| A way to open a file | `shared/fileOpeners.ts`. **Open With** uses the same list                                      |
| A setting            | `utils/idePreferences.ts`. Settings builds its control from the definition                       |
| A sidebar pane       | `utils/sidebarPanes.ts`, and its panel in `solid/panels/`                                        |
| A panel in an editor | `defineEditorPanels`. Change its size and visibility only through its layout controller          |
| A feature or studio  | `features/composeIdeContributions.ts`                                                            |

Paths are below `apps/ide/app`, except `solid/`, which is in `apps/ide`.

## Add an editor

Start from the existing editor closest to yours:

- **Flow** edits a text file. It shares that file, with its undo history, with the code editor. It draws with [Catena](../packages/catena) and shares the graphics card with it, too.
- **Texture** edits a binary file.
- **Model** edits several files as one.

Follow these rules:

- Load the editor lazily. What the app needs before that, such as the name, settings and **Open With** entry, goes in a small file that imports none of the editor.
- Put logic that doesn't need the app in a package such as `packages/editor-flow`.
- To change files that belong to another file, use `acquireLinkedFiles`. Never write them to disk yourself: they stay unsaved until the user saves and are part of the same undo step.
- Keep selection, scroll position and panel sizes in the view state, so they survive a restart. Salp opens the tab with its defaults if the saved view state has a different version.

## Projects

| Kind                          | Where   | Can Salp delete it?                      |
| ----------------------------- | ------- | ---------------------------------------- |
| Browser storage               | Web     | Yes                                      |
| In a linked library folder    | Web     | Yes, but never the library folder itself |
| Single folder the user opened | Web     | No, only remove it from the list         |
| Folder on disk                | Desktop | No, only remove it from the list         |

The browser may ask for permission again after a reload. That is normal, and the app has to handle a "no".

## Workspace recovery

The browser stores drafts in IndexedDB. A database upgrade replaces the recovery stores. The desktop app reads and writes only the shell's journal. Both keep one snapshot per window and refuse unsupported records. A window can take over another window's drafts only after the writer lock is free and the revision still matches.

## The Minecraft connection

The debugger and live reload share one connection to Minecraft, `MinecraftLink` in `crates/service/src/minecraft_link.rs`. The service decides about every reload by the project's **Reload after builds** setting and tells the debugger with a `ReloadEvent`:

| State     | Meaning                                                                                                                                                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sent`    | The command went to Minecraft, which never answers whether it worked. The debugger reloads source maps and binds breakpoints again. When the world is opened again, the connection drops, and the debugger joins again under the same session ID |
| `ran`     | The Dedicated Server reloaded, which Salp sees itself                                                                                                                                                                                            |
| `waiting` | Minecraft is still in its world 5 seconds after `reload all`. It is most likely paused in the background and reloads once its window is in front. Later builds don't ask again; the user can                                                     |
| `held`    | Scripts are paused. The strongest reload runs once they continue                                                                                                                                                                                 |
| `needed`  | The setting is off or asks first. **Reload Minecraft World** (Cmd/Ctrl+Shift+R) runs it                                                                                                                                                          |

- **Port:** Minecraft connects to 19155 (`MINECRAFT_LINK_PORT`), because VS Code's Minecraft debugger listens on the default 19144. The port is free while no open project builds into Minecraft and nobody debugs.
- **Several Salp processes:** one holds the port. Others, such as `salp dev` beside the app, find it through a private file in the live reload storage area and reload through it. The debugger and Performance both ask the holder for the port through `Holder::hand_over`. An idle holder yields automatically. An open world moves only after **Rejoin world**. The offer identifies the current world, even if a replacement loads the same packs. A holder that cannot identify its world must be updated or the world closed first. The holder releases its listeners before acknowledging the selected window. Other followers wait up to three seconds for that window to take the port. An active debugger or Performance viewer keeps priority until it stops. Background recording alone does not reserve the port. Builds follow the new holder and the CLI can listen again when the app quits.
- **Loading packs again:** only the host player may run `/reload all`, and commands from the debugger come from no player, so Salp sends `execute as @a run reload all`. Minecraft leaves the world and opens it by itself, which ends the connection. Builds before that load with it; builds after it, until the world is back, share one more reload. A world gets 10 seconds to load first, as it may have no player yet. Dedicated servers ignore the command, so the one Salp runs gets `/reload` instead.
- **Leaving the world:** **Leave World** in the footer follows Minecraft's own link `minecraft://?load=<world folder>` (`crates/world/src/open.rs`), which only leaves a world that is open. This works on Windows with one game connected. `front.rs` beside it gives the user's window the focus back when the game comes to the front. Builds and reloads leave the closing world alone.
- **Which games reload:** one that has a script module of the project loaded, on this computer. Without scripts, one whose world lists a pack of the project: Salp looks for open worlds that do, and there must be as many as unknown games. The user confirms any other with one manual reload, which lasts until another world opens. The Dedicated Server reloads itself.
- **Setup:** `crates/world/src/options.rs` turns on Attach Debugger on Load and Enable Client Diagnostics in `options.txt`. Minecraft writes its old settings back when it quits, so the change waits for that. Only the first counts as missing. The connection window, the debugger and Performance show the same next step, `MinecraftConnection` in `apps/ide/solid/minecraft`.
- **Performance:** the desktop app records the charts of every connected game on this computer while nobody watches (`Session::record` in `crates/service/src/debugger/connection/diagnostics.rs`): the last 2,400 ticks, at most 16 MB, as unread frames. The panel gets them with its first request and decodes them then. Tables aren't recorded. The CLI records nothing. After a handover, history starts when Minecraft reconnects to this app. Diagnostics carries the current rejoin offer, which expires when the world, holder or target changes.
- **Without a debugger**, the link resumes every world at once and continues any pause. A waiting debugger gets 15 seconds to set breakpoints. Stopping clears them and leaves the game connected.

## Good to know

- Vite only bundles the dependencies in `optimizeDeps.include`. Add a new CommonJS dependency there, or the desktop window can stay blank.
- After changing file types or their icons, run `pnpm -C packages/ide-runtime generate`.
- `SALP_CONTENT_LOG_DIR` sets the folder that content logs are read from. `SALP_COM_MOJANG_PATH` sets the `com.mojang` folder.

## Measure speed

- `window.__salpStartupScoreboard()` shows how long each part of startup took.
- Add `?worldPerf` or `?studioPerf` to the URL to see frame rate and draw calls.

## Try it by hand

Tests don't cover the browser's file access or the native window. After changing how projects open or save, check these:

1. Create a project, edit a file, save, build and reload the app.
2. Web: open a folder, take away the permission in the browser settings, and open it again.
3. Desktop: rename and delete files that have unsaved changes.
4. Cancel a build that never ends, such as a generator with an endless loop, and build again.
5. Switch projects while something is loading.
