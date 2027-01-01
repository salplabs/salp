# UI performance

Goals, benchmarks and rules for the app (`apps/ide`) and the components (`packages/ui`). The [text editor](../packages/pegea/docs/speed.md) and the [graph canvas](../packages/catena/docs/how-it-works.md) have their own.

## Goals

Every click, key press and scroll step shows its result in the next frame at 120 Hz, in large projects and while Minecraft runs.

- A frame has 8.3 ms, including style, layout and paint.
- Animations are measured by the time to their first frame and by their slowest frame. Don't shorten them.
- The goals apply to Chromium and WebKit. The Mac and Linux apps use WebKit, which can be much slower for the same change.
- Work depends on what changed, not on how much exists. Moving a selection updates two rows.
- Closed menus, palettes, tooltips and hidden panels have no content and do no work. An idle app does nothing.
- Don't remove features, keyboard access or screen reader support for speed.

## Measure

`pnpm -C apps/ide bench:ui` opens a generated project with 2,000 files in a headless browser and compares each action with `apps/ide/bench/limits.json`. Run `pnpm build:wasm --release` once in a new checkout.

| Metric     | Definition                                                                      | Goal                       |
| ---------- | ------------------------------------------------------------------------------- | -------------------------- |
| `response` | Main-thread time from the input to the first frame after its click or key event | below 8 ms                 |
| `frame`    | Main-thread time of the slowest later frame                                     | below 8 ms                 |
| `work`     | Total main-thread time                                                          | proportional to the change |
| `memory`   | Bytes allocated by scripts, which cause garbage collection pauses               | proportional to the change |

It also limits the startup download, the memory with an open project, and main-thread time per second while idle.

- To compare two builds, use `--quick --only="switch tab" --against=/tmp/before --dist=/tmp/after`. Both run at the same time, without limits. Single builds with `--quick` or `--browser=webkit` skip the limits as well. All options are listed at the top of `apps/ide/bench/ui.mjs`.
- `apps/ide/bench/visual.mjs` measures the Visual Editor with a large entity.
- Report numbers from before and after a change, from alternating runs. CPU clock changes can double the results.
- Count tests next to the components check how many rows an action creates, independent of machine load.

`--browser=webkit` uses Playwright's WebKit and only runs on a Mac. It differs from the Mac app:

- It is newer than the WebKit of macOS, renders at 1x and 60 Hz, and runs the language server in a worker.
- WebKit's timeline omits 15 to 40 % of the main-thread time of an action, so its times are lower bounds.
- Painting happens in another process. `wait` is the time the first frame spends there.

## Solid

These rules extend the [Solid rules](solid-frontend.md).

- Pass accessors and stores instead of snapshots, so that a component only tracks the fields it shows. Use `reconcile` only for data that arrives as a whole, such as a response from Rust.
- Use `createKeySet` for selected, focused, active, dirty and problem states. Only the previous and the new row update. An attribute that reads a shared value updates every row, because the attributes of an element are applied together.
- Track values instead of change counters. If a source only reports that something changed, read it in a memo that compares the result.
- Use memos where many inputs produce a result that rarely changes, not for every expression.
- Don't use `omit`, `merge` or `{...rest}` in rows. They are fine in dialogs.
- Virtualized lists reuse rows and replace their data while scrolling. Keep the number of memos and effects per row low.
- Attach listeners, tooltips, menus and hover buttons to the list instead of each row.
- Read frequently changing state through `whileShown` in views that can be hidden. Commands read the state directly.
- Studios stay mounted while another tab is shown, until all hidden studios of the window together hold more than the limit in `keptStudios.ts`. They must not work meanwhile. See [Studios that stay open](solid-frontend.md#studios-that-stay-open).
- Request a canvas frame only when its content changes, and the next one only while something moves. An external object that changes each frame reports it, and memos read the object then.
- Read a single memo in the `mount` of a portal. Any change to a value it reads removes and reinserts the content, even if the target stays the same.
- Initialize signals of a popup with their open value. Opening it in an effect renders and lays it out twice.

## Layout and style

- Read layout once per frame, before writing. Use `contain` on rows and panels with a fixed size.
- Measure new elements in a `ResizeObserver`. It runs before the next paint, when layout is done. Reading in `onSettled` forces an extra layout.
- Don't change inherited properties on containers: `visibility`, `pointer-events`, `inert` and unregistered custom properties restyle all descendants. Use `clip-path` or `z-index`, or register the property with `inherits: false`.
- Changing `content-visibility` is only cheap in Chromium. WebKit restyles all descendants, as with `display: none`.
- Set the size limits of a popup before it is shown for the first time.
- `color` is inherited. Put color transitions on the label, not on its container.

## Decisions

- Logs and chats aren't virtualized, because that breaks find-in-page and text selection. Adding a line to 2,000 takes about 1 ms.
- Playheads and clocks update ten times per second. Updating them each frame would double the cost of playback.
- Menus and panels stay in the DOM. WebGPU rendering would lose text input, focus and accessibility.
- We keep Solid and ui-sdk, and replace single ui-sdk components if they are too slow.

Reused rows report their position to screen readers, but after scrolling a tree, the DOM order differs from the visual order. Test with VoiceOver before a release.
