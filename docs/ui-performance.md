# UI performance

Speed rules for the app (`apps/ide/solid`), the state behind it (`apps/ide/app`) and the components (`packages/ui`). The [text editor](../packages/pegea/docs/speed.md) and the [graph canvas](../packages/catena/docs/how-it-works.md) have their own.

## Goal

**Every click, key and scroll step shows its result in the next frame, at 120 Hz, in huge projects and while Minecraft runs.** Nothing works in the background unless something changed.

- A 120 Hz frame lasts 8.3 ms. That includes the browser's own work, not only our script.
- An animation keeps its length and its look. What counts is how soon its first frame comes and how long its slowest one takes.
- It has to hold in Chromium **and** WebKit, because the Mac and Linux apps use WebKit. Typing in a large file once cost far more there than Chromium suggested.
- Work follows what changed, never how much exists. Moving the selection updates two rows, not all of them.
- Closed UI costs nothing. Menus, palettes, tooltips and hidden panels create their content when they open.
- Features, keyboard access and screen reader support are never the price.

## Measure

`pnpm -C apps/ide bench:ui` opens a made-up project with 2,000 files in a real browser. In a fresh checkout, run `pnpm build:wasm --release` first. It reports these numbers and fails when one is above its limit in `apps/ide/bench/limits.json`. Limits only go down.

| Number     | What it is                                                                | Goal              |
| ---------- | ------------------------------------------------------------------------- | ----------------- |
| `response` | Main-thread time from the press to the first frame after its click or key | below 8 ms        |
| `frame`    | Main-thread time of the slowest frame after that, such as in an animation | below 8 ms        |
| `work`     | All main-thread time, with everything that follows                        | only what changed |
| `memory`   | What scripts allocate, because the garbage collector stops the app for it | only what changed |

It also limits what the app downloads to start, what it keeps in memory with a project open, and the main-thread time per second while nobody uses it.

- **While you work**, compare two builds with `--quick --only="switch tab" --against=/tmp/before --dist=/tmp/after`. `--against` runs both builds at the same time and checks no limits. A single build with `--quick` or `--browser=webkit` also skips the limits. The top of `apps/ide/bench/ui.mjs` explains all options. `apps/ide/bench/visual.mjs` measures the Visual Editor with a large entity.
- **Give numbers from before and after** with each change, taken in alternating runs. A computer whose clock has slowed down between actions takes about twice as long.
- **Count tests** next to the components check how many rows an action creates. They are exact and don't depend on how busy the computer is.

`--browser=webkit` runs the same actions in a WebKit that Playwright installed, on a Mac only. Its numbers are not those of the Mac app:

- It is newer than the WebKit of macOS, draws at 1x and 60 Hz, and has the language server in a worker instead of the native host.
- WebKit's own timeline leaves out 15 to 40 % of what the main thread needs for an action, so read its times as at least.
- Another process draws what WebKit records. The main thread is free meanwhile, but the user waits for both. `wait` is that second part for the first frame.

## Rules for fine-grained Solid

The [Solid rules](solid-frontend.md) apply everywhere. These are about speed.

- **Pass accessors and stores, not snapshots.** A component reads the field it shows. Publishing and `reconcile` are only for data that arrives as a whole, such as an answer from Rust.
- **Turn "is this the one?" into a lookup by key.** Use `createKeySet` for selected, focused, active, dirty and problem states, so that only the old and the new row update. One attribute that reads a shared value updates every row, because an element's attributes are set together.
- **No counters.** Track the value itself. Where an outside source can only say "changed", read it in one memo that compares its result.
- **A memo stops changes.** Use one where many inputs lead to a result that rarely changes, not for every small expression.
- **No spreads in rows.** A component that appears many times names its attributes. `omit`, `merge` and `{...rest}` are fine in a dialog.
- **Windowed lists reuse their rows.** Scrolling gives a row new data; it doesn't create a new row. Keep the memos and effects per row few, and let a change of selection reach only the row it leaves and the row it enters.
- **One per list, not one per row.** Listeners, tooltips, menus and hover buttons belong to the list.
- **Hidden views wait.** Read what changes often through `whileShown` where it enters a view. Only for what the view shows: a command reads the state itself. A hidden explorer updates only the number next to Open Editors and the marks of the file that changed.
- **The last studio stays parked** while another tab shows (`createGroupPanes`), so one that plays or listens on the window has to read `ViewShown`. Popups close with their view. A dialog about it says `closesWithView`, and `onViewHidden` drops a request whose answer would open something.
- **Draw when something changed.** A canvas asks for one frame when what it shows changes, and for the next one only while something moves. An outside object that changes with each frame reports the frame, and memos read it then. No polling.
- **A portal's `mount` reads one memo.** The portal takes its content out of the page and puts it back whenever something that `mount` reads changes, even if the target is the same.
- **Read layout once per frame, before writing.** Fixed-size rows and panels use `contain`, so the browser can skip the rest of the page.
- **Let the `ResizeObserver` measure first.** It reports a new element before the next paint, when the layout is ready anyway. A read in `onSettled` lays out the half-built page once more.
- **Don't switch an inherited property on a container.** `visibility`, `pointer-events`, `inert` and ordinary custom properties restyle everything inside. Use `clip-path` or `z-index`, or register the property with `inherits: false`. `content-visibility` is cheap to change in Chromium only: WebKit styles everything inside again, as with `display: none`. A popup gets its limits before it shows for the first time.
- **Fade a color where it shows.** `color` is inherited, so a transition on a container restyles everything inside with each frame. Put it on the label.
- **What opens as it mounts is made at once.** Give signals their open value at the start, instead of opening in an effect, which makes a second render and layout.

## Leave alone

- **Logs and chats** keep all their rows in the page. Rendering only the visible rows would break searching and selecting text, and a new line already costs about 1 ms with 2,000 lines.
- **Playheads and clocks** move ten times per second. Moving them with every frame would double the cost of playing.
- **Menus and panels stay in the page.** Drawing them with WebGPU would lose text input, focus and screen readers.
- **Solid and ui-sdk stay.** If a single ui-sdk part is too slow, replace that part, as we did for dialogs, menus and tabs.

Rows that are reused tell screen readers their position, but their order in the page differs from what you see once a tree has scrolled. Test with VoiceOver before a release.
