# UI extension API

The app APIs available to extensions. The [public guide](../../apps/site/content/docs/7.extensions/6.app-ui.md) documents each call, and [`example-ui-extension`](../example-ui-extension) is an example.

UI extensions are built into `extension.js` with `@salplabs/extension-sdk` and aren't sandboxed.

## Rules

- Registrations belong to an activation. Each returns an idempotent function that removes it. Register timers, subscriptions and Solid roots with `own`.
- Deactivating an extension removes its commands, windows and running tasks and answers open prompts with `false`. Callbacks it kept can no longer open anything or write to storage. Its storage is kept.
- Get services such as `useCommands()` during activation.
- IDs and storage are scoped to the extension.
- The host asks before files are replaced, shows confirmations, and moves deleted files to the project's trash. `useFiles()` writes are atomic.
- Use the app's components: `FileView` for file lists, `useSettings().open()` for settings and `useProgress()` for background work, which is shown in the footer.

`createUiExtensionHost` is the app side of the API. `bind` connects it to the workbench.
