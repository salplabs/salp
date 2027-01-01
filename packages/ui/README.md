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

## Choosing a component

Import from `@salplabs/ui` in the IDE and extensions. Inside the library, import the component file directly, such as `./button`, `./icon` or `./agent-panel`.

- Use `Menu` for a button, `ContextMenu` for a right click and `AnchoredMenu` for a point such as the caret. Use `TreeContextMenu` when the tree owns focus. It restores focus before running a closing command. Pass `groups` as an expression so closed menus can skip building their items.
- Use `SortableList` when arrow keys select rows. Use `ReorderList` and `ReorderHandle` for rows with their own controls. Both report the proposed order and the moved key with its old and new positions. The caller applies the order.
- Use `Tree` for virtual rows that can reuse elements. Use `TreeOutline` when the caller renders the hierarchy and its inline controls. Command results and trees share `createRowPool`. The combobox and metric table use `panelWindow` for a contiguous slice in DOM order.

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
pnpm -C packages/ui typecheck
pnpm -C packages/ui test
```
