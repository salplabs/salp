# Salp UI

Components, colors and animations of the Salp app and its extensions, built with Solid 2 and `@ui-sdk/solid`.

The gallery shows all components:

```sh
pnpm dev:ui              # http://127.0.0.1:3002
```

See the [Solid rules](../../docs/solid-frontend.md#components) for building and using components.

## Usage

Add this to the CSS of your app:

```css
@import 'tailwindcss' theme(static);
@import '@salplabs/ui/tailwind.css';
```

Set `jsxImportSource` to `@solidjs/web`.

Extensions ship their own compiled CSS, because the app doesn't know their Tailwind classes. They may use Salp's components and the `--salp-*` colors.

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

## Notes

- Controls are controlled. Pass the value and a callback.
- Only `createThemeScope(document)` writes theme colors to the page.
- Icons are included in the package. Their licenses are in `LICENSE-icons.txt` and `LICENSE-mdi.txt`.
- ui-sdk's F6 shortcut for toasts is disabled, because F6 pauses the script debugger.

## Checks

```sh
pnpm -C packages/ui check:architecture
pnpm -C packages/ui typecheck
pnpm -C packages/ui test
```
