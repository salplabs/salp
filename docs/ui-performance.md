# UI performance plan

How we make everything around the editor as fast as [Pegea](../packages/pegea/docs/speed.md). It covers the app (`apps/ide/solid`), the state behind it (`apps/ide/app`) and the components (`packages/ui`). The flow editor is not part of it, because it is being rewritten.

## North star

**Salp feels native: 120 fps, even in huge projects and while Minecraft runs.** Every click, key and scroll step shows its result in the next frame. Nothing works in the background unless something changed.

- A 120 Hz frame lasts 8.3 ms. That includes the browser's own work, not only our script.
- An animation keeps its length and its look. We make each of its frames cheaper instead. So what counts is how soon the first frame comes and how long the slowest one takes, not the sum of all frames.
- It has to hold in Chromium **and** WebKit, because the Mac and Linux apps use WebKit.
- Speed comes before code size, but code and memory stay small.
- Breaking changes inside the repository are welcome. Losing features, keyboard access or screen reader support is not.

## Performance brief

The brief for Pegea, applied to Solid:

1. **Work follows what changed, never how much exists.** Moving the selection updates two rows, not all of them.
2. **Fix the structure first.** Add a cache only if no better structure exists.
3. **Update values, don't rebuild components.** Scrolling and switching reuse the elements that are already there.
4. **Closed UI costs nothing.** Menus, palettes, tooltips and hidden panels create their content when they open.
5. **Fewer allocations.** No copies of lists only to compare them again. Large lists use indices and typed arrays.
6. **Independent waits run in parallel.**
7. **Extend shared components.** No second tree, list or button.
8. **Limits only go down.** Raising one is a decision of its own.

## Where we are

`pnpm -C apps/ide bench:ui` reports four numbers for each action, and `limits.json` limits each of them:

| Number     | What it is                                                                | Goal              |
| ---------- | ------------------------------------------------------------------------- | ----------------- |
| `response` | Main-thread time from the press to the first frame after its click or key | below 8 ms        |
| `frame`    | Main-thread time of the slowest frame after that, such as in an animation | below 8 ms        |
| `work`     | All main-thread time, with everything that follows                        | see below         |
| `memory`   | What scripts allocate, because the garbage collector stops the app for it | only what changed |

It also limits what the app downloads to start, what it keeps in memory with a project open, and the main-thread time per second while nobody uses it.

The rest of this section is where we started: main-thread milliseconds of `work` per action on `main` (`9e420c8`), including the browser's own work. Measured with a real project of about 2,000 files and 8 tabs, in headless Chromium on an M1 that was kept busy so that its clock stays high. Most actions were measured in two runs, and the tab switch inside one folder in one. The targets are goals, not predictions.

| Action                             |     Now |      Target |
| ---------------------------------- | ------: | ----------: |
| Open and close the command palette | 151–162 | 16 (8 each) |
| Switch to a tab in another folder  |   52–54 |           8 |
| Switch to a tab in the same folder |      31 |           8 |
| Switch between sidebar panels      |   28–32 |           8 |
| Open and close a menu              |      21 | 10 (5 each) |
| Show or hide the sidebar           |   19–20 |           8 |
| Type in the palette                |   19–21 |           4 |
| Press an arrow key in the explorer |      11 |           2 |
| Show or hide the bottom panel      |     6–7 |           4 |
| Scroll the explorer, per step      | 4.3–4.5 |         1.5 |
| Move the mouse over explorer rows  |       4 |           1 |
| Move the caret in the editor       |   2.7–3 |         1.5 |
| Type in the editor                 | 1.3–1.4 |        keep |

On a computer whose clock has slowed down between actions, everything takes about twice as long. A tab switch is then around 110 ms.

Read the numbers with care:

- The desktop app and a computer with a busy graphics card are **not measured yet**. For WebKit see step 0.
- With the caret in the editor, the app used about 20 ms per second before we typed anything. That is subtracted from the typing row. Today it is about 4 ms, for a caret that blinks twice per second and for the garbage collector.

