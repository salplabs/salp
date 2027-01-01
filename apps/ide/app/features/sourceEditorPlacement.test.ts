import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createMemo, createSignal } from '@solidjs/signals'

import { afterEach, expect, it, vi } from 'vitest'
import { createIdeDocuments } from '~/composables/useIdeDocuments'
import { useIdeFileOpeners } from '~/composables/useIdeFileOpeners'
import { installIdeComposition } from '~/workbench/editor/ideComposition'
import { createIdeComposition } from './composeIdeContributions'
import { jsonFormFileOpeners } from './json-form/jsonFormFileOpeners'

vi.mock('~/utils/bedrockFileTypes', () => ({
  bedrockFileType: () => 'probe',
  knownBedrockFileType: () => 'probe',
  resolveBedrockFileType: async () => 'probe'
}))
// Leave the choice to the contributed rule; the Settings default for plain
// JSON would otherwise open the text editor before any contributed opener.
vi.mock('~/utils/editorDefaults', async importOriginal => ({
  ...(await importOriginal<typeof import('~/utils/editorDefaults')>()),
  defaultEditorFor: () => undefined
}))

afterEach(() => vi.unstubAllGlobals())

function routingFixture() {
  const documents = createIdeDocuments()
  const readText = vi.fn(async () => 'disk source')
  const readBytes = vi.fn(async () => new Uint8Array([1]))
  const project = createTestProjectWorkspace({ id: 'source-routing', fs: { readText, readBytes } })
  const openers = useIdeFileOpeners({
    workspace: project as never,
    documents,
    panels: { showPanel: vi.fn() } as never,
    languageService: { connection: createSignal(null) } as never,
    modelPreviewContext: createMemo(() => null),
    textureContext: createMemo(() => null),
    requestFeatureGroup: async () => ({}),
    editor: createSignal(null)[0]
  })
  return { documents, openers, readText }
}

function groupWithContext(documents: ReturnType<typeof createIdeDocuments>, tabId: string) {
  const context = documents.open({
    path: 'context/group-anchor.txt',
    content: 'context',
    preview: false
  }).tab
  expect(documents.tabGroups.merge(tabId, context.id)).toBe(true)
  documents.tabGroups.selectGroup(tabId, 'feature:cow', 'demo:cow')
  documents.setActiveTab(documents.focusedGroupId(), tabId)
}

it.each(['target', 'independent'] as const)(
  'preserves %s pane placement through a default contributed source opener',
  async placement => {
    const f = routingFixture()
    const openerId = `source-placement-${placement}`
    const path = 'group/source.json'
    installIdeComposition(() =>
      createIdeComposition([
        {
          id: openerId,
          openers: [
            {
              ...jsonFormFileOpeners[0]!,
              id: openerId,
              supports: () => true,
              opensByDefault: target => target.path === path
            }
          ],
          load: async () => ({})
        }
      ])
    )
    try {
      await f.openers.openWith(openerId, path)
      const original = f.documents.activeTab()!
      const home = f.documents.focusedGroupId()
      groupWithContext(f.documents, original.id)
      const source = f.documents.getResource(path)!
      await source.commitSource('{"draft":true}')
      const target = f.documents.createGroupBeside(home, 'after')!
      if (placement === 'target') f.documents.focusGroup(home)
      await f.openers.openExplorerFile(path, {
        preview: false,
        ...(placement === 'target' ? { targetGroupId: target } : { reuseExisting: false })
      })
      const independent = f.documents.activeTab()!
      expect(f.documents.focusedGroupId()).toBe(target)
      expect(independent.kind).toBe('json-form')
      expect(independent.id).not.toBe(original.id)
      expect(f.documents.groupStore.getGroup(home)?.tabIds).toContain(original.id)
      expect(f.documents.groupStore.getGroup(target)?.tabIds).toContain(independent.id)
      expect(f.documents.getResource(path)).toBe(source)
      expect(source.source.value).toBe('{"draft":true}')
      expect(source.dirty.value).toBe(true)
      expect(
        f.documents.tabs().filter(tab => tab.kind === 'json-form' && tab.path === path)
      ).toHaveLength(2)
      expect(f.readText).toHaveBeenCalledOnce()
    } finally {
      installIdeComposition(createIdeComposition)
      await f.documents.dispose()
    }
  }
)
