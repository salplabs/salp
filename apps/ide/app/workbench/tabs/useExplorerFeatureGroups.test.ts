import { createProjectLifetime } from '~/project/projectOperation'
import { whenSettled } from '~/shared/settled'
import { createEffect, createSignal } from '@solidjs/signals'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import type { FeatureGroup, OpenedProject } from '@salplabs/ide-runtime/protocol'
import { createLifetime } from '~/shared/owner'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'
import type { IdeDocuments } from '~/files/useIdeDocuments'
import {
  createEditorDefinitionRegistry,
  workbenchSessionDefinitions
} from '../../../test/editorRegistry'
import { TabHost } from '~/workbench/editor/tabHost'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { useFeatureTabProject, type FeatureTabOpenScope } from './featureTabProject'
import { useExplorerFeatureGroups } from './useExplorerFeatureGroups'
import { openTabGroupView } from './savedTabViews'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})
const group = (name: string, shared = 'RP/textures/shared.png'): FeatureGroup => ({
  seedIdentifier: `demo:${name}`,
  seedPath: `BP/entities/${name}.json`,
  members: [
    {
      path: `BP/entities/${name}.json`,
      kind: 'entity',
      role: 'seed',
      identifiers: [`demo:${name}`]
    },
    { path: `RP/entity/${name}.json`, kind: 'clientEntity', role: 'client', identifiers: [] },
    { path: shared, kind: 'texture', role: 'texture', identifiers: [] }
  ]
})
function setup(groups: FeatureGroup[] = [group('cow')]) {
  const scope = createLifetime()
  const documents = useIdeWorkspace([], {
    tabHost: new TabHost({ registry: createEditorDefinitionRegistry(workbenchSessionDefinitions) })
  }) as IdeDocuments & ReturnType<typeof useIdeWorkspace>
  const readText = vi.fn(async () => '{}')
  const exists = vi.fn(async (_path: string) => true)
  const opened = {
    id: 'project',
    locationKey: '/project',
    fs: { readText, exists }
  } as unknown as OpenedProject
  const workspace = createTestProjectWorkspace<OpenedProject | null>(opened)
  const owner = {},
    pane = documents.focusedGroupId()
  let revision = '1',
    navigation = 0
  const [revisionState, setRevisionState] = createSignal(revision)
  const listGroups = vi.fn(async () => groups)
  const openFile = vi.fn(
    async (
      path: string,
      paneId: string,
      current = () => true,
      _related?: readonly string[],
      placement?: FeatureTabOpenScope
    ): Promise<string | null> => {
      if (!current()) return null
      const existing = documents.groupStore.listTabs().find(tab => tab.path === path)
      if (existing) {
        if (placement?.anchorTabId)
          return openTabGroupView(
            {
              documents,
              project: opened,
              isCurrent: current,
              paneId,
              anchorTabId: placement.anchorTabId,
              activate: false
            },
            existing.id,
            path
          )
        return existing.id
      }
      documents.focusGroup(paneId)
      return documents.open({ path, content: '{}', preview: false, activate: false }).tab.id
    }
  )
  const project = scope.run(() =>
    useFeatureTabProject({
      owner: () => {
        workspace.project()
        return workspace.projectNow() === opened ? owner : null
      },
      revision: () => {
        revisionState()
        return revision
      },
      ready: () => true,
      indexError: () => null,
      importsState: () => 'ready',
      packRoots: () => ({}),
      listGroups,
      isDirty: path => documents.isDirtyNow(path),
      openFile,
      beginNavigation: () => {
        const accepted = ++navigation
        return () => accepted === navigation
      }
    })
  )
  const reportError = vi.fn()
  const reportMissing = vi.fn()
  const controller = scope.run(() =>
    useExplorerFeatureGroups({
      project,
      documents,
      lifetime: createProjectLifetime(workspace, documents),
      showEditor: vi.fn(),
      reportError,
      reportMissing
    })
  )
  cleanups.push(async () => {
    scope.dispose()
    await documents.disposeActivation()
  })
  return {
    scope,
    controller,
    project,
    documents,
    workspace,
    opened,
    pane,
    openFile,
    listGroups,
    reportError,
    reportMissing,
    exists,
    replaceRevision: () => {
      revision = '2'
      setRevisionState(revision)
    },
    navigate: () => {
      navigation++
    }
  }
}