## Why it is slow

1. **The palette draws every result.** Our list shows about 13 rows. But ui-sdk doesn't see that list until it has mounted, so it first draws its own with all 2,000 files. A one-line trial in `CommandRoot` cut opening and closing from **153 to 79 ms**.
2. **The explorer rebuilds its rows.** Switching to a file in another folder scrolls the tree there, which throws away about 41 rows and creates 41 new ones. That is most of the 22 ms between the two tab rows above, so about 0.5 ms per row.
3. **Rows are deep.** Each explorer row consists of about 18 components, including its own tooltip and its own menu button. They pass their props on with `omit`, `merge` and `{...rest}`, and every read goes through all of these layers. One tab switch makes about 940,000 function calls, 740,000 of them inside Solid.
4. **One key touches every row.** An arrow key in the explorer sets about 1,760 attributes, because rows apply all their attributes again.
5. **A tab switch creates a new editor.** Each one builds a new `EditorView` with its panels, hover, completion and other language features, and throws the old one away.
6. **State is copied, published and compared again.** Services build plain snapshots, publish them, and `reconcile` then searches for what changed. This happens in `useShellState`, `useWindowModel`, `useNativeFeatureModel` and `AgentContext`, more than 20 places in total. Both sides use the same Solid signals today, so nothing needs that detour.
7. **Counters stand in for state.** Signals like `menuActionRevision` say that something changed, but not what. So everything that listens runs again.

## Rules for fine-grained Solid

These move to [Solid rules](solid-frontend.md) as the work lands.

- **Pass accessors and stores, not snapshots.** A component reads the field it shows. Publishing and `reconcile` are only for data that arrives as a whole, such as an answer from Rust.
- **Turn "is this the one?" into a lookup by key.** Use `createProjection` for selected, focused, active, dirty and problem states, so that only the old and the new row update.
- **No counters.** Track the value itself. Where an outside source can only say "changed", read it in one memo that compares its result.
- **A memo stops changes.** Use one where many inputs lead to a result that rarely changes, not for every small expression.
- **No spreads in rows.** A component that appears many times names its attributes. `omit`, `merge` and `{...rest}` are fine in a dialog.
- **Windowed lists reuse their rows.** Scrolling gives a row new data; it doesn't create a new row.
- **One per list, not one per row.** Listeners, tooltips, menus and hover buttons belong to the list.
- **Hidden views wait.** Read what changes often through `whileShown` where it enters a view. Only for what the view shows: a command reads the state itself.
- **Draw when something changed.** A canvas asks for one frame when what it shows changes, and for the next one only while something moves. An outside object that changes with each frame reports the frame, and memos read it then. No polling.
- **A portal's `mount` reads one memo.** The portal takes its content out of the page and puts it back whenever something that `mount` reads changes, even if the target is the same.
- **Read layout once per frame, before writing.** Fixed-size rows and panels use `contain`, so the browser can skip the rest of the page.
- **Let the `ResizeObserver` measure first.** It reports a new element before the next paint, when the layout is ready anyway. A read in `onSettled` lays out the half-built page once more.
- **Don't switch an inherited property on a container.** `visibility`, `pointer-events`, `inert` and ordinary custom properties restyle everything inside. Use `clip-path` or `z-index`, or register the property with `inherits: false`. `content-visibility` is cheap to change in Chromium only: WebKit styles everything inside again, as with `display: none`. A popup gets its limits before it shows for the first time.
- **Fade a color where it shows.** `color` is inherited, so a transition on a container restyles everything inside with each frame. Put it on the label.
- **What opens as it mounts is made at once.** Give signals their open value at the start, instead of opening in an effect, which makes a second render and layout.

## The work

Each step is its own pull request with numbers from before and after, taken in alternating runs.

