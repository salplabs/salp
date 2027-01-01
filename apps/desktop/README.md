# Salp Desktop

```sh
pnpm dev:desktop         # from the root of the repository
```

This needs port 3000, so stop `pnpm dev` first. It builds the WebAssembly and the Minecraft data, and then starts Tauri.

- The window remembers its size, place and full screen. It doesn't remember being hidden, so the app always opens a window you can see.
- Releases look for signed updates on GitHub. See [desktop updates](../../docs/desktop-updates.md).
- The icon for macOS is not the one of the web app. `pnpm --dir apps/desktop generate:macos-icon` makes `src-tauri/icons/icon.icns` from `icon.png`, and changes nothing else.
