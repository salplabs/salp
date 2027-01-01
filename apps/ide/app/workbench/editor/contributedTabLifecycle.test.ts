import { afterEach, expect, it, vi } from 'vitest'
import type { IdeTabBase, EditorTabLifecycle } from './ideTabs'
import { documentPathSuffix } from './documentIdentity'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'
import { TabHost } from './tabHost'
import { useIdeWorkspace } from './useIdeWorkspace'
import { createBinaryResource } from '../resources/binaryResource'
import type { BinaryResource } from '../resources/editorResources'

interface ProbeTab extends IdeTabBase {
  kind: 'binary-probe'
  path: string
  indexPath: string
  lease: symbol
}
declare module './ideTabs' {
  interface ContributedEditorTabs {
    'binary-probe': ProbeTab
  }
}

afterEach(() => vi.restoreAllMocks())

it('hosts a second resource editor through cold lifecycle contracts and shared binary ownership', async () => {
  const releaseLease = vi.fn()
  const lifecycle: EditorTabLifecycle = {
    editable: true,
    identity: tab => (tab.kind === 'binary-probe' ? `${tab.path}:${tab.indexPath}` : ''),
    remapPath: (tab, from, to) => {
      if (tab.kind !== 'binary-probe') return
      const suffix = documentPathSuffix(tab.indexPath, from)
      if (suffix !== null) tab.indexPath = `${to}${suffix}`
    },
    release: (tab, remaining) => {
      if (
        tab.kind === 'binary-probe' &&
        !remaining.some(other => other.kind === 'binary-probe' && other.lease === tab.lease)
      )
        releaseLease(tab.lease)
    }
  }
  const makeTab = (id: string, lease = Symbol('preview lease')): ProbeTab => ({
    kind: 'binary-probe',
    id,
    path: 'assets/scene.bin',
    indexPath: 'indexes/scene.json',
    title: 'Scene',
    preview: true,
    lifecycle,
    lease
  })
  const registry = createEditorDefinitionRegistry([])
  registry.register({
    type: 'binary-probe',
    createViewState: () => ({}),
    getProps: () => ({}),
    actionAdapter: { getState: () => null, writeState: () => {}, createGroups: () => [] },
    createSession: ({ tab, resources }) => ({
      resources: [
        resources.acquire(`probe:${tab.path}`, () =>
          createBinaryResource<number>({
            identity: `probe:${tab.path}`,
            sourcePaths: [tab.path],
            decode: bytes => bytes[0] ?? 0,
            encode: value => new Uint8Array([value]),
            clone: value => value,
            save: async () => {}
          })
        )
      ]
    })
  })
  const host = new TabHost({ registry })
  const workspace = useIdeWorkspace([], { tabHost: host })
  const first = workspace.openEditorTab(makeTab('one')).tab
  const reused = workspace.openEditorTab(makeTab('ignored'), tab => {
    tab.title = 'Reused'
  }).tab
  expect(reused.id).toBe(first.id)
  expect(reused.title).toBe('Reused')
  expect(workspace.groupStore.listTabs()).toHaveLength(1)
  const firstSession = host.acquire(first)
  const binary = firstSession.resources[0] as BinaryResource<number>
  await binary.load(new Uint8Array([1]))
  await binary.commit(2)
  expect(first.preview).toBe(false)
  expect(host.isDirty(first.id)).toBe(true)
  expect(firstSession.history?.canUndo).toBe(true)
  await firstSession.history?.undo()
  expect(binary.snapshot().value).toBe(1)

  // The feature's secondary path controls session identity, independently of the primary path.
  workspace.groupStore.remapPath('indexes', 'metadata')
  expect(first.path).toBe('assets/scene.bin')
  expect(first.indexPath).toBe('metadata/scene.json')
  const refreshed = host.acquire(first)
  expect(refreshed).not.toBe(firstSession)

  workspace.createGroupBeside(workspace.snapshot().focusedGroupId, 'after')
  const sibling = workspace.openEditorTab({ ...first, id: 'sibling', preview: false }).tab
  const siblingSession = host.acquire(sibling)
  expect(siblingSession.resources[0]).toBe(refreshed.resources[0])
  await host.close(first.id)
  workspace.closeTab(first.id)
  expect(releaseLease).not.toHaveBeenCalled()
  expect(host.resources.list()).toHaveLength(1)
  await host.close(sibling.id)
  workspace.closeTab(sibling.id)
  expect(releaseLease).toHaveBeenCalledExactlyOnceWith(first.lease)
  expect(host.resources.list()).toHaveLength(0)

  const preview = workspace.openEditorTab(makeTab('preview')).tab
  workspace.open({ path: 'plain.txt', content: 'text', preview: true })
  expect(workspace.groupStore.listTabs().map(tab => tab.id)).not.toContain(preview.id)
  expect(releaseLease).toHaveBeenCalledWith(preview.lease)
  const clearFirst = workspace.openEditorTab(makeTab('clear-one')).tab
  workspace.createGroupBeside(workspace.snapshot().focusedGroupId, 'after')
  workspace.openEditorTab({ ...clearFirst, id: 'clear-two', preview: false })
  await workspace.clear()
  expect(releaseLease.mock.calls.filter(([lease]) => lease === clearFirst.lease)).toHaveLength(1)
})

