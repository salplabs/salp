# Salp Desktop

```sh
pnpm dev:desktop         # from the root of the repository
```

Builds the WebAssembly and the Minecraft data and starts Tauri. It uses port 3000, so stop `pnpm dev` first.

- The window restores its size, position and full-screen state, but not its visibility.
- Release builds check GitHub for signed updates. See [desktop updates](../../docs/desktop-updates.md).
- macOS has its own icon. `pnpm --dir apps/desktop generate:macos-icon` generates `src-tauri/icons/icon.icns` from `icon.png`.