describe('Explorer feature group admission', () => {
  it('opens every connected member from a linked file, pins an expanded group and keeps the clicked member active', async () => {
    const f = setup(),
      path = 'RP/entity/cow.json'
    expect(f.listGroups).not.toHaveBeenCalled()
    await f.controller.open(path)
    const record = f.documents.tabGroups.list()[0]!
    expect(record.label).toBe('demo:cow')
    expect(record.expanded).toBe(true)
    expect(record.tabIds.map(id => f.documents.groupStore.getTab(id)!.path)).toEqual([
      path,
      'BP/entities/cow.json',
      'RP/textures/shared.png'
    ])
    expect(f.documents.groupStore.getGroup(f.pane)?.activeTabId).toBe(record.tabIds[0])
    expect(record.tabIds.every(id => !f.documents.groupStore.getTab(id)!.preview)).toBe(true)
    expect(f.controller.snapshot().path).toBeNull()
    const ids = [...record.tabIds]
    await f.controller.open(path)
    expect(f.documents.tabGroups.list()).toHaveLength(1)
    expect(record.tabIds).toEqual(ids)
    expect(f.openFile).toHaveBeenCalledTimes(3)
  })

  it('asks which feature owns a shared asset and opens only the chosen feature', async () => {
    const f = setup([group('cow'), group('pig')])
    await f.controller.open('RP/textures/shared.png')
    expect(f.openFile).not.toHaveBeenCalled()
    expect(f.controller.snapshot().choices.map(choice => choice.label)).toEqual([
      'demo:cow',
      'demo:pig'
    ])
    await f.controller.choose(f.controller.snapshot().choices[1]!.key)
    expect(f.documents.tabGroups.list()[0]?.label).toBe('demo:pig')
    expect(f.openFile.mock.calls.map(call => call[0])).toEqual([
      'RP/textures/shared.png',
      'BP/entities/pig.json',
      'RP/entity/pig.json'
    ])
  })

  it('preserves foreign group membership, unsaved source and canonical undo ownership', async () => {
    const f = setup(),
      right = f.documents.createGroupBeside(f.pane, 'after')!
    f.documents.focusGroup(right)
    const shared = f.documents.open({
      path: 'RP/entity/cow.json',
      content: '{}',
      preview: false
    }).tab
    const other = f.documents.open({ path: 'notes.txt', content: 'notes', preview: false }).tab
    const foreign = f.documents.tabGroups.assemble([shared.id, other.id], {
      label: 'Notes',
      featureKey: null,
      expanded: false
    })!
    const foreignIds = [...foreign.tabIds]
    const resource = f.documents.getResource(shared.path)!
    await resource.commit('unsaved source', { allowInvalid: true })
    f.documents.focusGroup(f.pane)
    await f.controller.open(shared.path)
    const local = f.documents.tabGroups.list(f.pane)[0]!
    const copy = f.documents.groupStore.getTab(local.tabIds[0]!)!
    expect(copy.id).not.toBe(shared.id)
    expect(f.documents.tabGroups.get(foreign.id)?.tabIds).toEqual(foreignIds)
    expect(f.documents.getResource(shared.path)).toBe(resource)
    expect(resource.source.value).toBe('unsaved source')
    expect(resource.dirty.value).toBe(true)
    expect(f.documents.groupStore.getGroup(f.pane)?.activeTabId).toBe(copy.id)
    expect(f.openFile.mock.calls.every(call => call[4]?.activate === false)).toBe(true)
    await resource.undo()
    expect(resource.source.value).toBe('{}')
  })

  it.each(['project', 'index', 'navigation', 'cancel'] as const)(
    'retires a deferred catalog response after %s replacement',
    async replacement => {
      const f = setup(),
        pending = Promise.withResolvers<FeatureGroup[]>()
      f.listGroups.mockImplementationOnce(() => pending.promise)
      const opening = f.controller.open('RP/entity/cow.json')
      await vi.waitFor(() => expect(f.listGroups).toHaveBeenCalledOnce())
      if (replacement === 'project') f.workspace.select({ ...f.opened })
      if (replacement === 'index') f.replaceRevision()
      if (replacement === 'navigation') f.navigate()
      if (replacement === 'cancel') f.controller.close()
      pending.resolve([group('cow')])
      await opening
      expect(f.openFile).not.toHaveBeenCalled()
      expect(f.controller.snapshot().path).toBeNull()
    }
  )

  it('keeps admitted members and exposes an error when another connected file fails', async () => {
    const f = setup()
    f.openFile.mockImplementationOnce(
      async path =>
        f.documents.open({ path, content: '{}', preview: false, activate: false }).tab.id
    )
    f.openFile.mockResolvedValueOnce(null)
    await f.controller.open('RP/entity/cow.json')
    expect(f.documents.tabs().map(tab => tab.path)).toContain('RP/entity/cow.json')
    expect(f.controller.snapshot().error).toContain('Already opened files are kept')
    await f.controller.choose(f.controller.snapshot().choices[0]!.key)
    expect(f.documents.tabGroups.list()[0]?.tabIds).toHaveLength(3)
  })

  it('reports an unconnected file without opening arbitrary tabs', async () => {
    const f = setup()
    await f.controller.open('notes.txt')
    expect(f.openFile).not.toHaveBeenCalled()
    expect(f.controller.snapshot().error).toContain('No connected feature found')
  })
})

