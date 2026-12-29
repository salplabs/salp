import { createTestActionRegistry } from '../../test/actionRegistry'
import { whenSettled } from '~/runtime/settled'
import { trackLifetimes } from '../../test/lifetimes'
import { createSignal } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'
import type { CommandBarDependencies } from './serviceContracts'
import type { WorkbenchCommandBarSnapshot } from './host'
import type { FeatureGroupView } from '../../app/shared/featureGroups'
import { useWorkbenchCommandBar } from './commandBarBridge'
import { vanillaResourcePath } from '@salpland/ide-runtime/vanilla-resource'
import { vanillaPacks } from '~/shared/vanillaPacks'

vi.mock('~/shared/vanillaPacks', () => ({
  vanillaPacks: { installedCatalog: vi.fn(async () => null) }
}))

/** The rows on show, as a palette would read them. */
const rows = (test: { bridge: { snapshot(): WorkbenchCommandBarSnapshot } }) => {
  const { items } = test.bridge.snapshot()
  return Array.from({ length: items.length }, (_, index) => items.at(index)!)
}

const newLifetime = trackLifetimes()

async function fixture(options: { open?: boolean; mode?: 'quickOpen' | 'commands' } = {}) {
  const registry = createTestActionRegistry()
  registry.register({ id: 'settings', title: 'Settings', category: 'Preferences', run() {} })
  registry.register({
    id: 'save',
    title: 'Save project',
    category: 'File',
    defaultKeybind: { key: 's', primary: true },
    run() {}
  })
  registry.register({ id: 'unavailable', title: 'Unavailable', disabled: true, run() {} })
  const replacementOpen = createSignal(false)
  const runAction = vi.fn(() => {
    replacementOpen[1](() => true)
  })
  const openFile = vi.fn()
  const openSymbol = vi.fn()
  const searchSymbols = vi.fn()
  const color = createSignal('#00aa00')
  const resolveIcon = vi.fn(() => ({ icon: 'i-mdi-code-json', color: color[0]() }))
  const featureGroups = createSignal<FeatureGroupView[]>([
    {
      key: 'feature:cow',
      label: 'demo:cow',
      category: 'Entities',
      categoryKey: 'entity',
      kind: 'entity',
      seedPath: 'BP/cow.json',
      members: [],
      memberViews: new Map(),
      memberGroupCounts: new Map(),
      paths: ['BP/cow.json']
    }
  ])
  const featureReady = createSignal(true)
  const mode = createSignal<'quickOpen' | 'commands'>(options.mode ?? 'commands')
  const open = createSignal(options.open ?? true)
  const page = {
    shell: { hasProject: true, dirtyCount: 0, ideActions: { registry, run: runAction } },
    command: {
      get open() {
        return open[0]()
      },
      set open(value: boolean) {
        open[1](value)
      },
      get mode() {
        return mode[0]()
      },
      set mode(value: 'quickOpen' | 'commands') {
        mode[1](value)
      },
      revision: 0,
      get featureGroups() {
        return featureGroups[0]()
      },
      get featureGroupsReady() {
        return featureReady[0]()
      },
      featureGroupsRevision: '1',
      featureGroupsLoading: false,
      featureGroupsError: null,
      refreshFeatureGroups: vi.fn(),
      openFeatureGroup: vi.fn(),
      commandFiles: Array.from({ length: 1000 }, (_, index) => `BP/entities/${index}.json`),
      commandFilesLoading: false,
      commandSymbols: [
        { name: 'Fox', path: 'BP/entities/fox.json', line: 7, column: 3, detail: 'entity' }
      ],
      commandSymbolsLoading: false,
      workspaceSymbols: [
        { name: 'Server ranked first', path: 'first.json', line: 2, column: 1 },
        { name: 'Other result', path: 'other.json', line: 1, column: 1 }
      ],
      workspaceSymbolsLoading: false,
      resolveProjectFileIcon: resolveIcon,
      searchWorkspaceSymbols: searchSymbols,
      openFile,
      openCommandSymbol: openSymbol
    }
  } satisfies CommandBarDependencies
  const scope = newLifetime()
  const errors = vi.fn()
  const bridge = scope.run(() => useWorkbenchCommandBar(page, errors))!
  await whenSettled()
  return {
    page,
    scope,
    bridge,
    runAction,
    replacementOpen,
    openSymbol,
    searchSymbols,
    resolveIcon,
    color,
    featureReady,
    featureGroups
  }
}

