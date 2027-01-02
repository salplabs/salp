import { createTestActionRegistry } from '../../../test/actionRegistry'
import { whenSettled } from '~/shared/settled'
import { trackLifetimes } from '../../../test/lifetimes'
import { createSignal } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'
import type { CommandBarDependencies } from './commandBar'
import { buildFeatureGroups, type FeatureGroupView } from '~/workbench/tabs/featureGroups'
import { createCommandBar, type CommandBar } from './commandBar'
import { vanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import { vanillaPacks } from '~/vanillaPacks'

vi.mock('~/vanillaPacks', () => ({
  vanillaPacks: { installedCatalog: vi.fn(async () => null) }
}))

/** The rows on show, as a palette would read them. */
const rows = (test: { bar: CommandBar }) => {
  const items = test.bar.items()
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
  const [replacementOpen, setReplacementOpen] = createSignal(false)
  const runAction = vi.fn(() => {
    setReplacementOpen(() => true)
  })
  const openFile = vi.fn()
  const openRecent = vi.fn()
  const [libraryVisible, setLibraryVisible] = createSignal(false)
  const openSymbol = vi.fn()
  const searchSymbols = vi.fn()
  const [color, setColor] = createSignal('#00aa00')
  const resolveIcon = vi.fn(() => ({ icon: 'i-mdi-code-json', color: color() }))
  const [featureGroups, setFeatureGroups] = createSignal(
    buildFeatureGroups([
      {
        seedPath: 'BP/cow.json',
        seedIdentifier: 'demo:cow',
        members: [{ path: 'BP/cow.json', kind: 'entity', role: 'seed', identifiers: [] }]
      }
    ])
  )
  const [featureReady, setFeatureReady] = createSignal(true)
  const [mode, writeMode] = createSignal<'quickOpen' | 'commands'>(options.mode ?? 'commands')
  const [open, writeOpen] = createSignal(options.open ?? true)
  const commandFiles = Array.from({ length: 1000 }, (_, index) => `BP/entities/${index}.json`)
  const page = {
    shell: {
      hasProject: () => true,
      dirtyCount: () => 0,
      appActions: { registry, run: runAction },
      actionContext: () => ({})
    },
    library: {
      visible: libraryVisible,
      workspace: {
        catalogProjects: () =>
          ['Ruby Tools', 'Mob Arena'].map((name, index) => ({
            id: name,
            name,
            origin: 'opfs' as const,
            locationKey: `opfs:${name}`,
            createdAt: 1,
            lastOpenedAt: index,
            permission: 'granted' as const,
            valid: true
          }))
      },
      openRecent
    },
    command: {
      open,
      setOpen: writeOpen,
      mode,
      setMode: writeMode,
      features: {
        groups: () => featureGroups(),
        ready: featureReady,
        revision: () => '1',
        loading: () => false,
        error: () => null,
        refresh: vi.fn()
      },
      openFeatureGroup: vi.fn(),
      search: {
        commandFiles: () => commandFiles,
        commandFilesLoading: () => false,
        commandSymbols: () => [
          { name: 'Fox', path: 'BP/entities/fox.json', line: 7, column: 3, detail: 'entity' }
        ],
        commandSymbolsLoading: () => false,
        workspaceSymbols: () => [
          { name: 'Server ranked first', path: 'first.json', line: 2, column: 1 },
          { name: 'Other result', path: 'other.json', line: 1, column: 1 }
        ],
        workspaceSymbolsLoading: () => false,
        searchWorkspaceSymbols: searchSymbols,
        openCommandSymbol: openSymbol
      },
      resolveProjectFileIcon: resolveIcon,
      openFile
    }
  } satisfies CommandBarDependencies
  const scope = newLifetime()
  const errors = vi.fn()
  const bar = scope.run(() => createCommandBar(page, errors))!
  await whenSettled()
  return {
    page,
    scope,
    bar,
    runAction,
    replacementOpen,
    openRecent,
    setLibraryVisible,
    openSymbol,
    searchSymbols,
    resolveIcon,
    setColor,
    setFeatureReady,
    setFeatureGroups
  }
}

describe('command bar', () => {
  it('searches the projects while the Library shows', async () => {
    const test = await fixture({ mode: 'quickOpen' })
    test.setLibraryVisible(true)
    await whenSettled()
    expect(rows(test).map(item => item.label)).toEqual(['Mob Arena', 'Ruby Tools'])
    test.bar.setQuery('ruby')
    await whenSettled()
    expect(rows(test).map(item => item.label)).toEqual(['Ruby Tools'])
    test.bar.select('project:Ruby Tools')
    test.bar.afterClose()
    await whenSettled()
    await whenSettled()
    expect(test.openRecent).toHaveBeenCalledExactlyOnceWith('Ruby Tools')
  })

  it('does not build the commands again while it is closed', async () => {
    const test = await fixture({ open: false })
    const title = vi.fn(() => 'Counted')
    test.page.shell.appActions.registry.register({ id: 'counted', title, run() {} })
    test.setFeatureReady(false)
    test.setColor('#ffffff')
    await whenSettled()
    void test.bar.items()
    expect(title).not.toHaveBeenCalled()
    test.bar.show('commands')
    await whenSettled()
    void test.bar.items()
    expect(title).toHaveBeenCalled()
  })

  it('reads the features only for the feature search', async () => {
    const test = await fixture({ mode: 'commands' })
    const features = vi.spyOn(test.page.command.features, 'groups')
    void test.bar.items()
    test.bar.setQuery('save')
    await whenSettled()
    expect(rows(test).map(item => item.id)).toEqual(['action:save'])
    expect(test.bar.featureTypes()).toEqual([])
    expect(features).not.toHaveBeenCalled()
    test.bar.show('quickOpen')
    test.bar.setQuery('.')
    await whenSettled()
    expect(rows(test)).toHaveLength(1)
    expect(features).toHaveBeenCalled()
  })

  it('keeps the closed snapshot empty and leaves out how files look, which each row reads by itself', async () => {
    const test = await fixture({ open: false, mode: 'quickOpen' })
    const closed = test.bar.items()
    expect(closed).toHaveLength(0)
    expect(test.resolveIcon).not.toHaveBeenCalled()
    test.bar.show('quickOpen')
    await whenSettled()
    const items = test.bar.items()
    expect(items.length).toBe(1000)
    expect(test.resolveIcon).not.toHaveBeenCalled()
    const { fileIcon } = test.bar
    expect(fileIcon('BP/entities/0.json').color).toBe('#00aa00')
    test.setColor(() => '#00bb00')
    await whenSettled()
    expect(fileIcon('BP/entities/0.json').color).toBe('#00bb00')
    expect(test.bar.items()).toBe(items)
    test.bar.close()
    await whenSettled()
    expect(test.bar.items()).toBe(closed)
  })

  it('uses the existing resolver for action filtering, symbol prefixes, and server-ranked project symbols', async () => {
    const test = await fixture()
    expect(rows(test).some(item => item.id === 'action:unavailable')).toBe(false)
    test.bar.setQuery('save')
    await whenSettled()
    expect(rows(test).map(item => item.id)).toEqual(['action:save'])
    test.page.command.setMode('quickOpen')
    test.bar.setQuery('@ fox')
    await whenSettled()
    expect(test.bar.scope()).toBe('symbols')
    expect(rows(test)[0]?.label).toBe('Fox')
    const symbolId = rows(test)[0]!.id
    test.bar.select(symbolId)
    test.bar.afterClose()
    await whenSettled()
    expect(test.openSymbol).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Fox', line: 7, column: 3 })
    )
    expect(test.page.command.open()).toBe(false)
    test.bar.show('quickOpen')
    await whenSettled()
    test.bar.setQuery('# query')
    await whenSettled()
    expect(test.searchSymbols).toHaveBeenCalledWith('query')
    expect(rows(test).map(item => item.label)).toEqual(['Server ranked first', 'Other result'])
  })

  it('loads and opens the selected feature from the feature search', async () => {
    const test = await fixture({ mode: 'quickOpen' })
    test.bar.setQuery('. COW')
    await whenSettled()
    expect(test.page.command.features.refresh).toHaveBeenCalledOnce()
    expect(test.bar.scope()).toBe('features')
    expect(rows(test).map(item => item.label)).toEqual(['demo:cow'])
    const { key } = test.page.command.features.groups()[0]!
    test.bar.select(key)
    test.bar.afterClose()
    await whenSettled()
    expect(test.page.command.openFeatureGroup).toHaveBeenCalledWith(key, 'BP/cow.json')
  })

  it('opens a file only after the palette gave the focus back', async () => {
    const test = await fixture({ mode: 'quickOpen' })
    test.bar.setQuery('entities/12.json')
    await whenSettled()
    test.bar.select(rows(test)[0]!.id)
    await whenSettled()
    expect(test.page.command.open()).toBe(false)
    // An opening asks where the focus is. Before this, it would still find the palette.
    expect(test.page.command.openFile).not.toHaveBeenCalled()
    test.bar.afterClose()
    await whenSettled()
    expect(test.page.command.openFile).toHaveBeenCalledExactlyOnceWith('BP/entities/12.json')
  })

  it('waits for project analysis before discovering features', async () => {
    const test = await fixture({ mode: 'quickOpen' })
    test.setFeatureReady(false)
    test.bar.setQuery('.')
    await whenSettled()
    expect(test.bar.loading()).toBe(true)
    expect(test.page.command.features.refresh).not.toHaveBeenCalled()
    test.setFeatureReady(true)
    await whenSettled()
    expect(test.page.command.features.refresh).toHaveBeenCalledOnce()
    await vi.waitFor(async () => {
      await whenSettled()
      expect(test.bar.loading()).toBe(false)
    })
  })

  it('opens a replacement overlay only after the old palette has closed and released focus', async () => {
    const test = await fixture()
    test.bar.select('action:settings')
    await whenSettled()
    expect(test.page.command.open()).toBe(false)
    expect(test.runAction).not.toHaveBeenCalled()
    expect(test.replacementOpen()).toBe(false)
    test.bar.afterClose()
    expect(test.runAction).not.toHaveBeenCalled()
    await whenSettled()
    expect(test.runAction).toHaveBeenCalledExactlyOnceWith('settings')
    await whenSettled()
    expect(test.replacementOpen()).toBe(true)
  })

  it('runs an action although the palette also reports that it closed', async () => {
    const test = await fixture()
    // One turn, as in the palette: the closed state isn't published between the two.
    test.bar.select('action:settings')
    test.bar.close()
    test.bar.afterClose()
    await whenSettled()
    expect(test.runAction).toHaveBeenCalledExactlyOnceWith('settings')
  })

  it('drops queued actions when the palette reopens or its session is disposed', async () => {
    const reopened = await fixture()
    reopened.bar.select('action:settings')
    reopened.bar.afterClose()
    reopened.bar.show('commands')
    await whenSettled()
    expect(reopened.runAction).not.toHaveBeenCalled()
    const disposed = await fixture()
    disposed.bar.select('action:settings')
    disposed.bar.afterClose()
    disposed.scope.dispose()
    await whenSettled()
    expect(disposed.runAction).not.toHaveBeenCalled()
    disposed.bar.show('commands')
    await whenSettled()
    expect(disposed.page.command.open()).toBe(false)
    disposed.bar.show('quickOpen')
    await whenSettled()
    expect(disposed.page.command.mode()).toBe('commands')
  })
})

