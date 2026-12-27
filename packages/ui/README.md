# Salp UI

The components, colors and animations of the Salp app and its extensions. Built on Solid 2 and `@ui-sdk/solid`, which handles keyboard, focus and popups.

The gallery shows every component:

```sh
pnpm dev:ui              # http://127.0.0.1:3002
```

The rules for building and using components are in the [Solid rules](../../docs/solid-frontend.md#components).

## Use it

Add this to the CSS of your app:

```css
@import 'tailwindcss' theme(static);
@import '@salpland/ui/tailwind.css';
```

Set `jsxImportSource` to `@solidjs/web`.

An extension has to ship its own compiled CSS, because the app can't know which Tailwind classes it uses. Use Salp's components and `--salp-*` colors in extensions, and nothing internal.

## Sizes

| Text              | Use for            |
| ----------------- | ------------------ |
| `text-4xs`, 9px   | Notes on a canvas  |
| `text-3xs`, 10px  | Counts and badges  |
| `text-2xs`, 11px  | Labels and details |
| `text-xs`, 12px   | Secondary text     |
| `text-ui`, 13px   | Everything else    |
| `text-sm`, 14px   | Emphasis           |
| `text-base`, 16px | Large inputs       |

| Corners      | Use for                    |
| ------------ | -------------------------- |
| `rounded-xs` | Markers and color swatches |
| `rounded-sm` | Tags and menu rows         |
| `rounded-md` | Buttons and inputs         |
| `rounded-lg` | Popups and alerts          |
| `rounded-xl` | Cards and dialogs          |

## Good to know

- Controls don't keep their own value. Pass the value and a callback.
- `createThemeScope(document)` is the only place that writes theme colors to the page.
- Icons are part of the package and work offline. Their licenses are in `LICENSE-icons.txt` and `LICENSE-mdi.txt`.
- The F6 shortcut of ui-sdk's toasts is off, because F6 pauses the script debugger.

## Check

```sh
pnpm -C packages/ui check:architecture
pnpm -C packages/ui typecheck
pnpm -C packages/ui test
```
