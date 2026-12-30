import { whenSettled } from '~/runtime/settled'
import { createMemo, createSignal, setContext } from '@solidjs/signals'
import { testFeatureView } from '../../../test/featureView'
import { flushPromises, mountOwner } from '../../../test/owner'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FeatureGroup } from '@salpland/ide-runtime/protocol'
import { resolveFileIcon } from '~/utils/packAppearance'
import { buildFeatureGroups, featuresAt, indexFeatures } from '~/shared/featureGroups'
import { createAgentTab } from '~/workbench/agent/agentContracts'
import { FeatureTabProjectKey, type FeatureTabProject } from './featureTabProject'
import { TabGroupsKey, type TabGroupRecord, type TabGroups } from './tabGroups'
import { createDiffTab, createFileTab, type IdeTab } from './ideTabs'
import { useFeatureTabNavigation } from './useFeatureTabNavigation'

const shared = 'RP/textures/entity/shared.png'
const fixtures: FeatureGroup[] = ['cow', 'calf'].map(name => ({
  seedPath: `BP/entities/${name}.json`,
  seedIdentifier: `demo:${name}`,
  members: [
    {
      path: `BP/entities/${name}.json`,
      kind: 'entity',
      role: 'seed',
      identifiers: [`demo:${name}`]
    },
    { path: shared, kind: 'texture', role: 'texture', identifiers: [] },
    {
      path: 'RP/animations/walk.json',
      kind: 'clientAnimation',
      role: 'animation',
      identifiers: []
    },
    {
      path: 'RP/animations/idle.json',
      kind: 'clientAnimation',
      role: 'animation',
      identifiers: []
    },
    { path: 'shared/base.json', kind: 'file', role: 'imported', identifiers: [] }
  ]
}))
const wrappers: ReturnType<typeof mountOwner>[] = []
afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
})
function setup(path = shared, currentId?: string) {
  const tabs = createSignal<IdeTab[]>([createFileTab({ id: 'tab', path, documentId: path })])
  const foreignTabs = createSignal<IdeTab[]>([])
  const owner = createSignal<object | null>({})
  const groupId = createSignal('left')
  const activeTabId = createSignal<string | null>(currentId ?? null)
  const revision = createSignal('1')
  const [dirty, setDirty] = createSignal(new Set<string>())
  const markDirty = (path: string) => setDirty(previous => new Set(previous).add(path))
  const selected = new Map<string, string>()
  const registryGroups = new Map<string, TabGroupRecord>()
  const [readRegistry, publishRegistry] = createSignal({
    groups: [] as TabGroupRecord[],
    contexts: [] as Array<readonly [string, { key: string | null; label: string }]>
  })
  const publishGroups = () =>
    publishRegistry({
      groups: [...new Set(registryGroups.values())],
      contexts: [...selected].map(([id, key]) => [id, { key, label: key }] as const)
    })
  const setRegistryGroup = (id: string, value: TabGroupRecord) => {
    registryGroups.set(id, value)
    publishGroups()
  }
  const selectContext = (id: string, key: string) => {
    selected.set(id, key)
    publishGroups()
  }
  const featureGroups = createSignal(buildFeatureGroups(fixtures, testFeatureView))
  const featureLoading = createSignal(false)
  const project = {
    owner: () => owner[0](),
    revision: () => revision[0](),
    ready: () => true,
    importsState: () => 'not-built' as const,
    indexError: () => null,
    packRoots: () => ({ BP: 'behavior', RP: 'resource' }),
    groups: [featureGroups[0]] as const,
    featuresAt: (path: string) => featuresAt(indexFeatures(featureGroups[0]()), path),
    loading: [featureLoading[0]] as const,
    snapshot: () => ({ groups: featureGroups[0](), loading: featureLoading[0](), error: null }),
    error: createMemo<string | null>(() => null),
    dispose: vi.fn(),
    refresh: vi.fn(async () => {}),
    listGroups: vi.fn(async () => fixtures),
    tabs: () => [...tabs[0](), ...foreignTabs[0]()],
    beginNavigation: vi.fn(() => () => true),
    isMissing: vi.fn(() => false),
    recordMissing: vi.fn(),
    isDirty: (member: string) => dirty().has(member),
    openFile: vi.fn(
      async (
        _path: string,
        _groupId: string,
        _isCurrent?: () => boolean,
        _relatedPaths?: readonly string[],
        _scope?: { anchorTabId: string; preferredTabId?: string; activate?: boolean }
      ) => 'opened'
    )
  } satisfies FeatureTabProject
  const slots = {
    read: readRegistry,
    activateMember: vi.fn(() => true),
    groupForTab: (id: string) => registryGroups.get(id) ?? null,
    groupKey: (id: string) => selected.get(id) ?? null,
    selectGroup: vi.fn((id: string, key: string, label: string) => {
      selectContext(id, key)
      const tab = tabs[0]().find(item => item.id === id)
      if (tab) tab.featureSlot = { id, groupKey: key, groupLabel: label, selected: true }
    }),
    slotId: (id: string) => id,
    memberTabIds: (id: string) => [id],
    switchMember: vi.fn(
      async (
        _id: string,
        open: (current: () => boolean) => Promise<string | null>,
        current: () => boolean
      ) => {
        const opened = await open(current)
        return !!opened && current()
      }
    )
  }
  let navigation!: ReturnType<typeof useFeatureTabNavigation>
  const wrapper = mountOwner(() => {
    setContext(FeatureTabProjectKey, project)
    setContext(
      TabGroupsKey,
      createMemo(() => slots as unknown as TabGroups)
    )
    navigation = useFeatureTabNavigation({
      tabs: () => tabs[0](),
      groupId: () => groupId[0](),
      ...(currentId === undefined ? {} : { activeTabId: () => activeTabId[0]() })
    })
  })
  wrappers.push(wrapper)
  return {
    navigation,
    project,
    setFeatureLoading: featureLoading[1],
    slots,
    tabs,
    foreignTabs,
    owner,
    groupId,
    activeTabId,
    markDirty,
    selected,
    selectContext,
    registryGroups,
    setRegistryGroup,
    wrapper
  }
}