it('keeps two features sharing an asset in independent groups', async () => {
  const f = setup([group('cow'), group('pig')])
  const path = 'RP/textures/shared.png'
  await f.controller.open(path)
  await f.controller.choose(f.controller.snapshot().choices[0]!.key)
  const first = f.documents.tabGroups.list()[0]!,
    members = [...first.tabIds]
  const resource = f.documents.getResource(path)
  await f.controller.open(path)
  await f.controller.choose(f.controller.snapshot().choices[1]!.key)
  expect(f.documents.tabGroups.list()).toHaveLength(2)
  expect(first.tabIds).toEqual(members)
  expect(f.documents.tabGroups.list().every(record => record.tabIds.length === 3)).toBe(true)
  expect(f.documents.getResource(path)).toBe(resource)
})

it('does not accept a stale feature choice after same-ID project replacement', async () => {
  const f = setup([group('cow'), group('pig')])
  await f.controller.open('RP/textures/shared.png')
  const key = f.controller.snapshot().choices[0]!.key
  f.workspace.select({ ...f.opened })
  await f.controller.choose(key)
  expect(f.openFile).not.toHaveBeenCalled()
  expect(f.controller.snapshot().path).toBeNull()
})

it('reports unavailable analysis without opening a file or querying the graph', async () => {
  const f = setup()
  f.project.ready = () => false
  await f.controller.open('BP/entities/cow.json')
  expect(f.controller.snapshot().error).toContain('Project analysis is not ready')
  expect(f.openFile).not.toHaveBeenCalled()
  expect(f.listGroups).not.toHaveBeenCalled()
})

it('opens an explicitly selected feature for a shared seed without prompting', async () => {
  const f = setup([group('cow'), group('pig')])
  await f.project.refresh()
  const pig = f.project.snapshot().groups.find(feature => feature.label === 'demo:pig')!
  await f.controller.open('RP/textures/shared.png', pig.key)
  expect(f.documents.tabGroups.list()[0]?.label).toBe('demo:pig')
  expect(f.controller.snapshot().path).toBeNull()
})

it('keeps the chooser closed while discovering and opening the only matching feature', async () => {
  const f = setup(),
    discovery = Promise.withResolvers<FeatureGroup[]>(),
    opening = Promise.withResolvers<string | null>()
  f.listGroups.mockImplementationOnce(() => discovery.promise)
  f.openFile.mockImplementationOnce(() => opening.promise)
  const request = f.controller.open('RP/entity/cow.json')
  expect(f.controller.snapshot().path).toBeNull()
  await vi.waitFor(() => expect(f.listGroups).toHaveBeenCalledOnce())
  discovery.resolve([group('cow')])
  await vi.waitFor(() => expect(f.openFile).toHaveBeenCalledOnce())
  expect(f.controller.snapshot().path).toBeNull()
  opening.resolve(null)
  await request
  expect(f.controller.snapshot().path).toBe('RP/entity/cow.json')
  expect(f.controller.snapshot().error).toContain('Could not open')
})

it('reports and retries a selected search feature failure without opening the chooser', async () => {
  const f = setup([group('cow'), group('pig')])
  await f.project.refresh()
  const pig = f.project.snapshot().groups.find(feature => feature.label === 'demo:pig')!
  f.openFile.mockResolvedValueOnce(null)
  await f.controller.open('RP/textures/shared.png', pig.key)
  expect(f.controller.snapshot().path).toBeNull()
  expect(f.reportError).toHaveBeenCalledOnce()
  expect(f.reportError.mock.calls[0]![0]).toContain('Could not open')
  f.reportError.mock.calls[0]![1]()
  await vi.waitFor(() => expect(f.documents.tabGroups.list()[0]?.label).toBe('demo:pig'))
  expect(f.controller.snapshot().path).toBeNull()
})

