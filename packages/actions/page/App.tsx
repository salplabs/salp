import {
  ColorModeButton,
  Empty,
  FileView,
  Icon,
  Listbox,
  ListboxOption,
  SegmentedControl,
  SidebarFilterInput,
  Surface
} from '@salpland/ui'
import { createThemeScope } from '@salpland/ui/theme'
import type { CiVisual, CiVisuals } from '@salpland/protocol'
import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import banner from '../src/images/banner.svg?inline'
import { ChangeBadge, ChangeLetter, SIDES, type Change, type Mode, type Side } from './compare'
import type { Files } from './files'
import logo from '../src/images/logo.png?inline'
import { ModelCompare } from './model'
import { modelCounts } from './models'
import { ParticleCompare } from './particle'
import { SoundCompare } from './sound'
import { TextureCompare } from './texture'

const KINDS = {
  model: { title: 'Models', icon: 'box' },
  particle: { title: 'Particles', icon: 'sparkles' },
  texture: { title: 'Textures', icon: 'image' },
  sound: { title: 'Sounds', icon: 'volume-2' }
} as const
type Kind = keyof typeof KINDS
type Layout = 'list' | 'tree'
const LAYOUTS = [
  { value: 'list', label: 'List', icon: 'list' },
  { value: 'tree', label: 'Tree', icon: 'folder-tree' }
] as const

const MODES = {
  split: { value: 'split', label: 'Side by side', icon: 'columns-2' },
  slider: { value: 'slider', label: 'Slider', icon: 'chevrons-left-right' },
  pixels: { value: 'pixels', label: 'Changed pixels', icon: 'diff' }
} as const

const changeOf = (item: CiVisual): Change =>
  item.before === null ? 'Added' : item.after === null ? 'Removed' : 'Modified'

/** `RP/textures/a.png` as `a.png` and `RP/textures`. */
function split(name: string): { title: string; folder?: string } {
  const at = name.lastIndexOf('/')
  return at < 0 ? { title: name } : { title: name.slice(at + 1), folder: name.slice(0, at) }
}

/** Where each item is in the project. Several models of one file are in it like in a folder. */
function pathsOf(files: Files, items: readonly CiVisual[]): string[] {
  const own = items.map(item => {
    if (item.kind === 'model') {
      const look = (item.after ?? item.before)!
      return files.path(look.owner ?? look.geometry)
    }
    if (item.kind === 'particle') return files.path((item.after ?? item.before)!.definition)
    return item.name
  })
  const counts = new Map<string, number>()
  for (const path of own) counts.set(path, (counts.get(path) ?? 0) + 1)
  return own.map((path, at) => (counts.get(path)! > 1 ? `${path}/${items[at]!.name}` : path))
}

/** What of a model changed, and its size. */
function facts(files: Files, item: CiVisual): string[] {
  if (item.kind !== 'model') return []
  const { before, after } = item
  const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b)
  const parts =
    before && after
      ? [
          differs(before.geometry, after.geometry) && 'shape',
          differs(before.textures, after.textures) && 'texture',
          differs(
            [before.animations, before.animationControllers],
            [after.animations, after.animationControllers]
          ) && 'animations',
          differs(
            [before.owner, before.renderControllers],
            [after.owner, after.renderControllers]
          ) && 'definition'
        ].filter(part => part !== false)
      : []
  const [old, now] = [before, after].map(look => look && modelCounts(files, look))
  const count = (word: 'bones' | 'cubes') => {
    const [a, b] = [old?.[word], now?.[word]]
    return a === undefined || b === undefined || a === b
      ? `${b ?? a} ${word}`
      : `${a} → ${b} ${word}`
  }
  const changed = parts.length ? [`Changed ${parts.join(', ')}`] : []
  return [...changed, count('bones'), count('cubes')]
}

