import { render, fireEvent } from '@solidjs/testing-library'
import { screen, waitFor, within } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import {
  createUiExtensionHost,
  type FileReferences,
  type TabContribution
} from '@salplabs/ide-extension-api'
import { DependencyView } from '@salplabs/extension-feature-dependencies/dependency-view'
import { bundledUiExtensions } from '../../app/extensions/bundledUi'

const extension = bundledUiExtensions.find(item => item.manifest.id === 'feature-dependencies')!
const MAIN = 'BP/functions/main.mcfunction'
const START = 'BP/functions/demo/start.mcfunction'
const TICK = 'BP/functions/tick.json'
const range = (line: number, from: number, to: number) => ({
  start: { line, character: from },
  end: { line, character: to }
})
const link = (path: string, kind: string, value: string, line: number) => ({
  path,
  kind,
  exists: true,
  sites: [{ value, range: range(line, 9, 9 + value.length) }]
})
const references: Record<string, FileReferences> = {
  [MAIN]: {
    path: MAIN,
    kind: 'function',
    incoming: [link(START, 'function', 'main', 0), link(TICK, 'functionTick', 'main', 0)],
    outgoing: [link(START, 'function', 'demo/start', 1)],
    complete: false,
    coverage: 'Static references.'
  },
  [START]: {
    path: START,
    kind: 'function',
    incoming: [link(MAIN, 'function', 'demo/start', 1)],
    outgoing: [link(MAIN, 'function', 'main', 0)],
    complete: false,
    coverage: 'Static references.'
  }
}

async function setup() {
  const host = createUiExtensionHost()
  const opened: Array<{ tab: TabContribution; path: string }> = []
  // Project text files; `editText` reads and writes them in one step, as the
  // host does.
  const stored = new Map<string, string>()
  const files = {
    icon: () => ({ icon: 'i-lucide-file' }),
    read: vi.fn(async (_path: string, _signal: AbortSignal): Promise<Uint8Array | null> => null),
    write: vi.fn(async (_files: unknown, _signal: AbortSignal) => {}),
    editText: vi.fn(async (path: string, change: (current: string | null) => string | null) => {
      const current = stored.get(path) ?? null
      const next = change(current)
      if (next === null || next === current) return false
      await new Promise(resolve => setTimeout(resolve, 1))
      if ((stored.get(path) ?? null) !== current) throw new Error(`${path} changed`)
      stored.set(path, next)
      return true
    }),
    remove: vi.fn(async () => {}),
    open: vi.fn(async () => {})
  }
  const lookups = { get: vi.fn(async (path: string) => references[path]!) }
  const groups = { get: vi.fn(async (_path: string) => null) }
  host.bind({
    showSidebar: () => true,
    files,
    featureGroups: groups,
    references: lookups,
    tabs: {
      open: (tab, path) => {
        opened.push({ tab, path })
        return true
      },
      close() {}
    }
  })
  host.install(extension.manifest, extension.activate)
  await host.enable(extension.manifest.id)
  const keep = (path: string) =>
    host.runFileAction(
      host.fileActionsFor(path).find(action => action.title === 'Keep as Used')!.id,
      path
    )
  async function showUsages() {
    const usages = host.fileActionsFor(MAIN).find(action => action.title === 'Show Usages')!
    await host.runFileAction(usages.id, MAIN)
    const [{ tab, path }] = opened
    const view = render(() => tab.render({ path }))
    return { view, usages }
  }
  return { host, opened, files, lookups, groups, stored, keep, showUsages }
}