it('derives type filters and icons from discovered features and combines toggles with search', async () => {
  const test = await fixture({ mode: 'quickOpen' })
  const cow = test.page.command.features.groups()[0]!
  const like = (changes: Partial<FeatureGroupView>): FeatureGroupView =>
    Object.assign(Object.create(Object.getPrototypeOf(cow)), cow, changes)
  test.setFeatureGroups([
    cow,
    like({
      key: 'feature:item',
      kind: 'item',
      category: 'Items',
      label: 'demo:apple',
      seedPath: 'BP/items/apple.json'
    }),
    like({
      key: 'feature:custom',
      kind: 'customMachine',
      category: 'Custom Machines',
      label: 'demo:machine'
    }),
    like({ key: 'feature:pig', label: 'demo:pig' })
  ])
  test.bar.setQuery('.')
  await whenSettled()
  expect(test.bar.featureTypes()).toEqual([
    { kind: 'entity', label: cow.category, icon: 'i-mdi-minecraft', selected: false },
    { kind: 'item', label: 'Items', icon: 'i-mdi-sword', selected: false },
    expect.objectContaining({ kind: 'customMachine', label: 'Custom Machines', selected: false })
  ])
  expect(rows(test)[0]?.icon).toBe('i-mdi-minecraft')
  test.bar.setFeatureType('item', true)
  await whenSettled()
  expect(rows(test).map(item => item.id)).toEqual(['feature:item'])
  test.bar.select(cow.key)
  expect(test.page.command.openFeatureGroup).not.toHaveBeenCalled()
  test.bar.setFeatureType('entity', true)
  test.bar.setQuery('. pig')
  await whenSettled()
  expect(rows(test).map(item => item.id)).toEqual(['feature:pig'])
  expect(test.bar.featureTypes()).toHaveLength(3)
  test.bar.setFeatureType('entity', false)
  await whenSettled()
  expect(rows(test)).toEqual([])
  test.bar.setFeatureType(null, false)
  await whenSettled()
  expect(rows(test).map(item => item.id)).toEqual(['feature:pig'])
  test.bar.setFeatureType('item', true)
  test.bar.close()
  test.bar.show('quickOpen')
  await whenSettled()
  test.bar.setQuery('.')
  await whenSettled()
  expect(test.bar.items()).toHaveLength(4)
})

