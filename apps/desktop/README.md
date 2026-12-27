# Salp Desktop

Run `pnpm dev:desktop` from the repository root. It checks that port 3000 is
available and prepares WASM and Bedrock data before launching Tauri. The Tauri
hook stages native resources and starts Vite directly. Stop any existing browser
IDE dev server on port 3000 first.

The native shell saves window size, position, maximized state, and fullscreen
state on exit and restores them on launch using Tauri's window-state plugin.
Minimized state and visibility are not restored, so reopening the app always
opens a visible window. Persistence runs in Rust; no frontend plugin bindings or
additional IPC permissions are needed.

Release builds check GitHub releases for signed updates after launch; see
[desktop updates](../../docs/desktop-updates.md) for the release assets, signing
key and local rehearsal.

The native macOS icon is generated separately from the PWA icons. On macOS,
run:

```bash
pnpm --dir apps/desktop generate:macos-icon
```

This resizes `src-tauri/icons/icon.png` to the macOS 824px icon body, centers
it on a transparent 1024px canvas, and regenerates only
`src-tauri/icons/icon.icns`. It does not modify the PWA assets in
`apps/ide/public/` or the other Tauri icon files.