it('offers usages for functions and assets, and dependencies for definitions', async () => {
  const { host } = await setup()
  const titles = (path: string) => host.fileActionsFor(path).map(action => action.title)
  expect(titles(MAIN)).toEqual(['View Dependencies', 'Show Usages'])
  expect(titles('RP/textures/entity/cow.png')).toEqual(['Show Usages', 'Keep as Used'])
  // Only assets unused hints can mark are kept whole: an entity's members
  // have their own patterns.
  expect(titles('BP/entities/cow.json')).toEqual(['View Dependencies', 'Show Usages'])
  expect(titles('RP/animation_controllers/cow.json')).toContain('Keep as Used')
  // Extensions in any case, as the index classifies files.
  expect(titles('RP/textures/entity/Cow.PNG')).toEqual(['Show Usages', 'Keep as Used'])
  expect(titles('RP/sounds/mob/Moo.Ogg')).toContain('Keep as Used')
  // Files hints never mark offer no keep either.
  for (const path of [
    'RP/textures/ui/hud.png',
    'RP/textures/terrain_texture.json',
    'RP/sounds/sound_definitions.json'
  ])
    expect(titles(path), path).not.toContain('Keep as Used')
})

it('keeps an asset by adding its escaped path to salp.check.usedElsewhere once', async () => {
  const { keep, stored } = await setup()
  const kept = () => JSON.parse(stored.get('config.json')!).salp.check.usedElsewhere
  stored.set('config.json', '{"name":"demo"}')
  await keep('RP/textures/entity/cow.png')
  await keep('RP/textures/entity/cow.png')
  expect(kept()).toEqual(['RP/textures/entity/cow.png'])

  // Pattern syntax in a file name is escaped, not read as a member or glob.
  await keep('RP/textures/entity/cow#2*.png')
  expect(kept()).toEqual(['RP/textures/entity/cow.png', 'RP/textures/entity/cow\\#2\\*.png'])
})

it('keeps files one at a time so a quick repeat adds no duplicate', async () => {
  const { keep, stored } = await setup()
  stored.set('config.json', '{"name":"demo"}')
  await Promise.all([
    keep('RP/textures/entity/cow.png'),
    keep('RP/textures/entity/cow.png'),
    keep('RP/textures/entity/pig.png')
  ])
  expect(JSON.parse(stored.get('config.json')!).salp.check.usedElsewhere).toEqual([
    'RP/textures/entity/cow.png',
    'RP/textures/entity/pig.png'
  ])
})

it('lists callers, expands them one level at a time and stops at a cycle', async () => {
  const { showUsages, files, lookups } = await setup()
  const { view } = await showUsages()
  try {
    const tree = await screen.findByRole('tree', { name: 'Callers main.mcfunction' })
    expect(screen.getByText(/may use files at runtime/)).toBeTruthy()
    const start = within(tree).getByRole('treeitem', { name: START })
    within(tree).getByRole('treeitem', { name: TICK })

    fireEvent.click(start)
    flush()
    await waitFor(() => {
      flush()
      expect(lookups.get).toHaveBeenCalledWith(START, expect.anything())
      expect(within(tree).getByRole('treeitem', { name: `${MAIN}, recursive` })).toBeTruthy()
    })
    expect(within(tree).getByText('Recursive')).toBeTruthy()

    fireEvent.click(within(tree).getByRole('treeitem', { name: `main in ${START}` }))
    await waitFor(() =>
      expect(files.open).toHaveBeenCalledWith(
        START,
        { at: { line: 0, character: 9 } },
        expect.anything()
      )
    )

    fireEvent.click(screen.getByRole('radio', { name: 'Callees' }))
    flush()
    const callees = await screen.findByRole('tree', { name: 'Callees main.mcfunction' })
    expect(
      within(callees)
        .getAllByRole('treeitem')
        .map(item => item.getAttribute('aria-label'))
    ).toEqual([START])
  } finally {
    view.unmount()
  }
})