/** `where` is the path of the item's file. */
function Row(props: { item: CiVisual; where: string; value: string }) {
  const { title } = split(props.item.name)
  return (
    <ListboxOption
      value={props.value}
      label={title}
      class="flex h-6.5 min-w-0 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 outline-none transition-colors hover:bg-[var(--salp-state-hover)] focus-visible:ring-2 focus-visible:ring-[var(--salp-focus-outline)] focus-visible:ring-inset data-selected:bg-[var(--salp-surface-accented)] data-selected:text-[var(--salp-text-highlighted)]"
    >
      <Icon
        name={KINDS[props.item.kind].icon}
        size="sm"
        class="shrink-0 text-[var(--salp-text-muted)]"
      />
      <span class="max-w-3/4 shrink-0 truncate">{title}</span>
      <span class="min-w-0 flex-1 truncate text-2xs text-[var(--salp-text-muted)]">
        {split(props.where).folder}
      </span>
      <ChangeLetter change={changeOf(props.item)} />
    </ListboxOption>
  )
}

function Stage(props: { files: Files; item: CiVisual; mode: Mode; dark: boolean }) {
  // One stage shows one item, so its kind and sides never change.
  const { item } = props
  const sides = SIDES.filter(side => item[side] !== null)
  const looks = <Look,>(from: { before: Look | null; after: Look | null }) =>
    Object.fromEntries(sides.map(side => [side, from[side]])) as Partial<Record<Side, Look>>
  switch (item.kind) {
    case 'model':
      return (
        <ModelCompare
          files={props.files}
          looks={looks(item)}
          sides={sides}
          mode={props.mode}
          dark={props.dark}
        />
      )
    case 'particle':
      return (
        <ParticleCompare
          files={props.files}
          looks={looks(item)}
          sides={sides}
          mode={props.mode}
          dark={props.dark}
        />
      )
    case 'texture':
      return (
        <TextureCompare files={props.files} looks={looks(item)} sides={sides} mode={props.mode} />
      )
    case 'sound':
      return <SoundCompare files={props.files} looks={looks(item)} sides={sides} />
  }
}