### 0. Measure and lock in — done, except for the desktop app

`pnpm -C apps/ide bench:ui` opens a made-up project with 2,000 files in a real browser and fails if an action got slower than `apps/ide/bench/limits.json` allows. Count tests next to the components check how many rows an action creates. They are exact and don't depend on how busy the computer is.

`--browser=webkit` runs the same actions in a WebKit that Playwright installed, without a window. Its numbers are not those of the Mac app:

- It is newer than the WebKit of macOS, draws at 1x and 60 Hz, and has the language server in a worker instead of the native host.
- Times come from WebKit's own timeline, whose clock is not rounded. A slowdown of 5 ms shows as 5.0 to 5.2. But the timeline leaves out some of the browser's work: 15 to 40 % of what the main thread needs for an action, by the clock of macOS. So read them as at least.
- WebKit records what to draw, and another process draws it. The main thread is free meanwhile, but the user waits for both. `wait` is that second part for the first frame.

Still open: the same measurements in the desktop app, with the graphics card under load.

### 1. Command palette — done

- `createRowPool` keeps a fixed set of rows and gives them new data. Results are only turned into rows when they come into view, so 50,000 files cost the same as 20.
- `createFileSearch` searches one long text instead of one string per file.
- ui-sdk only knows the search field. The rows are plain elements, and agents still get the full list when they ask for it.
- The blurred backdrop covered the whole window even while the palette was closed. It now exists only while the palette is open.
- The palette's panel and its rows stay after closing, hidden, so opening it again creates nothing.
- Menus and the palette share one list of actions, which reads the clipboard, focus and selection only if an action asks for them.
- `animate.ts` runs animations with the browser's own API and replaces the `motion` library. Bundled icons only store their shape. The image codec for TGA and the agent's tool descriptions load when something needs them.

### 2. Lists and trees — done

One change in `packages/ui` for the explorer, search, source control, problems, outlines and settings.

- `VirtualTree` gives a fixed set of row elements new data. A row keeps its element while it is in view, and the one with the focus keeps it wherever the tree scrolls.
- One pass works out which row is selected, focused, expanded or the tab stop, packs that into one number per element and tells only the rows whose number changed.
- The hierarchy that screen readers get is four typed arrays instead of a tree of objects. Agents still get that tree when they ask for it.
- `TreeRow` is one flat template. Colors come from the row through CSS, so its parts don't have to know its state.
- A row that shows another file runs about 20 memos and effects. A tab whose file is in view only reaches the row it leaves and the row it enters.
- The icon registry loads the icons that it misses. Icons have no effect for that, and an icon that arrives reaches only those that miss one.
- Explorer rows stay the same objects until something about them changes, and opening a folder only makes rows for its files. An icon is resolved by the row that shows it, instead of being published in a list.

### 3. Buttons, tooltips and menus — done

These appear everywhere, so each saved layer counts many times.

- `buttonElement` is the one element behind `Button`, `IconButton`, `ToggleButton` and `ToolbarButton`. They call it instead of wrapping each other, and `Icon` is one element too.
- One hint serves the whole app. A trigger only remembers its text, and the page's listeners show it once the pointer or the focus rests there (`overlays/hint.tsx`).
- Menus build their entries when they open. Until then the menu bar only knows the names of its menus.
- The actions of the app are one list that is made once. Finding an action by its ID or by the pressed key is a lookup, where every key used to build and search all of them.
- An action asks for the state it needs. Before, one unsaved file or a new focus made every menu and sidebar button again.
- The items of the activity bar exist once. Each reads for itself whether it is active and which number it shows.
- The Mac menu is updated in a task of its own, at most twice per second while typing.

Step 8 replaced what was still ui-sdk's in menus and toolbars.

### 4. Tab switches — done