it('keeps nested rows when a refresh fails and clears the failure on the next refresh', async () => {
  const { showUsages, lookups } = await setup()
  const { view } = await showUsages()
  try {
    const tree = await screen.findByRole('tree', { name: 'Callers main.mcfunction' })
    const start = () => within(tree).getByRole('treeitem', { name: START })
    const toggle = async () => {
      fireEvent.click(start())
      flush()
      await Promise.resolve()
      flush()
    }
    await toggle()
    await waitFor(() => {
      flush()
      expect(within(tree).getByRole('treeitem', { name: `${MAIN}, recursive` })).toBeTruthy()
    })

    lookups.get.mockRejectedValueOnce(new Error('Offline'))
    await toggle()
    await toggle()
    await waitFor(() => {
      flush()
      expect(within(tree).getByText('Could not refresh: Offline')).toBeTruthy()
    })
    expect(within(tree).getByRole('treeitem', { name: `${MAIN}, recursive` })).toBeTruthy()

    // The next refresh clears the failure as soon as it starts.
    let answer!: (references: FileReferences) => void
    lookups.get.mockImplementationOnce(() => new Promise(resolve => (answer = resolve)))
    await toggle()
    await toggle()
    expect(within(tree).queryByText(/Could not refresh/)).toBeNull()
    answer(references[START]!)
  } finally {
    view.unmount()
  }
})

it('loads the dependency graph only once its view is shown', async () => {
  const { showUsages, groups } = await setup()
  const { view } = await showUsages()
  try {
    await screen.findByRole('tree', { name: 'Callers main.mcfunction' })
    expect(groups.get).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('radio', { name: 'Graph' }))
    flush()
    await waitFor(() => expect(groups.get).toHaveBeenCalledTimes(1))
    // Leaving and coming back, even before it loaded, keeps the one load.
    fireEvent.click(screen.getByRole('radio', { name: 'Callees' }))
    flush()
    fireEvent.click(screen.getByRole('radio', { name: 'Graph' }))
    flush()
    await screen.findByText('No connected files')
    expect(groups.get).toHaveBeenCalledTimes(1)
  } finally {
    view.unmount()
  }
})

it('asks again for references that failed once their mode is shown again', async () => {
  const { host, opened, lookups, showUsages } = await setup()
  lookups.get.mockRejectedValueOnce(new Error('The project index is still getting ready.'))
  const { view, usages } = await showUsages()
  try {
    await screen.findByText('Could not load references')
    fireEvent.click(screen.getByRole('radio', { name: 'Uses' }))
    flush()
    await screen.findByRole('tree', { name: 'Callees main.mcfunction' })
    expect(lookups.get).toHaveBeenCalledTimes(2)

    // Retry asks again without changing modes.
    view.unmount()
    lookups.get.mockRejectedValueOnce(new Error('Offline'))
    await host.runFileAction(usages.id, MAIN)
    const again = render(() => opened[1]!.tab.render({ path: opened[1]!.path }))
    try {
      await screen.findByText('Could not load references')
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      flush()
      await screen.findByRole('tree', { name: 'Callers main.mcfunction' })
      expect(lookups.get).toHaveBeenCalledTimes(4)
    } finally {
      again.unmount()
    }
  } finally {
    view.unmount()
  }
})

it('keeps the latest load when an earlier one for the same path fails later', async () => {
  // The first request for MAIN fails only after the path went to START and
  // back, so its failure must not replace the newer answer.
  let failFirst!: (cause: Error) => void
  const load = vi.fn(async (path: string) => references[path]!)
  load.mockImplementationOnce(
    () => new Promise<FileReferences>((_, reject) => (failFirst = reject))
  )
  const [path, setPath] = createSignal(MAIN)
  const files = { icon: () => ({ icon: 'i-lucide-file' }), open: vi.fn(async () => {}) }
  const view = render(() => (
    <DependencyView
      path={path()}
      mode="incoming"
      load={async () => null}
      references={load}
      files={files}
    />
  ))
  try {
    setPath(START)
    flush()
    await screen.findByRole('tree', { name: 'Callers start.mcfunction' })
    setPath(MAIN)
    flush()
    await screen.findByRole('tree', { name: 'Callers main.mcfunction' })
    failFirst(new Error('Offline'))
    await new Promise(resolve => setTimeout(resolve, 10))
    flush()
    expect(screen.queryByText('Could not load references')).toBeNull()
    expect(screen.getByRole('tree', { name: 'Callers main.mcfunction' })).toBeTruthy()
  } finally {
    view.unmount()
  }
})