export function App(props: {
  visuals: CiVisuals
  files: Files
  pr: { number: string; url: string; commit: string }
}) {
  const { items, omitted } = props.visuals
  const [index, setIndex] = createSignal(0)
  const [filter, setFilter] = createSignal('')
  const [layout, setLayout] = createSignal<Layout>('list')
  const [mode, setMode] = createSignal<Mode>('split')
  const [dark, setDark] = createSignal(matchMedia('(prefers-color-scheme: dark)').matches)
  const theme = createThemeScope(document)
  createEffect(dark, on => theme.apply({ mode: on ? 'dark' : 'light' }))
  onSettled(() => () => theme.dispose())

  const paths = pathsOf(props.files, items)
  const rows = createMemo(() => {
    const words = filter().trim().toLowerCase().split(/\s+/)
    const found = items.flatMap((item, at) => {
      const text = `${item.name} ${paths[at]}`.toLowerCase()
      return words.every(word => text.includes(word)) ? [{ item, at }] : []
    })
    return (Object.keys(KINDS) as Kind[]).flatMap(kind =>
      found.filter(({ item }) => item.kind === kind)
    )
  })
  const item = () => items[index()]!
  const byPath = new Map(paths.map((path, at) => [path, at]))
  const entries = paths.map(path => ({
    path,
    name: path.slice(path.lastIndexOf('/') + 1),
    kind: 'file' as const
  }))
  const modes = () => {
    if (item().kind === 'sound' || changeOf(item()) !== 'Modified') return []
    return item().kind === 'texture'
      ? [MODES.split, MODES.slider, MODES.pixels]
      : [MODES.split, MODES.slider]
  }
  // The choice stays for the next texture.
  const shownMode = (): Mode => (modes().some(({ value }) => value === mode()) ? mode() : 'split')

  return (
    <div class="flex h-dvh flex-col gap-2 bg-[var(--salp-surface-elevated)] p-2 text-ui text-[var(--salp-text)] md:flex-row dark:bg-[var(--salp-color-neutral-950)]">
      <Surface as="aside" variant="floating" class="flex shrink-0 flex-col md:w-72">
        <header class="relative isolate overflow-hidden bg-[#12161c] px-4 py-3 text-white md:py-4">
          <img
            src={banner}
            alt=""
            draggable="false"
            class="absolute inset-0 -z-10 size-full object-cover object-right"
          />
          <a
            href={props.pr.number ? 'https://salp.app' : props.pr.url}
            class="inline-flex items-center gap-2 rounded-sm text-ui font-semibold text-white/80 hover:text-white"
          >
            <img src={logo} alt="" draggable="false" class="size-6" />
            Salp
          </a>
          <h1 class="mt-2 text-xl leading-7 font-semibold tracking-tight md:mt-4">
            Before and after
          </h1>
          <a
            href={props.pr.url}
            class="mt-0.5 inline-flex items-center gap-1.5 rounded-sm text-xs text-white/70 hover:text-white"
          >
            <Show when={props.pr.number} fallback="← Back to the demo">
              <Icon name="git-pull-request" size="xs" />
              Pull request {props.pr.number}
              <span class="font-mono text-2xs">{props.pr.commit}</span>
            </Show>
          </a>
        </header>
        <div class="flex items-center gap-2 border-t border-[var(--salp-border)] p-2">
          <div class="min-w-0 flex-1">
            <SidebarFilterInput value={filter()} onValueChange={setFilter} />
          </div>
          <div class="w-14 shrink-0">
            <SegmentedControl
              label="Layout"
              value={layout()}
              options={LAYOUTS}
              onValueChange={setLayout}
            />
          </div>
        </div>
        <Show
          when={layout() === 'list'}
          fallback={
            <div class="flex min-h-0 pb-2 max-md:h-48 md:flex-1">
              <FileView
                label="Changed files"
                entries={entries}
                query={filter()}
                defaultExpanded
                selection={[paths[index()]!]}
                onSelectionChange={selected => {
                  const at = byPath.get(selected.at(-1) ?? '')
                  if (at !== undefined) setIndex(at)
                }}
                appearance={entry => {
                  const at = byPath.get(entry.path)
                  return at === undefined ? {} : { icon: KINDS[items[at]!.kind].icon }
                }}
                decorations={entry => {
                  const at = byPath.get(entry.path)
                  return at === undefined ? undefined : (
                    <ChangeLetter change={changeOf(items[at]!)} />
                  )
                }}
              />
            </div>
          }
        >
          <Show
            when={rows().length}
            fallback={
              <Empty
                variant="sidebar"
                icon="search"
                title="No matching files"
                description="Try another name or path."
                role="status"
              />
            }
          >
            <Listbox
              ariaLabel="Changes"
              value={String(index())}
              onValueChange={value => setIndex(Number(value))}
              class="flex min-h-0 flex-col gap-px overflow-auto px-2 pb-2 max-md:max-h-48 md:flex-1"
            >
              <For each={rows()}>
                {row => <Row item={row.item} where={paths[row.at]!} value={String(row.at)} />}
              </For>
            </Listbox>
          </Show>
        </Show>
        <Show when={omitted}>
          <p class="border-t border-[var(--salp-divider-color)] px-4 py-3 text-xs text-[var(--salp-text-muted)]">
            {omitted} more {omitted === 1 ? 'change doesn’t' : 'changes don’t'} fit on this page.
          </p>
        </Show>
      </Surface>
      <Surface as="main" variant="floating" class="flex flex-1 flex-col">
        <header class="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-[var(--salp-border)] px-4 py-3">
          <div class="min-w-0 flex-1 sm:basis-60">
            <div class="flex min-w-0 items-center gap-2">
              <h2 class="truncate text-sm font-semibold text-[var(--salp-text-highlighted)]">
                {split(item().name).title}
              </h2>
              <ChangeBadge change={changeOf(item())} />
            </div>
            <p class="mt-0.5 truncate text-xs text-[var(--salp-text-muted)] tabular-nums">
              {split(item().name).folder ??
                (facts(props.files, item()).join(' · ') || KINDS[item().kind].title)}
            </p>
          </div>
          <Show when={modes().length}>
            <div class="min-w-0 max-sm:order-last max-sm:w-full sm:w-88 sm:text-end">
              <SegmentedControl
                label="Compare"
                value={shownMode()}
                options={modes()}
                onValueChange={setMode}
              />
            </div>
          </Show>
          <ColorModeButton
            mode={dark() ? 'dark' : 'light'}
            onModeChange={next => setDark(next === 'dark')}
          />
        </header>
        <Show when={item()} keyed>
          {shown => <Stage files={props.files} item={shown} mode={shownMode()} dark={dark()} />}
        </Show>
      </Surface>
    </div>
  )
}