- An editor group has one text editor. It gives its elements, its buffers on the graphics card and the keyboard to one document after the other (`EditorView.open`). Selection, scroll position, folds and undo already belonged to the document or the tab.
- What belongs to a document is still made for each: its language features and commands. They are only objects, and an answer that comes late from a language server then never lands in another document.
- The view reads and writes the page only in the next frame, where the browser works out its layout anyway. Opening a document waits for no layout.
- The minimap stays as well. It follows the view to the next document in the frame that shows it (`OverviewStrip`).
- The new tab comes first. The explorer follows in the next frame (`inNextFrame`), as finding the row of a file in the tree costs as much as showing its text.
- A tab that was open before has its session at once. It used to show an empty pane in between, which threw the editor away.
- A new size of the editor no longer reads fonts and colors, or draws characters again.
- Visual editors leave the page along with their tab, and stop drawing. That was already so.

### 5. State without snapshots — done, except for JSON forms and the page

- `host.state` is one object of getters over the session's own signals. Nothing is published, copied or compared any more, so a component that reads a field follows that field alone.
- Explorer, sidebar panels, output, editor groups, agent, notifications and windows give their state the same way. A memo is only used where something is worked out.
- Rows and tabs live as long as what they show, and update in place. A changed tab reaches only that tab.
- The editor groups and tab groups still publish copies. An item with the same values stays the same object (`keepUnchanged`), so selecting a tab updates the two tabs it concerns.
- The agent session still publishes everything at once. `splitPublication` turns that into one value per field. Text that streams in changes the messages of its own thread, where it used to rebuild all threads and compare them twice. A thread's messages are prepared for display when something first shows them.
- `menuActionRevision` is gone. Actions follow the revision of the open editors directly.
- Commands keep their check that the project and file are still the same.

Two parts are left. JSON forms still use `useNativeFeatureModel`, and so does the flow editor, which is being rewritten. `useIdeIndexPage.ts` is as long as before: splitting it changes nothing for the user, so it belongs in a pull request of its own.

Moving the caret updates only the caret position, and a build tick only the elapsed time. `session/state.test.ts` checks both.

### 6. Panels and long content — done

- A sidebar view stays after its first use, parked in a hidden element. `SidebarPane` moves it, and tells it through `ViewShown` whether the user can see it. What enters a view and changes often goes through `whileShown`, which keeps the last value while the view is hidden: the items of every `VirtualTree`, the marks of explorer rows, what an agent thread does, and the text of a reply in the closed ⌘I panel.
- The explorer follows the active tab only while it shows. Going back to it for the same tab leaves it where it was scrolled.
- Agent replies: a token of the text is told apart by its place, so the block at the end grows in place and the ones before it are not touched.
- Logs and chats keep all their rows in the page. Measured in WebKit and Chromium with 2,000 log lines and 500 chat turns, a new line costs 1 ms or less and scrolling about nothing, so rendering only the visible rows would add code for no gain. It would also break searching and selecting text.
- Timelines and curves of the model studio read the playhead from a getter of its own. Before, each step of it built all rows again and compared them.
- Playheads and clocks move ten times per second. A change of the page costs more than a millisecond per frame, wherever it is, so moving them with every frame would double the cost of playing. A transform on a layer of its own did not make it cheaper.

Switching the sidebar view moves the two views and updates nothing in the hidden ones. Typing and opening files changes nothing in a hidden explorer but the number next to Open Editors and the marks of the file itself.

### 7. Quiet when idle — done, except for WebKit

- The particle studio and the material preview draw when something they show changed, and each frame only while something plays or the camera glides on. Pegea and the model viewer already did.
- The entity runtime of the model studio changes while the viewer draws, without a signal. The viewer reports its frames (`onRender`), and the panels read the runtime in memos that follow them. Five timers did that before, whether something moved or not.
- Toolbars and labels over a 3D view are a little more opaque instead of blurred. Dialogs and the palette still blur what is behind them, as they only exist while they are open.

