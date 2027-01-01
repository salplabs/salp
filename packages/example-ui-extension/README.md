# Example Notes extension

An example extension that uses `@salplabs/ide-extension-api`, `@salplabs/ui` and Solid 2. It is only used in the app's tests and isn't shipped.

It adds a sidebar, a window and commands to open them. Both edit the same note in the extension's storage. The tests check that deactivating the extension removes its UI and keeps the note.
