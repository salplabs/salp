import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createMemo, createSignal } from '@solidjs/signals'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { ideContributions } from '~/workbench/editor/ideComposition'
import { installFeatures } from '../../test/installFeatures'
import { createIdeDocuments } from './useIdeDocuments'
import { useIdeFileOpeners } from './useIdeFileOpeners'
import { resetPreference, updatePreference } from '~/utils/idePreferences'

vi.mock('~/composables/useToast', () => ({ useToast: () => ({ add: vi.fn() }) }))
vi.mock('~/utils/bedrockFileTypes', () => ({
  bedrockFileType: () => 'particle',
  knownBedrockFileType: () => 'particle',
  resolveBedrockFileType: async () => 'particle'
}))

afterEach(() => resetPreference('editorWorkflow'))

it('routes plain opens through the chosen workflow while Open With still runs the named editor', async () => {
  const documents = createIdeDocuments()
  const project = createTestProjectWorkspace({
    id: 'workflow',
    fs: { readText: async () => '{}', readBytes: async () => new Uint8Array() }
  })
  const open = vi.fn()
  const previous = ideContributions().listFeatures()
  installFeatures([
    {
      id: 'particle-test',
      load: async () => ({}),
      openers: [
        {
          id: 'particle-edit',
          actionId: 'particle.test',
          label: 'Particle Studio',
          icon: 'sparkles',
          supports: ({ fileType }) => fileType === 'particle',
          opensByDefault: ({ fileType }) => fileType === 'particle',
          open
        }
      ]
    }
  ])
  const text = vi.spyOn(documents, 'open')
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
  try {
    await openers.openExplorerFile('RP/particles/a.json')
    expect(open).toHaveBeenCalledOnce()

    updatePreference('editorWorkflow', 'coder')
    await openers.openExplorerFile('RP/particles/b.json')
    expect(open).toHaveBeenCalledOnce()
    expect(text).toHaveBeenCalledWith(expect.objectContaining({ path: 'RP/particles/b.json' }))

    await openers.openWith('particle-edit', 'RP/particles/b.json')
    expect(open).toHaveBeenCalledTimes(2)
    expect(open.mock.calls[1]![0]).toMatchObject({ intent: 'explicit' })
  } finally {
    installFeatures(previous)
    await documents.dispose()
  }
})