describe('command bar session bridge', () => {
  it('does not build the commands again while it is closed', async () => {
    const test = await fixture({ open: false })
    const title = vi.fn(() => 'Counted')
    test.page.shell.ideActions.registry.register({ id: 'counted', title, run() {} })
    test.featureReady[1](false)
    test.color[1]('#ffffff')
    await whenSettled()
    test.bridge.snapshot()
    expect(title).not.toHaveBeenCalled()
    test.bridge.commands.setCommandOpen(true)
    await whenSettled()
    test.bridge.snapshot()
    expect(title).toHaveBeenCalled()
  })

  it('keeps the closed snapshot empty and classifies only requested visible files without replacing rows', async () => {
    const test = await fixture({ open: false, mode: 'quickOpen' })
    const closed = test.bridge.snapshot().items
    expect(closed).toHaveLength(0)
    expect(test.resolveIcon).not.toHaveBeenCalled()
    test.bridge.commands.setCommandOpen(true)
    await whenSettled()
    const items = test.bridge.snapshot().items
    expect(items.length).toBe(1000)
    expect(test.resolveIcon).not.toHaveBeenCalled()
    test.bridge.commands.requestCommandFileIcon('BP/entities/0.json')
    test.bridge.commands.requestCommandFileIcon('BP/entities/0.json')
    test.bridge.commands.requestCommandFileIcon('not-a-result.json')
    await whenSettled()
    expect(test.bridge.snapshot().fileIcons).toEqual({
      'BP/entities/0.json': { icon: 'i-mdi-code-json', color: '#00aa00' }
    })
    expect(test.resolveIcon).toHaveBeenCalledTimes(1)
    test.color[1](() => '#00bb00')
    await whenSettled()
    expect(test.bridge.snapshot().fileIcons['BP/entities/0.json']?.color).toBe('#00bb00')
    expect(test.bridge.snapshot().items).toBe(items)
    test.bridge.commands.setCommandOpen(false)
    await whenSettled()
    expect(test.bridge.snapshot().items).toBe(closed)
  })

  it('uses the existing resolver for action filtering, symbol prefixes, and server-ranked project symbols', async () => {
    const test = await fixture()
    expect(rows(test).some(item => item.id === 'action:unavailable')).toBe(false)
    test.bridge.commands.setCommandQuery('save')
    await whenSettled()
    expect(rows(test).map(item => item.id)).toEqual(['action:save'])
    test.page.command.mode = 'quickOpen'
    test.bridge.commands.setCommandQuery('@ fox')
    await whenSettled()
    expect(test.bridge.snapshot().scope).toBe('symbols')
    expect(rows(test)[0]?.label).toBe('Fox')
    const symbolId = rows(test)[0]!.id
    test.bridge.commands.selectCommandItem(symbolId)
    expect(test.openSymbol).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Fox', line: 7, column: 3 })
    )
    await whenSettled()
    expect(test.page.command.open).toBe(false)
    test.bridge.commands.setCommandOpen(true)
    await whenSettled()
    test.bridge.commands.setCommandQuery('# query')
    await whenSettled()
    expect(test.searchSymbols).toHaveBeenCalledWith('query')
    expect(rows(test).map(item => item.label)).toEqual(['Server ranked first', 'Other result'])
  })

  it('loads and opens the selected feature from the feature search', async () => {
    const test = await fixture({ mode: 'quickOpen' })
    test.bridge.commands.setCommandQuery('. COW')
    await whenSettled()
    expect(test.page.command.refreshFeatureGroups).toHaveBeenCalledOnce()
    expect(test.bridge.snapshot().scope).toBe('features')
    expect(rows(test).map(item => item.label)).toEqual(['demo:cow'])
    test.bridge.commands.selectCommandItem('feature:cow')
    expect(test.page.command.openFeatureGroup).toHaveBeenCalledWith('feature:cow', 'BP/cow.json')
  })

  it('waits for project analysis before discovering features', async () => {
    const test = await fixture({ mode: 'quickOpen' })
    test.featureReady[1](false)
    test.bridge.commands.setCommandQuery('.')
    await whenSettled()
    expect(test.bridge.snapshot().loading).toBe(true)
    expect(test.page.command.refreshFeatureGroups).not.toHaveBeenCalled()
    test.featureReady[1](true)
    await whenSettled()
    expect(test.page.command.refreshFeatureGroups).toHaveBeenCalledOnce()
    await vi.waitFor(async () => {
      await whenSettled()
      expect(test.bridge.snapshot().loading).toBe(false)
    })
  })

  it('opens a replacement overlay only after the old palette has closed and released focus', async () => {
    const test = await fixture()
    test.bridge.commands.selectCommandItem('action:settings')
    await whenSettled()
    expect(test.page.command.open).toBe(false)
    expect(test.runAction).not.toHaveBeenCalled()
    expect(test.replacementOpen[0]()).toBe(false)
    test.bridge.commands.commandBarAfterClose()
    expect(test.runAction).not.toHaveBeenCalled()
    await whenSettled()
    expect(test.runAction).toHaveBeenCalledExactlyOnceWith('settings')
    await whenSettled()
    expect(test.replacementOpen[0]()).toBe(true)
  })

  it('drops queued actions when the palette reopens or its session is disposed', async () => {
    const reopened = await fixture()
    reopened.bridge.commands.selectCommandItem('action:settings')
    reopened.bridge.commands.commandBarAfterClose()
    reopened.bridge.commands.setCommandOpen(true)
    await whenSettled()
    expect(reopened.runAction).not.toHaveBeenCalled()
    const disposed = await fixture()
    disposed.bridge.commands.selectCommandItem('action:settings')
    disposed.bridge.commands.commandBarAfterClose()
    disposed.scope.dispose()
    await whenSettled()
    expect(disposed.runAction).not.toHaveBeenCalled()
    disposed.bridge.commands.setCommandOpen(true)
    await whenSettled()
    expect(disposed.page.command.open).toBe(false)
  })
})

