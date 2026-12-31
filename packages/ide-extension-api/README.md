# UI contributions for Salp extensions

User-facing guide: [Extension API](../../apps/site/content/docs/7.extensions/5.app-ui.md)
(published at `/docs/extensions/app-ui`).

Declare your entry point as `contributes.ui.path` in the shared extension
manifest. The entry exports `activate()` and is compiled into the app.
Import `useCommands`, `useSidebars` and `useWindows` to get the services
during activation; retain those service handles for later callbacks.
Contribution IDs are local to the extension. Renderers compose public
`@salplabs/ui` components. Commands use the canonical search and keybinding
settings, and sidebar docking follows the persisted shell layout.

Every registration returns an idempotent disposer and belongs to the activation.
Pass other subscriptions, timers or Solid roots to `own`. Activation may
return an additional disposer. Disabling/uninstalling retires the activation,
removes commands and rail entries, closes/removes its windows and views, and
releases owned work. Late activation cleanup is immediately released; retained
callbacks cannot reopen surfaces or write storage after unload. Reenabling uses
a new activation. Storage survives unload and is isolated by extension ID;
unavailable/corrupt browser storage falls back without blocking startup.

`createUiExtensionHost` is the host-side composition seam. `bind` installs the
current canonical sidebar port; the Solid workbench adapter forwards those
ports and observes contribution revisions. New optional host services are guarded
so a retained development session from before the API can continue after HMR.
A full reload activates new bundled definitions.

See `@salplabs/example-ui-extension` for a complete, separate example importing
only this package, Solid and the public UI library. Its Notes sidebar and window
share one draft. Tests cover activation rollback, unload, stale/late activation,
storage isolation, canonical command publication, docking and real UI disposal.

## Resources and settings

`useResources()` lists installed packs and files and opens readonly files.
`importFiles(pack, paths)` opens a host-owned destination review; existing files
are replaced only after explicit approval. `importFile(pack, path)` is the
single-file import-in-place action. Calls retire when the extension is disabled
or its host is replaced.

Use the shared `FileView` from `@salplabs/ui` for searchable, virtualized browsing.
Its entries use the explorer's `{ path, name, kind: 'file' | 'directory' }` shape.
Missing parent folders are derived automatically; callers receive selection,
open and context-menu callbacks without implementing tree interaction.

Settings links use a host-owned API rather than private workbench state:

```ts
useSettings().open({ section: 'vanilla', setting: 'vanillaVersion' })
```

`section` names a registered settings page; the optional `setting` highlights
its row. The method returns false when the extension is disabled, the host is
unbound, or the section is unavailable. `manifest's `icon`` supplies
the extension's appearance in the built-in section of Extensions.

Extensions can report background work with `useProgress().start({ label, icon,
 detail, completed, total })`. Update the returned task as work advances, then call
`finish()` or `fail(message)`. The footer morph panel shows all active tasks;
failed tasks remain available to inspect and dismiss. Closing a view does not
finish its tasks. Disabling the extension or replacing its host binding retires
its active indicators, and retained task handles cannot publish again.

Progress updates are coalesced to at most 20 publications per second during
steady work. The footer waits 300 ms before showing a new task, so quick actions
stay quiet; failures appear immediately. Use real item counts when available and
omit `total` for opaque phases. The last pending update is included if a task
fails, and completed tasks cancel their pending publication timer.

## Project files

`useFiles()` reads, writes, removes and opens files of the open project through
the host's canonical publication: a write applies all files or none and joins the
next build, and a remove moves to project Trash. `useFileActions()` and
`useFileOpeners()` contribute Explorer menu entries and Open With editors for
files matching their globs; an opener with `default: true` takes plain opens.
`useDialogs().confirm()` queues a host-rendered confirmation. Disabling an
extension answers its pending confirmations with `false` and aborts its calls.