An idle window uses less than half a millisecond of main-thread time per second, and `bench:ui` limits it to one. A shared frame scheduler would have nothing to do: no view asks for frames on its own any more, and a hidden one is not asked.

Still open: the same measurement in the desktop app.

### 8. The first frame — in progress

Every click and key shows its result within 8.3 ms of main-thread time.

- Dialogs, tabs, menus, hints, toasts, popovers, toolbars, form controls and collapsibles are small Solid components on the browser's own `popover`, focus and CSS transitions. Most of them mount several times faster than the ui-sdk parts they replace.
- A dialog no longer makes the page behind it `inert`, which restyled all of it.
- Popovers and menus are made and laid out once when they open.
- A parked sidebar view stays where it was and keeps its layout (`content-visibility`), so going back to it is a repaint in Chromium. In WebKit it is styled again.
- A tab, its studio and its panels show in one frame. What loads later has its place kept, so nothing on screen moves.
- A studio shows at once (`StudioOpening`): its loading state stays until its panels know what they list, so nothing arrives late and moves the rest.
- The last studio stays built while another tab shows (`createGroupPanes`), so going back costs one frame of 3 ms instead of 13. It waits like a hidden sidebar view: it takes in nothing from the group, draws nothing and leaves the keyboard alone. A studio that plays or listens on the window reads `ViewShown` for that.
- The content of a panel is made when it first shows, and stays from then on. A panel that also works while closed says so (`worksClosed`).
- Lists that know how tall they will be (`expectedHeight`) only make the rows that fit.
- Block and pack icons are encoded off the main thread.
- The explorer's dialogs load after the first paint. None of them shows before a click.
- The problems of a file share the texts they have in common. Parsing makes a new string for every rule, help and message, which took half of the memory of a project with 40,000 problems (30.7 MiB, now 16.5).
- A project has one index of its features by file, built once for each list. Not in a lazy memo: that forgets its value when nothing on screen reads it, so every menu would build it again.

Still above the goal in some runs: splitting the editor (7–10 ms) and opening the menu of a tab (8–9 ms, more the first time). Always above it is the slowest frame while a studio opens: 13–25 ms, more the first time, when the code loads as well. Only a JSON form stays below (5 ms). `bench:ui --only="open a texture studio"` measures it, and there is one such action per studio. A profiler ran along for these. Starting a build takes 3–4 ms. What is left there is mostly the number of elements, so it needs fewer of them.

## Order

| Order | Step      | Why                                                          |
| ----- | --------- | ------------------------------------------------------------ |
| Done  | 0, then 1 | Small, safe, and it fixes the slowest action                 |
| Done  | 2         | Biggest gain for tab switches, sidebar and explorer together |
| Done  | 3         | Makes every screen cheaper to create                         |
| Done  | 4         | Pegea's own changes have landed                              |
| Done  | 5         | Largest change; the count tests from step 0 protect it       |
| Done  | 6 and 7   | Build on all of the above                                    |
| Now   | 8         | What people notice first                                     |

Steps 2 and 3 change the same components, so do them one after the other.

## What we leave alone

- **Solid and ui-sdk stay.** The time goes into how we use them. If a single ui-sdk part can't reach its target, replace that part, as step 8 does.
- **The flow editor**, which is being rewritten.
- **Texture painting**, which already redraws only what changed.
- **Visual JSON forms** already show only the rows on screen. They gain from steps 2 and 3.
- **App start**, which was improved separately.
- **Drawing the UI with WebGPU.** Menus and panels need text input, focus and screen readers. The page can reach these targets.

## Risks

- **Focus and screen readers** in reused rows. Rows tell their position, but their order in the page differs from what you see once the tree has scrolled. Test with VoiceOver before a release.
- **Stale actions.** Live state always shows the current project, so only the check inside each command protects against acting on a closed one.
- **Chromium misleads.** Typing in a large file once cost far more in WebKit than Chromium suggested. Check each step in the Mac app.