it('derives type filters and icons from discovered features and combines toggles with search', async () => {
  const test = await fixture({ mode: 'quickOpen' })
  const cow = test.page.command.featureGroups[0]!
  test.featureGroups[1]([
    ...test.page.command.featureGroups,
    {
      ...cow,
      key: 'feature:item',
      kind: 'item',
      category: 'Items',
      label: 'demo:apple',
      seedPath: 'BP/items/apple.json'
    },
    {
      ...cow,
      key: 'feature:custom',
      kind: 'customMachine',
      category: 'Custom Machines',
      label: 'demo:machine'
    },
    { ...cow, key: 'feature:pig', label: 'demo:pig' }
  ])
  test.bridge.commands.setCommandQuery('.')
  await whenSettled()
  expect(test.bridge.snapshot().featureTypes).toEqual([
    { kind: 'entity', label: 'Entities', icon: 'i-mdi-minecraft', selected: false },
    { kind: 'item', label: 'Items', icon: 'i-mdi-sword', selected: false },
    expect.objectContaining({ kind: 'customMachine', label: 'Custom Machines', selected: false })
  ])
  expect(rows(test)[0]?.icon).toBe('i-mdi-minecraft')
  test.bridge.commands.setCommandFeatureType('item', true)
  await whenSettled()
  expect(rows(test).map(item => item.id)).toEqual(['feature:item'])
  test.bridge.commands.selectCommandItem(cow.key)
  expect(test.page.command.openFeatureGroup).not.toHaveBeenCalled()
  test.bridge.commands.setCommandFeatureType('entity', true)
  test.bridge.commands.setCommandQuery('. pig')
  await whenSettled()
  expect(rows(test).map(item => item.id)).toEqual(['feature:pig'])
  expect(test.bridge.snapshot().featureTypes).toHaveLength(3)
  test.bridge.commands.setCommandFeatureType('entity', false)
  await whenSettled()
  expect(rows(test)).toEqual([])
  test.bridge.commands.setCommandFeatureType(null, false)
  await whenSettled()
  expect(rows(test).map(item => item.id)).toEqual(['feature:pig'])
  test.bridge.commands.setCommandFeatureType('item', true)
  test.bridge.commands.setCommandOpen(false)
  test.bridge.commands.setCommandOpen(true)
  await whenSettled()
  test.bridge.commands.setCommandQuery('.')
  await whenSettled()
  expect(test.bridge.snapshot().items).toHaveLength(4)
})

it('ignores unavailable type selections when the discovered feature catalog changes', async () => {
  const test = await fixture({ mode: 'quickOpen' })
  test.bridge.commands.setCommandQuery('.')
  await whenSettled()
  test.bridge.commands.setCommandFeatureType('entity', true)
  await whenSettled()
  const cow = test.page.command.featureGroups[0]!
  test.featureGroups[1]([
    {
      ...cow,
      key: 'feature:custom',
      kind: 'customMachine',
      category: 'Custom Machines',
      label: 'demo:machine'
    }
  ])
  await whenSettled()
  expect(test.bridge.snapshot().featureTypes).toEqual([
    expect.objectContaining({ kind: 'customMachine', selected: false })
  ])
  expect(rows(test).map(item => item.id)).toEqual(['feature:custom'])
  test.bridge.commands.setCommandFeatureType('customMachine', true)
  await whenSettled()
  expect(test.bridge.snapshot().featureTypes?.[0]?.selected).toBe(true)
})

it('searches only the vanilla release the service selects', async () => {
  const version = { edition: 'stable' as const, version: '1.26.60.5', revision: 'a'.repeat(40) }
  vi.mocked(vanillaPacks.installedCatalog).mockResolvedValueOnce({
    version,
    files: [{ path: 'behavior_pack/entities/bee.json', size: 1 }]
  } as never)
  const test = await fixture({ mode: 'quickOpen' })
  test.bridge.commands.setCommandFileSource('vanilla')
  await whenSettled()
  expect(vanillaPacks.installedCatalog).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(rows(test))).toContain(
    vanillaResourcePath(version, 'behavior_pack/entities/bee.json')
  )
})

it('retires the project symbol search when switching to document symbols', async () => {
  const test = await fixture({ mode: 'quickOpen' })
  const stop = vi.fn()
  test.searchSymbols.mockReturnValue(stop)
  test.bridge.commands.setCommandQuery('#zombie')
  await whenSettled()
  expect(test.searchSymbols).toHaveBeenCalledWith('zombie')
  test.bridge.commands.setCommandQuery('@')
  await whenSettled()
  expect(stop).toHaveBeenCalledOnce()
})
