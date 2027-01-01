# Extension API for the interface

What extensions may use of the app. The [public guide](../../apps/site/content/docs/7.extensions/5.app-ui.md) describes every call, and [`example-ui-extension`](../example-ui-extension) uses it.

Extensions with an interface are compiled into the app. This is not a sandbox.

## Rules

- **Everything an extension registers belongs to its activation.** Every registration returns a function that removes it and can be called twice. Timers, subscriptions and Solid roots go to `own`.
- **Turning an extension off takes everything back:** commands, windows, running tasks and open questions, which are answered with `false`. Callbacks it kept can't open anything or write to storage afterwards. Its storage stays.
- **Get services while activating,** for example `useCommands()`, and keep them for later.
- **IDs are local to the extension.** So is its storage.
- **The host does what users have to trust.** It asks before files are replaced, shows confirmations, and moves removed files to the project's trash. `useFiles()` writes all files or none.
- **Extensions use the app's own parts:** `FileView` for lists of files, `useSettings().open()` for settings and `useProgress()` for work in the background, which appears in the footer after a moment.

`createUiExtensionHost` is the side of the app. `bind` connects it to the workbench.