it('ignores unavailable type selections when the discovered feature catalog changes', async () => {
  const test = await fixture({ mode: 'quickOpen' })
  test.bar.setQuery('.')
  await whenSettled()
  test.bar.setFeatureType('entity', true)
  await whenSettled()
  const groups = buildFeatureGroups([
    {
      seedIdentifier: 'demo:machine',
      members: [{ path: 'BP/cow.json', kind: 'customMachine', role: 'seed', identifiers: [] }]
    }
  ])
  const machine = groups[0]!
  test.setFeatureGroups(groups)
  await whenSettled()
  expect(test.bar.featureTypes()).toEqual([
    expect.objectContaining({ kind: 'customMachine', selected: false })
  ])
  expect(rows(test).map(item => item.id)).toEqual([machine.key])
  test.bar.setFeatureType('customMachine', true)
  await whenSettled()
  expect(test.bar.featureTypes()[0]?.selected).toBe(true)
})

it('searches only the vanilla release the service selects', async () => {
  const version = { edition: 'stable' as const, version: '1.26.60.5', revision: 'a'.repeat(40) }
  vi.mocked(vanillaPacks.installedCatalog).mockResolvedValueOnce({
    version,
    files: [{ path: 'behavior_pack/entities/bee.json', size: 1 }]
  } as never)
  const test = await fixture({ mode: 'quickOpen' })
  // The project's own files don't need it.
  expect(vanillaPacks.installedCatalog).not.toHaveBeenCalled()
  test.bar.setFileSource('vanilla')
  await vi.waitFor(async () => {
    await whenSettled()
    expect(JSON.stringify(rows(test))).toContain(
      vanillaResourcePath(version, 'behavior_pack/entities/bee.json')
    )
  })
  expect(vanillaPacks.installedCatalog).toHaveBeenCalledTimes(1)
})

it('retires the project symbol search when switching to document symbols', async () => {
  const test = await fixture({ mode: 'quickOpen' })
  const stop = vi.fn()
  test.searchSymbols.mockReturnValue(stop)
  test.bar.setQuery('#zombie')
  await whenSettled()
  expect(test.searchSymbols).toHaveBeenCalledWith('zombie')
  test.bar.setQuery('@')
  await whenSettled()
  expect(stop).toHaveBeenCalledOnce()
})
