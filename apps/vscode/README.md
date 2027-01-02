# Salp for VS Code

Edit Minecraft Bedrock add-ons with Salp. Get diagnostics, completions, hover
help and navigation in your project, then check or build it from VS Code.

![Bedrock commands and selectors highlighted in a function](media/functions.png)

## Build and playtest

Run these commands from the Command Palette.

| Command                                                         | What it does                                                                                                           |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **Salp: Check Project**                                         | Checks saved files, including unopened ones. Choose **Show Problems** to review findings without interrupting an edit. |
| **Salp: Build Project**                                         | Runs a one-off release build in the task terminal.                                                                     |
| **Salp: Start Dev Mode**                                        | Watches for saves and rebuilds with the dev profile. Follow the terminal prompts to choose a playtest target.          |
| **Salp: Stop Dev Mode**                                         | Stops the running watcher.                                                                                             |
| **Salp: Build with Profile** or **Start Dev Mode with Profile** | Picks a built-in profile or one defined under `salp.profiles` for this run.                                            |

![A translation missing an equals sign and project warnings in Problems](media/problems.png)

Save changes before checking. Run Check Project again to refresh the report after edits.
Live diagnostics continue as you type. In JSON and JSONC, Enter after a comma
or opening bracket starts a new line. Use **Trigger Suggest** (Ctrl+Space)
to request completions there.

## Get started

1. In VS Code 1.91 or newer, install Salp from the
   [Marketplace](https://marketplace.visualstudio.com/items?itemName=salplabs.salp-vscode).
   For editors without it, [download a VSIX file](https://salp.app/download#vscode) and run
   **Extensions: Install from VSIX…**. The extension includes the CLI and Bedrock data.
2. Open a trusted folder containing a Salp `config.json` at its root, or run
   **Salp: Create Project** to create and open a new project in its own window.
   Salp recognizes a project by its name and pack paths. JSON comments are fine.
3. Open an entity JSON file. Try completing a component name, hovering over a
   field, or pressing F12 on a reference. Open **Problems** for diagnostics.

Project support covers JSON, JSONC, `.material`, `.lang`, `.molang` and
`.mcfunction`. Molang and mcfunction also work as standalone files.
The extension requires a filesystem and a trusted workspace to run native code.

## Work with projects

Add each project root as a workspace folder. **Salp Projects** in Explorer
shows each configuration and its packs. Expand a pack to browse resources.
Each project has its own language server. Commands use the active editor's
project or ask you to choose when several projects are open.

**Salp: Export Add-on** builds the chosen profile and writes a `.mcaddon`.
The task terminal shows the output path.

Right-click a project in **Salp Projects** to check, build, start or stop Dev
Mode, export, or manage its extensions. These actions always use the selected
root, even when another project is open in the editor.

With a project file focused, press the two parts of a shortcut in sequence.

| Action         | Windows and Linux | macOS         |
| -------------- | ----------------- | ------------- |
| Check          | Ctrl+K Shift+C    | Cmd+K Shift+C |
| Build          | Ctrl+K Shift+B    | Cmd+K Shift+B |
| Start Dev Mode | Ctrl+K Shift+D    | Cmd+K Shift+D |
| Stop Dev Mode  | Ctrl+K Shift+X    | Cmd+K Shift+X |

## Project extensions

Use **Salp: Install Project Extension from Folder** to copy a trusted local
extension containing `manifest.json` into `salp/extensions/<id>`. Build hooks
can run code. Inspect the source first. Salp skips Git metadata and
`node_modules`, rejects symbolic links and leaves existing installations
alone. Configure loaders in `salp.build.loaders` when needed.

Use **Salp: Manage Project Extensions** to inspect a manifest or move an
installed folder to Trash. Remove any references in your configuration
when uninstalling.

## Troubleshooting

Click the Salp status item or run **Salp: Show Language Server Logs** to see
which executable started. Salp detects new or changed root configurations automatically.
Run **Salp: Restart Language Server** after replacing the CLI.

If startup fails, use **Open Settings** to correct the CLI path or **Retry**
after fixing permissions or installing matching Bedrock data. Changing one
folder’s CLI path leaves the other servers running.

To override the bundled CLI, set `salp.lsp.serverPath` to an executable path
or command name. For example, use `${workspaceFolder}/target/debug/salp`
for a build in the workspace. Changing the setting restarts the server.
The default looks for the bundled binary, then `salp` on PATH. An external
CLI needs its matching Bedrock data.

To work on [Salp's data](https://github.com/salplabs/data), run
`salp data dev` and set `salp.dataPath` to the file it prints. After each
save, the language server restarts with the new data.

## Development and packaging

Use Node.js 26.12.1. On Windows, first run
`node .github/scripts/fetch-crates.mjs` from the repository root. Then run
`cargo bedrock-data` and `cargo build --locked -p salp_cli` there, and
`pnpm install` and `pnpm build` in `apps/vscode`. Open that directory in VS Code and press F5. In development
mode only, the extension also looks for workspace debug and release builds
before searching PATH.

Run `pnpm package:platform` in `apps/vscode` on each target host. It
builds the release CLI and Bedrock bundle, checks version alignment, installs
locked dependencies and verifies a platform-specific VSIX.
`pnpm package` creates a portable client for users with an external CLI.
Neither command publishes anything.

Run `pnpm test:host` after packaging to exercise the VSIX in an isolated
VS Code window. `pnpm test:performance` measures startup and edits with
1,500 extra function files. Set `VSCODE_EXECUTABLE_PATH` to an installed
VS Code executable or allow the test runner to download stable VS Code.
