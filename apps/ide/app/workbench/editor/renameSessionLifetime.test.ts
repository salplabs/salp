import { expect, it } from 'vitest'
import type { EditorTabBase } from '~/workbench/tabs/editorTabs'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'
import { installEditor } from '../../../test/editors'
import { TabHost } from './tabHost'
import { useWorkspace } from '../../../test/workspace'
import { createBinaryResource } from '~/workbench/resources/binaryResource'
import type { BinaryResource } from '~/workbench/resources/editorResources'

interface RenameProbeTab extends EditorTabBase {
  kind: 'rename-probe'
  path: string
}

declare module '~/workbench/tabs/editorTabs' {
  interface ContributedEditorTabs {
    'rename-probe'?: RenameProbeTab
  }
}

installEditor('rename-probe', { icon: 'i-probe', editable: true })

it('recreates a session with captured source paths when its resource has not opted into retaining rename lifetime', async () => {
  const writes: string[] = []
  const registry = createEditorDefinitionRegistry([])
  registry.register({
    kind: 'rename-probe',
    createViewState: () => ({}),
    actionAdapter: { getState: () => null, writeState: () => {}, createGroups: () => [] },
    createSession: ({ tab, resources }) => {
      // An unmigrated editor captures its source path when its session starts.
      const path = tab.path
      return {
        resources: [
          resources.acquire(`rename-probe:${path}`, () =>
            createBinaryResource<number>({
              identity: `rename-probe:${path}`,
              sourcePaths: [path],
              decode: bytes => bytes[0] ?? 0,
              encode: value => new Uint8Array([value]),
              clone: value => value,
              save: async () => {
                writes.push(path)
              }
            })
          )
        ]
      }
    }
  })
  const host = new TabHost(registry)
  const workspace = useWorkspace([], { tabHost: host })
  const tab = workspace.openEditorTab({
    kind: 'rename-probe',
    id: 'rename-probe',
    path: 'assets/old.bin',
    title: 'Probe',
    preview: false
  } satisfies RenameProbeTab).tab
  try {
    const original = host.acquire(tab)
    await (original.resources[0] as BinaryResource<number>).load(new Uint8Array([1]))
    workspace.remapPath('assets/old.bin', 'assets/new.bin')
    const renamed = host.acquire(tab)
    expect(renamed).not.toBe(original)
    expect(renamed.resources[0]).not.toBe(original.resources[0])
    const resource = renamed.resources[0] as BinaryResource<number>
    await resource.load(new Uint8Array([1]))
    await resource.commit(2)
    await resource.save()
    expect(writes).toEqual(['assets/new.bin'])
    expect(resource.sourcePaths).toEqual(['assets/new.bin'])
  } finally {
    await workspace.disposeActivation()
  }
})