describe('feature-tab navigation', () => {
  it('starts every shared-file opening with a chooser while preserving its feature context', async () => {
    const { navigation, slots, tabs, project } = setup()
    const cow = project.groups[0]().find(group => group.label === 'demo:cow')!
    slots.selectGroup('tab', cow.key, cow.label)
    const refresh = Promise.withResolvers<undefined>()
    project.refresh.mockReturnValueOnce(refresh.promise)
    const opening = navigation.open(tabs[0]()[0]!)
    expect(navigation.selectedGroupId()).toBeNull()
    refresh.resolve(undefined)
    await opening
    navigation.selectGroup(cow.key)
    await whenSettled()
    expect(navigation.selectedGroupId()).toBe(cow.key)
    navigation.setOpen(tabs[0]()[0]!, false)
    await navigation.open(tabs[0]()[0]!)
    expect(navigation.selectedGroupId()).toBeNull()
  })

  it('keeps a menu opened during a cold start open and loading until its project owner arrives', async () => {
    const { navigation, tabs, owner } = setup('BP/entities/cow.json')
    owner[1](() => null)
    await whenSettled()
    const tab = tabs[0]()[0]!
    void navigation.open(tab)
    await whenSettled()
    expect(navigation.openTabId()).toBe(tab.id)
    expect(navigation.loading()).toBe(true)
    owner[1](() => ({}))
    await whenSettled()
    // The same project finishing its load is not a project switch.
    expect(navigation.openTabId()).toBe(tab.id)
    owner[1](() => ({}))
    await whenSettled()
    expect(navigation.openTabId()).toBeNull()
  })

  it('reopens the connected files of an explicit feature group for a shared asset', async () => {
    const { navigation, tabs, project, selectContext, setRegistryGroup } = setup()
    const cow = project.groups[0]().find(group => group.label === 'demo:cow')!
    selectContext('tab', cow.key)
    setRegistryGroup('tab', {
      id: 'cow-group',
      paneId: 'left',
      label: cow.label,
      featureKey: cow.key,
      tabIds: ['tab', 'behavior'],
      expanded: true,
      recentTabIds: ['tab']
    })
    await navigation.open(tabs[0]()[0]!)
    expect(navigation.selectedGroupId()).toBe(cow.key)
    navigation.setOpen(tabs[0]()[0]!, false)
    await navigation.open(tabs[0]()[0]!)
    expect(navigation.selectedGroupId()).toBe(cow.key)
  })

  it('uses catalog member labels and folders, native icons, and live unsaved indicators', async () => {
    const { navigation, tabs, project, markDirty } = setup('BP/entities/cow.json')
    await navigation.open(tabs[0]()[0]!)
    expect(navigation.selectedGroupId()).toBe(
      project.groups[0]().find(group => group.label === 'demo:cow')!.key
    )
    const behavior = navigation
      .sections()
      .flatMap(section => section.members)
      .find(member => member.path === tabs[0]()[0]!.path)!
    expect(behavior.label).toBe('Behavior')
    expect(behavior.icon).toBe(resolveFileIcon(behavior.path, project.packRoots(), 'entity').icon)
    expect(navigation.appearance(tabs[0]()[0]!)).toEqual(
      resolveFileIcon(behavior.path, project.packRoots(), 'entity')
    )
    const animations = navigation
      .sections()
      .find(section => section.members.some(member => member.path.endsWith('walk.json')))!
    expect(animations.label).toBe('Animations')
    expect(animations.members.map(member => member.label)).toEqual(['walk.json', 'idle.json'])
    markDirty('RP/animations/idle.json')
    await whenSettled()
    expect(navigation.groups()[0]?.dirty).toBe(true)
    expect(
      navigation
        .sections()
        .flatMap(section => section.members)
        .find(member => member.path.endsWith('idle.json'))?.dirty
    ).toBe(true)
    expect(
      navigation
        .sections()
        .flatMap(section => section.members)
        .find(member => member.path === 'shared/base.json')?.label
    ).toContain('base.json')
  })

  it('requires explicit group choice before opening members of shared files', async () => {
    const { navigation, tabs, project } = setup()
    await navigation.open(tabs[0]()[0]!)
    await navigation.selectFile('BP/entities/cow.json')
    expect(project.openFile).not.toHaveBeenCalled()
    navigation.selectGroup(project.groups[0]()[0]!.key)
    await navigation.selectFile('BP/entities/calf.json')
    expect(project.openFile).toHaveBeenCalledExactlyOnceWith(
      'BP/entities/calf.json',
      'left',
      expect.any(Function),
      project.groups[0]()[0]!.paths,
      { anchorTabId: 'tab', activate: false }
    )
    await whenSettled()
    await whenSettled()
    expect(navigation.openTabId()).toBeNull()
  })

  it('adds a project file outside the current feature through the canonical guarded opener', async () => {
    const { navigation, tabs, project, slots } = setup()
    await navigation.open(tabs[0]()[0]!)
    await navigation.addFile('notes/readme.md')
    expect(slots.switchMember).toHaveBeenCalledOnce()
    expect(project.openFile).toHaveBeenCalledExactlyOnceWith(
      'notes/readme.md',
      'left',
      expect.any(Function),
      undefined,
      { anchorTabId: 'tab', activate: false }
    )
    expect(navigation.openTabId()).toBe('tab')
  })

  it('keeps the picker and its contents visible while adding multiple files without activating them', async () => {
    const { navigation, tabs, project, slots } = setup('BP/entities/cow.json')
    await navigation.open(tabs[0]()[0]!)
    const pending = Promise.withResolvers<string>()
    project.openFile.mockReturnValueOnce(pending.promise)
    const before = navigation.sections()
    const adding = navigation.addFile('RP/animations/idle.json')
    await flushPromises()
    expect(navigation.loading()).toBe(false)
    expect(navigation.openTabId()).toBe('tab')
    expect(navigation.sections()).toBe(before)
    pending.resolve('added')
    await adding
    expect(slots.switchMember).toHaveBeenLastCalledWith(
      'tab',
      expect.any(Function),
      expect.any(Function),
      'RP/animations/idle.json',
      { activate: false }
    )
    expect(project.openFile).toHaveBeenLastCalledWith(
      'RP/animations/idle.json',
      'left',
      expect.any(Function),
      expect.any(Array),
      { anchorTabId: 'tab', activate: false }
    )
    await navigation.addFile('RP/animations/walk.json')
    expect(project.openFile).toHaveBeenCalledTimes(2)
    expect(navigation.openTabId()).toBe('tab')
    expect(slots.activateMember).not.toHaveBeenCalled()
    await navigation.selectFile('RP/animations/walk.json')
    await whenSettled()
    expect(navigation.openTabId()).toBeNull()
  })

  it('serializes rapid plus clicks and drops queued additions when the picker closes', async () => {
    const { navigation, tabs, project } = setup('BP/entities/cow.json')
    await navigation.open(tabs[0]()[0]!)
    const first = Promise.withResolvers<string>()
    project.openFile.mockReturnValueOnce(first.promise)
    const adding = navigation.addFile('RP/animations/idle.json')
    const queued = navigation.addFile('RP/animations/walk.json')
    await flushPromises()
    expect(project.openFile).toHaveBeenCalledTimes(1)
    first.resolve('first')
    await Promise.all([adding, queued])
    expect(project.openFile).toHaveBeenCalledTimes(2)
    expect(navigation.openTabId()).toBe('tab')
    const pending = Promise.withResolvers<string>()
    project.openFile.mockReturnValueOnce(pending.promise)
    const cancelled = navigation.addFile('RP/animations/idle.json')
    const discarded = navigation.addFile('RP/animations/walk.json')
    await flushPromises()
    navigation.setOpen(tabs[0]()[0]!, false)
    pending.resolve('cancelled')
    await Promise.all([cancelled, discarded])
    expect(project.openFile).toHaveBeenCalledTimes(3)
  })

  it('allows a project-picker row to select an unrelated file and close the picker', async () => {
    const { navigation, tabs, project } = setup()
    await navigation.open(tabs[0]()[0]!, false)
    await navigation.selectFile('notes/readme.md')
    expect(project.openFile).toHaveBeenCalledWith(
      'notes/readme.md',
      'left',
      expect.any(Function),
      undefined,
      { anchorTabId: 'tab', activate: false }
    )
    await whenSettled()
    expect(navigation.openTabId()).toBeNull()
  })

  it('marks retained feature members separately from the actual active view', async () => {
    const { navigation, tabs, project, setRegistryGroup, selectContext } = setup(
      'BP/entities/cow.json',
      'idle'
    )
    tabs[0]().push(
      createFileTab({ id: 'idle', path: 'RP/animations/idle.json', documentId: 'idle' })
    )
    const cow = project.groups[0]().find(group => group.label === 'demo:cow')!
    const record: TabGroupRecord = {
      id: 'cow',
      paneId: 'left',
      label: cow.label,
      featureKey: cow.key,
      tabIds: ['tab', 'idle'],
      expanded: true,
      recentTabIds: ['idle', 'tab']
    }
    setRegistryGroup('tab', record)
    setRegistryGroup('idle', record)
    selectContext('tab', cow.key)
    await navigation.open(tabs[0]()[0]!)
    const members = navigation.sections().flatMap(section => section.members)
    expect(members.find(member => member.path === 'BP/entities/cow.json')).toMatchObject({
      added: true,
      current: false
    })
    expect(members.find(member => member.path === 'RP/animations/idle.json')).toMatchObject({
      added: true,
      current: true
    })
    expect(members.find(member => member.path === 'RP/animations/walk.json')).toMatchObject({
      added: false,
      current: false
    })
  })

  it('browses files without feature queries or graph failures and restores individual feature browsing', async () => {
    const { navigation, tabs, project, slots, setFeatureLoading } = setup()
    setFeatureLoading(true)
    project.error = createMemo(() => 'The graph index is unavailable')
    await navigation.open(tabs[0]()[0]!, false)
    expect(project.refresh).not.toHaveBeenCalled()
    expect(slots.selectGroup).not.toHaveBeenCalled()
    expect(navigation.groups()).toEqual([])
    expect(navigation.loading()).toBe(false)
    expect(navigation.error()).toBeNull()
    await navigation.retry()
    expect(project.refresh).not.toHaveBeenCalled()
    await navigation.open(tabs[0]()[0]!)
    expect(project.refresh).toHaveBeenCalledOnce()
    expect(navigation.groups()).toHaveLength(2)
    expect(navigation.loading()).toBe(true)
    expect(navigation.error()).toBe('The graph index is unavailable')
  })

  it('selects an exact retained view from Add Files without reopening a same-path sibling', async () => {
    const { navigation, tabs, project, slots, setRegistryGroup } = setup('notes/a.txt')
    tabs[0]().push(createFileTab({ id: 'preview', path: 'notes/a.txt', documentId: 'preview' }))
    const record: TabGroupRecord = {
      id: 'custom',
      paneId: 'left',
      label: 'Working set',
      featureKey: null,
      tabIds: ['tab', 'preview'],
      expanded: false,
      recentTabIds: ['tab', 'preview']
    }
    setRegistryGroup('tab', record)
    setRegistryGroup('preview', record)
    await navigation.open(tabs[0]()[0]!, false)
    expect(
      navigation
        .sections()
        .flatMap(section => section.members)
        .every(member => member.added)
    ).toBe(true)
    await navigation.selectFile('notes/a.txt', 'preview')
    expect(slots.activateMember).toHaveBeenCalledExactlyOnceWith('tab', 'preview')
    expect(project.openFile).not.toHaveBeenCalled()
  })

  it.each(['agent', 'diff'] as const)(
    'selects and explicitly focuses retained %s views by canonical ID',
    async kind => {
      const { navigation, tabs, project, slots, setRegistryGroup } = setup('notes/a.txt')
      const member =
        kind === 'agent'
          ? createAgentTab({ id: 'member', threadId: 'thread', title: 'Agent' })
          : createDiffTab({ id: 'member', path: 'notes/a.txt', patch: '', staged: false })
      tabs[0]().push(member)
      const record: TabGroupRecord = {
        id: 'custom',
        paneId: 'left',
        label: 'Working set',
        featureKey: null,
        tabIds: ['tab', 'member'],
        expanded: false,
        recentTabIds: ['tab', 'member']
      }
      setRegistryGroup('tab', record)
      setRegistryGroup('member', record)
      await navigation.open(tabs[0]()[0]!, false)
      await navigation.selectFile(member.path, member.id)
      expect(slots.activateMember).toHaveBeenLastCalledWith('tab', 'member')
      await whenSettled()
      expect(navigation.openTabId()).toBeNull()
      await navigation.open(tabs[0]()[0]!, false)
      navigation.focusFile(member.path, member.id)
      expect(slots.activateMember).toHaveBeenCalledTimes(2)
      expect(slots.activateMember).toHaveBeenLastCalledWith('tab', 'member')
      expect(project.openFile).not.toHaveBeenCalled()
      await whenSettled()
      expect(navigation.openTabId()).toBeNull()
    }
  )

  it('uses a composite editor’s selected animation as its member path and group context', async () => {
    const { navigation, tabs, project } = setup()
    const composite = createFileTab({
      id: 'composite',
      path: 'RP/models/entity/shared.geo.json',
      documentId: 'geometry',
      preview: false
    })
    composite.lifecycle = {
      editable: true,
      identity: () => 'composite',
      viewPath: () => 'RP/animations/idle.json'
    }
    tabs[1](() => [composite])
    await whenSettled()
    await navigation.open(tabs[0]()[0]!)
    expect(navigation.path(tabs[0]()[0]!)).toBe('RP/animations/idle.json')
    expect(navigation.groups()).toHaveLength(2)
    expect(navigation.selectedGroupId()).toBeNull()
    navigation.selectGroup(project.groups[0]()[0]!.key)
    await whenSettled()
    const current = navigation
      .sections()
      .flatMap(section => section.members)
      .filter(member => member.current)
    expect(current.map(member => member.path)).toEqual(['RP/animations/idle.json'])
  })

  it('preserves custom registry group names when a member has a single connected feature', async () => {
    const { navigation, tabs, setRegistryGroup, slots } = setup('BP/entities/cow.json')
    setRegistryGroup('tab', {
      id: 'custom',
      paneId: 'left',
      label: 'Working set',
      featureKey: null,
      tabIds: ['tab', 'notes'],
      expanded: true,
      recentTabIds: ['tab', 'notes']
    })
    await navigation.open(tabs[0]()[0]!)
    expect(slots.groupForTab('tab')?.label).toBe('Working set')
    expect(slots.selectGroup).not.toHaveBeenCalled()
    expect(
      navigation
        .sections()
        .flatMap(section => section.members)
        .some(member => member.path === shared)
    ).toBe(true)
  })

  it('keeps a named custom group intact when an expanded member chooses a feature and adds its file', async () => {
    const { navigation, tabs, project, slots, setRegistryGroup } = setup()
    tabs[0]().push(createFileTab({ id: 'notes', path: 'notes.txt', documentId: 'notes' }))
    const record: TabGroupRecord = {
      id: 'custom',
      paneId: 'left',
      label: 'Farm workflow',
      featureKey: null,
      tabIds: ['tab', 'notes'],
      expanded: true,
      recentTabIds: ['tab', 'notes']
    }
    setRegistryGroup('tab', record)
    setRegistryGroup('notes', record)
    const cow = project.groups[0]().find(group => group.label === 'demo:cow')!
    await navigation.open(tabs[0]()[0]!)
    navigation.selectGroup(cow.key)
    await whenSettled()
    expect(navigation.selectedGroupId()).toBe(cow.key)
    expect(slots.selectGroup).not.toHaveBeenCalled()
    expect(record.featureKey).toBeNull()
    expect(record.label).toBe('Farm workflow')
    await navigation.selectFile('BP/entities/cow.json')
    expect(slots.switchMember).toHaveBeenCalledOnce()
    expect(project.openFile).toHaveBeenCalledExactlyOnceWith(
      'BP/entities/cow.json',
      'left',
      expect.any(Function),
      cow.paths,
      { anchorTabId: 'tab', activate: false }
    )
    expect(record.label).toBe('Farm workflow')
    expect(record.featureKey).toBeNull()
    await navigation.open(tabs[0]()[0]!)
    expect(navigation.selectedGroupId()).toBeNull()
  })

  it('lists and activates custom-group members without requiring a PackSpider connection', async () => {
    const { navigation, tabs, project, slots, setRegistryGroup } = setup('notes/a.txt')
    tabs[0]().push(createFileTab({ id: 'second', path: 'notes/b.txt', documentId: 'second' }))
    const record: TabGroupRecord = {
      id: 'custom',
      paneId: 'left',
      label: 'Working set',
      featureKey: null,
      tabIds: ['tab', 'second'],
      expanded: false,
      recentTabIds: ['tab', 'second']
    }
    setRegistryGroup('tab', record)
    setRegistryGroup('second', record)
    await navigation.open(tabs[0]()[0]!)
    expect(navigation.sections()[0]?.id).toBe('open-tabs')
    expect(navigation.sections()[0]?.members.map(member => member.tabId)).toEqual(['tab', 'second'])
    await navigation.selectFile('notes/b.txt', 'second')
    expect(slots.activateMember).toHaveBeenCalledExactlyOnceWith('tab', 'second')
    expect(project.openFile).not.toHaveBeenCalled()
    await whenSettled()
    expect(navigation.openTabId()).toBeNull()
  })

  it('keeps distinct canonical views of the same source as exact open-tab choices', async () => {
    const { navigation, tabs, project, slots, setRegistryGroup } = setup('BP/entities/cow.json')
    tabs[0]().push(
      createFileTab({ id: 'second', path: 'BP/entities/cow.json', documentId: 'second' })
    )
    const cow = project.groups[0]().find(group => group.label === 'demo:cow')!
    const record: TabGroupRecord = {
      id: 'cow',
      paneId: 'left',
      label: cow.label,
      featureKey: cow.key,
      tabIds: ['tab', 'second'],
      expanded: false,
      recentTabIds: ['tab', 'second']
    }
    setRegistryGroup('tab', record)
    setRegistryGroup('second', record)
    await navigation.open(tabs[0]()[0]!)
    const choices = navigation
      .sections()
      .flatMap(section => section.members)
      .filter(member => member.path === tabs[0]()[0]!.path)
    expect(choices.map(member => member.tabId)).toEqual(['tab', 'second'])
    await navigation.selectFile(tabs[0]()[0]!.path, 'second')
    expect(slots.activateMember).toHaveBeenCalledExactlyOnceWith('tab', 'second')
    expect(project.openFile).not.toHaveBeenCalled()
  })

  it('activates a retained selected view before resolving an ambiguous feature chooser', async () => {
    const { navigation, tabs, project, slots, setRegistryGroup } = setup(shared)
    const other = createFileTab({ id: 'other', path: 'notes/other.txt', documentId: 'other' })
    tabs[0]().push(other)
    const record: TabGroupRecord = {
      id: 'working',
      paneId: 'left',
      label: 'Working',
      featureKey: null,
      tabIds: ['tab', 'other'],
      expanded: true,
      recentTabIds: ['other', 'tab']
    }
    setRegistryGroup('tab', record)
    setRegistryGroup('other', record)
    await navigation.open(tabs[0]()[0]!)
    expect(navigation.groups()).toHaveLength(2)
    expect(navigation.selectedGroupId()).toBeNull()
    await navigation.selectFile(shared, 'tab')
    expect(slots.activateMember).toHaveBeenCalledExactlyOnceWith('tab', 'tab')
    expect(project.openFile).not.toHaveBeenCalled()
    await whenSettled()
    expect(navigation.openTabId()).toBeNull()
  })

  it('requests an independent group-owned view when a connected file is open in another pane', async () => {
    const { navigation, tabs, foreignTabs, project, slots, setRegistryGroup } =
      setup('BP/entities/cow.json')
    foreignTabs[0]().push(createFileTab({ id: 'foreign', path: shared, documentId: 'foreign' }))
    setRegistryGroup('foreign', {
      id: 'other',
      paneId: 'right',
      label: 'Textures',
      featureKey: null,
      tabIds: ['foreign'],
      expanded: true,
      recentTabIds: ['foreign']
    })
    await navigation.open(tabs[0]()[0]!)
    const choice = navigation
      .sections()
      .flatMap(section => section.members)
      .find(member => member.path === shared)!
    expect(choice).toMatchObject({
      added: false,
      current: false,
      openedTabId: 'foreign',
      openedTabLabel: 'Textures'
    })
    await navigation.selectFile(shared)
    expect(slots.activateMember).not.toHaveBeenCalled()
    expect(project.openFile).toHaveBeenCalledExactlyOnceWith(
      shared,
      'left',
      expect.any(Function),
      project.groups[0]().find(group => group.label === 'demo:cow')!.paths,
      { anchorTabId: 'tab', preferredTabId: 'foreign', activate: false }
    )
    expect(slots.switchMember).toHaveBeenCalledOnce()
  })

  it('focuses a foreign canonical view only through the explicit Focus tab action', async () => {
    const { navigation, tabs, foreignTabs, project, slots } = setup('BP/entities/cow.json')
    foreignTabs[0]().push(createFileTab({ id: 'foreign', path: shared, documentId: 'foreign' }))
    await navigation.open(tabs[0]()[0]!)
    navigation.focusFile(shared, 'foreign')
    expect(slots.activateMember).toHaveBeenCalledExactlyOnceWith('tab', 'foreign')
    expect(project.openFile).not.toHaveBeenCalled()
    await whenSettled()
    expect(navigation.openTabId()).toBeNull()
  })

  it('does not focus a stale or unrelated target from a previously rendered picker row', async () => {
    const { navigation, tabs, foreignTabs, slots } = setup('BP/entities/cow.json')
    foreignTabs[0]().push(
      createFileTab({ id: 'foreign', path: 'different.png', documentId: 'foreign' })
    )
    await navigation.open(tabs[0]()[0]!)
    navigation.focusFile(shared, 'foreign')
    expect(slots.activateMember).not.toHaveBeenCalled()
    expect(navigation.openTabId()).toBe('tab')
  })

  it('routes an ungrouped view through the guarded opener to preserve pane ownership', async () => {
    const { navigation, tabs, project, slots } = setup('BP/entities/cow.json')
    tabs[0]().push(createFileTab({ id: 'ungrouped', path: shared, documentId: 'ungrouped' }))
    await navigation.open(tabs[0]()[0]!)
    await navigation.selectFile(shared)
    expect(slots.switchMember).toHaveBeenCalledOnce()
    expect(project.openFile).toHaveBeenCalledWith(
      shared,
      'left',
      expect.any(Function),
      expect.any(Array),
      { anchorTabId: 'tab', preferredTabId: 'ungrouped', activate: false }
    )
  })

  it('keeps opener failures visible and lets the same file be retried', async () => {
    const { navigation, tabs, project } = setup('BP/entities/cow.json')
    await navigation.open(tabs[0]()[0]!)
    project.openFile.mockRejectedValueOnce(new Error('Could not open texture'))
    await navigation.selectFile(shared)
    expect(navigation.error()).toBe('Could not open texture')
    expect(navigation.openTabId()).toBe('tab')
    await navigation.retry()
    expect(navigation.error()).toBeNull()
    await navigation.selectFile(shared)
    await whenSettled()
    expect(navigation.openTabId()).toBeNull()
  })

  it.each(['owner', 'group', 'replace', 'unmount', 'dismiss'] as const)(
    'rejects a member switch after its %s changes',
    async mutation => {
      const { navigation, tabs, project, owner, groupId, slots, wrapper } =
        setup('BP/entities/cow.json')
      await navigation.open(tabs[0]()[0]!)
      const opened = Promise.withResolvers<string>()
      project.openFile.mockReturnValueOnce(opened.promise)
      const switching = navigation.selectFile(shared)
      if (mutation === 'owner') owner[1](() => ({}))
      if (mutation === 'group') groupId[1](() => 'right')
      if (mutation === 'replace')
        tabs[1](() => [
          createFileTab({ id: 'tab', path: 'BP/entities/cow.json', documentId: 'different' })
        ])
      if (mutation === 'unmount') wrapper.unmount()
      if (mutation === 'dismiss') navigation.setOpen(tabs[0]()[0]!, false)
      await flushPromises()
      opened.resolve('opened')
      await switching
      expect(await slots.switchMember.mock.results[0]!.value).toBe(false)
    }
  )

  it('allows a reopened picker to add a file while its cancelled open is still pending', async () => {
    const { navigation, tabs, project, slots } = setup('BP/entities/cow.json')
    const first = Promise.withResolvers<string>()
    project.openFile.mockReturnValueOnce(first.promise)
    await navigation.open(tabs[0]()[0]!)
    const old = navigation.selectFile(shared)
    navigation.setOpen(tabs[0]()[0]!, false)
    await navigation.open(tabs[0]()[0]!)
    await navigation.selectFile('RP/animations/idle.json')
    expect(project.openFile).toHaveBeenCalledTimes(2)
    await whenSettled()
    expect(navigation.openTabId()).toBeNull()
    first.resolve('stale')
    await old
    expect(await slots.switchMember.mock.results[0]!.value).toBe(false)
    expect(await slots.switchMember.mock.results[1]!.value).toBe(true)
  })

  it('does not anchor a stale menu refresh after closing and reopening another file', async () => {
    const { navigation, tabs, project, slots } = setup('BP/entities/cow.json')
    const first = tabs[0]()[0]!
    const pending = Promise.withResolvers<undefined>()
    project.refresh.mockReturnValueOnce(pending.promise)
    const opening = navigation.open(first)
    navigation.setOpen(first, false)
    tabs[0]().push(createFileTab({ id: 'second', path: 'unrelated.txt', documentId: 'second' }))
    await navigation.open(tabs[0]()[1]!)
    pending.resolve(undefined)
    await opening
    expect(navigation.openTabId()).toBe('second')
    expect(slots.selectGroup).not.toHaveBeenCalled()
  })

  it('keeps standalone files navigable while excluding diff and agent views from file queries', async () => {
    const { navigation, tabs, project } = setup('notes.txt')
    await navigation.open(tabs[0]()[0]!)
    expect(navigation.groups()).toEqual([])
    expect(navigation.sections()[0]?.members[0]?.label).toBe('notes.txt')
    project.refresh.mockClear()
    for (const unsupported of [
      createDiffTab({ id: 'diff', path: shared, patch: '', staged: false }),
      createAgentTab({ id: 'agent', threadId: 'thread', title: 'Agent' })
    ]) {
      tabs[0]().push(unsupported)
      await navigation.open(tabs[0]().at(-1)!)
      expect(navigation.groups()).toEqual([])
      expect(navigation.sections()).toEqual([])
      expect(navigation.status()).toBeNull()
    }
    expect(project.refresh).not.toHaveBeenCalled()
  })
})

it('reserves foreground navigation for a retained member while keeping additions in the background', async () => {
  const { navigation, tabs, project, setRegistryGroup } = setup('BP/entities/cow.json')
  const retained = createFileTab({
    id: 'retained',
    path: 'RP/animations/idle.json',
    documentId: 'retained'
  })
  tabs[0]().push(retained)
  const record: TabGroupRecord = {
    id: 'cow',
    paneId: 'left',
    label: 'Cow',
    featureKey: null,
    tabIds: ['tab', retained.id],
    expanded: false,
    recentTabIds: ['tab']
  }
  setRegistryGroup('tab', record)
  setRegistryGroup(retained.id, record)
  await navigation.open(tabs[0]()[0]!, false)
  await navigation.addFile('notes/readme.md')
  expect(project.beginNavigation).not.toHaveBeenCalled()
  await navigation.selectFile(retained.path, retained.id)
  expect(project.beginNavigation).toHaveBeenCalledOnce()
  expect(navigation.openTabId()).toBeNull()
})