it('reveals and retains dynamic secondary sources for an independent contributed editor', async () => {
  let paths = ['assets/scene.bin', 'metadata/index.json', 'metadata/extra.json']
  const registry = createEditorDefinitionRegistry([])
  registry.register({
    type: 'binary-probe',
    getProps: () => ({}),
    createViewState: () => ({}),
    actionAdapter: { getState: () => null, writeState: () => {}, createGroups: () => [] },
    createSession: ({ resources }) => ({
      resources: [
        resources.acquire('multi-source-probe', () => ({
          ...createBinaryResource<number>({
            identity: 'multi-source-probe',
            decode: () => 1,
            encode: () => new Uint8Array([1]),
            clone: value => value
          }),
          get sourcePaths() {
            return paths
          },
          remapPath: (from: string, to: string) => {
            paths = paths.map(path => {
              const suffix = documentPathSuffix(path, from)
              return suffix === null ? path : `${to}${suffix}`
            })
          }
        }))
      ]
    })
  })
  const host = new TabHost({ registry })
  const workspace = useIdeWorkspace([], { tabHost: host })
  const first = workspace.openEditorTab({
    kind: 'binary-probe',
    id: 'first',
    title: 'Probe',
    path: paths[0]!,
    indexPath: '',
    lease: Symbol(),
    preview: false,
    lifecycle: { editable: true, identity: tab => tab.path, sourcePaths: tab => [tab.path] }
  } satisfies ProbeTab).tab
  host.acquire(first)
  for (const path of paths.slice(1))
    workspace.openInBackground({ path, content: '{}', dirty: true })
  const extra = workspace.getByPath('metadata/extra.json')!
  workspace.setActive(extra.id)
  expect(workspace.groupStore.getActiveTab()?.id).toBe(first.id)
  expect(workspace.groupStore.referencesPath(extra.path)).toBe(true)
  workspace.remapPath('metadata', 'indexes')
  expect(workspace.groupStore.findSourceOwner('indexes/extra.json')?.tab.id).toBe(first.id)
  workspace.createGroupBeside(workspace.snapshot().focusedGroupId, 'after')
  const sibling = workspace.openEditorTab({ ...first, id: 'sibling' }).tab
  host.acquire(sibling)
  workspace.closeTab(first.id)
  expect(workspace.getResource('indexes/extra.json')?.dirty.value).toBe(true)
  workspace.closeTab(sibling.id)
  expect(workspace.getByPath('indexes/index.json')).toBeUndefined()
  expect(workspace.getByPath('indexes/extra.json')).toBeUndefined()
  await workspace.clear()
})
