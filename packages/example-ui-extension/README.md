# Example Notes extension

A small extension that uses only `@salplabs/ide-extension-api`, `@salplabs/ui` and Solid 2. Only the tests of the app use it. It isn't part of Salp.

It adds a sidebar, a window and the commands to open them. Both edit the same note, which the extension's storage keeps on this device. Its tests check what every extension relies on: turning it off removes its interface, and keeps the note.
