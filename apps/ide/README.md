# Salp app

The Solid 2 and Vite app that runs in the browser and, inside Tauri, on the desktop.

```sh
pnpm dev                 # browser, http://127.0.0.1:3000
pnpm dev:desktop         # desktop
pnpm build:ide           # production build in apps/ide/dist
```

Run these from the repository root. They build the WebAssembly and Bedrock data first.

- [App development](../../docs/ide.md): add commands, panels, settings and studios
- [Web deployment](../../docs/web-deployment.md) for Cloudflare previews and production
- [Solid rules](../../docs/solid-frontend.md): state, components and styling
