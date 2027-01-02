# `@salplabs/extension-sdk`

Build tool for Salp extensions. It compiles an extension's UI sources into a self-contained `extension.js` module and packages `manifest.json`, build hooks, themes, WebAssembly modules, and metadata files into an installable directory.

## Usage

```sh
salp-extension build <extension-dir> --out <output-dir>
```

The output directory is emptied before writing only if it is missing, empty, or already contains a `manifest.json` with the same `id`. Otherwise the command fails without deleting anything.

## Output layout

- `manifest.json`: copied from the source directory. When `contributes.ui.path` is set, the output manifest sets `contributes.ui.path` to `"extension.js"`.
- `extension.js`: single minified ES module with no static or dynamic imports. Dynamic `import()` calls (including Solid `lazy()`) are inlined. Exports:
  - `apiVersion`: `1`
  - `styles`: scoped CSS string (may be `""`)
  - `icons`: map of `i-<set>-<name>` to icon glyph data (`{ body, width, height, ... }`)
  - `activate`: extension activation function (required)
- Build hooks (`loaders`, `transformers`, `finalizers`, `rules`, `languages`): copied unchanged together with any local relative files they import. Salp bundles TypeScript hooks at load time.
- Themes, `.wasm` files, `README.md`, `LICENSE`, and `icon.svg`: copied if present. Tests, `node_modules`, Cargo sources, `package.json`, `tsconfig.json`, and `listing.json` are excluded.

## Shared modules

[`shared-modules.json`](./shared-modules.json) lists the modules and export names supplied by the host on `globalThis[Symbol.for('salp.ui-extension/1')]`:

- `solid-js`, `@solidjs/web`, `@solidjs/signals`: the client API and the helpers that the JSX compiler calls. Hydration and server rendering are left out.
- `@salplabs/ide-extension-api`: all hooks.
- `@salplabs/ui/graph-theme`: all exports.
- `@salplabs/ui`: curated controls and layout components only (no editors, terminals, or app shells).

Importing an unlisted name from a shared module fails the build. All other packages (for example `@salplabs/catena` or `@salplabs/json-source`) are bundled into `extension.js`.

## Styling and host container attribute

Write standard Tailwind utility classes and import `.css` files as usual. Utilities are compiled against Salp's theme tokens (`@salplabs/ui/tailwind.css`) without preflight and without `:root` theme declarations, so extensions follow the host's active theme and dark mode.

Every generated utility rule and imported `.css` rule is wrapped in `@scope ([data-extension="<id>"])` (with Tailwind utilities kept inside `@layer utilities`). This prevents an extension's rules from matching app elements or reordering the cascade for the app or other extensions.

### Host requirements

1. Mark every container that mounts an extension's UI (sidebar, window, or tab) with `data-extension="<id>"`, where `<id>` matches `manifest.json`.
2. Provide `OverlayMountContext` from `@salplabs/ui` around the extension tree (or mount portaled overlays into a container that also carries `data-extension="<id>"`). `Dialog` renders in place inside the container, whereas `Popover`, `Menu`, `ContextMenu`, `TreeContextMenu`, `Select`, and `Combobox` portal to `document.body` unless `OverlayMountContext` is present, in which case they render inside the scoped container in the browser top layer.

## Icons

Icon names are collected from `manifest.json`'s `icon` field and from extension sources (`i-<set>-<name>` literals and semantic UI icon props). Only icons from `lucide`, `mdi`, and `simple-icons` are emitted into `icons`, in the `IconData` format accepted by `@salplabs/ui`'s icon registry. Unknown names in those collections fail the build.
