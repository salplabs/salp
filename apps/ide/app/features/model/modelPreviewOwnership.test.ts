import { editorServices } from '../../../test/editorServices'
import { describe, expect, it, vi } from 'vitest'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'
import { TabHost } from '~/workbench/editor/tabHost'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import type { PreviewResource } from '~/workbench/resources/editorResources'
import { createModelEditTab, createModelPreviewTab } from './modelContracts'

vi.mock('~/files/bedrockFileTypes', () => ({
  bedrockFileType: () => 'geometry',
  resolveBedrockFileType: async () => 'geometry'
}))

type Viewer = { dispose(): void }

function runtime(session: ReturnType<TabHost['acquire']>) {
  return session.resources.find(resource => resource.kind === 'preview') as PreviewResource<Viewer>
}

describe('renamed Model preview ownership', () => {
  it.each([createModelEditTab, createModelPreviewTab])(
    'keeps the retained viewer separate from a recreated source at its old path',
    async createTab => {
      const host = new TabHost({
        registry: createEditorDefinitionRegistry(),
        resources: new EditorResourceRegistry(
          editorServices({
            readExternalText: async () => '{}',
            parseJsonc: JSON.parse
          })
        )
      })
      const workspace = useIdeWorkspace([], { tabHost: host })
      const oldPath = 'RP/models/original.geo.json'
      const movedPath = 'RP/models/renamed.geo.json'
      const tab = workspace.openEditorTab(createTab({ path: oldPath, preview: false })).tab
      try {
        const session = host.acquire(tab)
        const retained = runtime(session)
        const viewer = { dispose: vi.fn() }
        retained.attach(viewer, retained.begin())

        workspace.remapPath(oldPath, movedPath)
        expect(host.acquire(tab)).toBe(session)
        const recreated = runtime(host.acquire(createTab({ path: oldPath, preview: false })))
        expect(recreated).not.toBe(retained)
        recreated.attach({ dispose: vi.fn() }, recreated.begin())
        recreated.reset()
        expect(viewer.dispose).not.toHaveBeenCalled()
        expect(retained.snapshot().value).toBe(viewer)

        const split = runtime(host.acquire(createTab({ path: movedPath, preview: false })))
        expect(split).toBe(retained)
        expect(retained.sourcePaths).toEqual([movedPath])
      } finally {
        await workspace.disposeActivation()
      }
    }
  )
})