it.each(['explorer', 'search'] as const)(
  'opens available members and reports missing assets from %s',
  async mode => {
    const f = setup()
    f.exists.mockImplementation(async path => path !== 'RP/entity/cow.json')
    await f.project.refresh()
    const feature = f.project.snapshot().groups[0]!
    await f.controller.open('BP/entities/cow.json', mode === 'search' ? feature.key : undefined)
    const record = f.documents.tabGroups.list()[0]!
    expect(record.expanded).toBe(true)
    expect(record.tabIds.map(id => f.documents.groupStore.getTab(id)?.path)).toEqual([
      'BP/entities/cow.json',
      'RP/textures/shared.png'
    ])
    expect(f.documents.groupStore.getGroup(f.pane)?.activeTabId).toBe(record.tabIds[0])
    expect(f.controller.snapshot().path).toBeNull()
    expect(f.reportMissing).toHaveBeenCalledWith(['RP/entity/cow.json'])
    expect(f.project.isMissing('RP/entity/cow.json')).toBe(true)
    expect(f.openFile.mock.calls.map(call => call[0])).not.toContain('RP/entity/cow.json')
  }
)

it('reports filesystem errors rather than treating them as missing assets', async () => {
  const f = setup()
  f.exists.mockRejectedValueOnce(new Error('Permission denied'))
  await f.project.refresh()
  const feature = f.project.snapshot().groups[0]!
  await f.controller.open('BP/entities/cow.json', feature.key)
  expect(f.reportMissing).not.toHaveBeenCalled()
  expect(f.reportError.mock.calls[0]?.[0]).toContain('Permission denied')
  expect(f.project.isMissing('RP/entity/cow.json')).toBe(false)
})

it('looks up only features rooted at the selected seed, without opening editors', async () => {
  const f = setup([group('cow'), group('pig')])
  await expect(f.controller.seedMembers(['RP/textures/shared.png'])).resolves.toEqual([])
  await expect(
    f.controller.seedMembers(['BP/entities/cow.json', 'RP/entity/pig.json'])
  ).resolves.toEqual(['BP/entities/cow.json', 'RP/entity/cow.json', 'RP/textures/shared.png'])
  expect(f.listGroups).toHaveBeenCalledTimes(1)
  expect(f.openFile).not.toHaveBeenCalled()
})

it('opens available members when the selected feature seed is missing', async () => {
  const f = setup()
  const seed = 'BP/entities/cow.json'
  f.exists.mockImplementation(async path => path !== seed)
  await f.project.refresh()
  const feature = f.project.snapshot().groups[0]!
  await f.controller.open(seed, feature.key)
  const record = f.documents.tabGroups.list()[0]!
  expect(record.tabIds.map(id => f.documents.groupStore.getTab(id)?.path)).toEqual([
    'RP/entity/cow.json',
    'RP/textures/shared.png'
  ])
  expect(f.documents.groupStore.getGroup(f.pane)?.activeTabId).toBe(record.tabIds[0])
  expect(f.openFile.mock.calls.map(call => call[0])).not.toContain(seed)
  expect(f.reportMissing).toHaveBeenCalledWith([seed])
  expect(f.project.isMissing(seed)).toBe(true)
  expect(f.reportError).not.toHaveBeenCalled()
})

it('reports an entirely missing feature without creating a tab', async () => {
  const f = setup()
  f.exists.mockResolvedValue(false)
  await f.project.refresh()
  const feature = f.project.snapshot().groups[0]!
  await f.controller.open(feature.seedPath!, feature.key)
  expect(f.openFile).not.toHaveBeenCalled()
  expect(f.documents.tabGroups.list()).toHaveLength(0)
  expect(f.reportError.mock.calls[0]?.[0]).toContain('No feature files are available')
})

it.each(['project', 'index', 'navigation', 'cancel'] as const)(
  'retires the anchor availability check after %s replacement',
  async replacement => {
    const f = setup(),
      pending = Promise.withResolvers<boolean>()
    f.exists.mockImplementationOnce(() => pending.promise)
    const opening = f.controller.open('BP/entities/cow.json')
    await vi.waitFor(() => expect(f.exists).toHaveBeenCalledOnce())
    if (replacement === 'project') f.workspace.select({ ...f.opened })
    if (replacement === 'index') f.replaceRevision()
    if (replacement === 'navigation') f.navigate()
    if (replacement === 'cancel') f.controller.close()
    pending.resolve(false)
    await opening
    expect(f.openFile).not.toHaveBeenCalled()
    expect(f.reportError).not.toHaveBeenCalled()
    expect(f.project.isMissing('BP/entities/cow.json')).toBe(false)
  }
)

it('pipelines large-group availability checks in bounded waves while preserving tab order and selection', async () => {
  const seed = 'BP/entities/cow.json'
  const members = Array.from({ length: 24 }, (_, index) => ({
    path: `BP/linked/${index}.json`,
    kind: 'file',
    role: 'connected',
    identifiers: []
  }))
  const f = setup([{ ...group('cow'), members: [group('cow').members[0]!, ...members] }])
  const gates: ReturnType<typeof Promise.withResolvers<boolean>>[] = []
  let active = 0,
    peak = 0
  f.exists.mockImplementation(async path => {
    if (path === seed) return true
    const gate = Promise.withResolvers<boolean>()
    gates.push(gate)
    peak = Math.max(peak, ++active)
    try {
      return await gate.promise
    } finally {
      active--
    }
  })
  const opening = f.controller.open(seed)
  for (let wave = 0; wave < 3; wave++) {
    await vi.waitFor(() => expect(gates).toHaveLength((wave + 1) * 8))
    expect(active).toBe(8)
    for (const gate of gates.slice(wave * 8, (wave + 1) * 8)) gate.resolve(true)
  }
  await opening
  expect(peak).toBe(8)
  expect(f.exists).toHaveBeenCalledTimes(25)
  expect(f.openFile.mock.calls.map(call => call[0])).toEqual([
    seed,
    ...members.map(member => member.path)
  ])
  const record = f.documents.tabGroups.list()[0]!
  expect(record.tabIds).toHaveLength(25)
  expect(f.documents.groupStore.getGroup(f.pane)?.activeTabId).toBe(record.tabIds[0])
})

it('observes prefetched failures without publishing after cancellation', async () => {
  const f = setup(),
    gate = Promise.withResolvers<boolean>()
  f.exists.mockImplementation(async path => {
    if (path === 'BP/entities/cow.json') return true
    await gate.promise
    throw new Error('Permission denied')
  })
  const opening = f.controller.open('BP/entities/cow.json')
  await vi.waitFor(() => expect(f.exists).toHaveBeenCalledTimes(3))
  f.controller.close()
  gate.resolve(false)
  await opening
  expect(f.openFile).toHaveBeenCalledTimes(1)
  expect(f.reportError).not.toHaveBeenCalled()
  expect(f.reportMissing).not.toHaveBeenCalled()
  expect(f.project.isMissing('RP/entity/cow.json')).toBe(false)
})

it('publishes a complete feature group once instead of exposing each intermediate editor', async () => {
  const f = setup(),
    gate = Promise.withResolvers<boolean>()
  const visibleSizes: number[] = []
  f.scope.run(() =>
    createEffect(
      () => f.documents.tabs().length,
      size => {
        visibleSizes.push(size)
      }
    )
  )
  await whenSettled()
  const open = f.openFile.getMockImplementation()!
  f.openFile.mockImplementation(async (...args) => {
    if (args[0] === 'RP/entity/cow.json') await gate.promise
    return open(...args)
  })
  const opening = f.controller.open('BP/entities/cow.json')
  await vi.waitFor(() => expect(f.openFile).toHaveBeenCalledTimes(2))
  await whenSettled()
  expect(f.documents.groupStore.listTabs()).toHaveLength(1)
  expect(f.documents.tabs()).toEqual([])
  expect(f.documents.groups()[0]?.tabIds).toEqual([])
  expect(f.documents.tabGroups.read().groups).toEqual([])
  expect(f.documents.tabGroups.renderSections(f.pane)).toEqual([])
  expect(f.documents.tabGroups.visibleTabs(f.pane)).toEqual([])
  gate.resolve(true)
  await opening
  await whenSettled()
  expect(f.documents.tabs()).toHaveLength(3)
  expect(f.documents.groups()[0]?.tabIds).toHaveLength(3)
  expect(f.documents.tabGroups.read().groups[0]?.tabIds).toHaveLength(3)
  expect(
    visibleSizes.filter((size, index) => index === 0 || size !== visibleSizes[index - 1])
  ).toEqual([0, 3])
})
