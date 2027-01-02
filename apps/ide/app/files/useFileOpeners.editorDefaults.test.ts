import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createMemo } from '@solidjs/signals'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { openingEditor, replaceEditors } from '../../test/editors'
import { createWorkspaceDocuments } from '../../test/workspace'
import { useFileOpeners } from './useFileOpeners'
import { resetPreference, updatePreference } from '~/settings/preferences'

vi.mock('~/shell/notifications/useToast', () => ({ useToast: () => ({ add: vi.fn() }) }))
vi.mock('./bedrockFileTypes', () => ({
  bedrockFileType: () => 'particle',
  knownBedrockFileType: () => 'particle',
  resolveBedrockFileType: async () => 'particle'
}))

afterEach(() => resetPreference('editorWorkflow'))

it('routes plain opens through the chosen workflow while Open With still runs the named editor', async () => {
  const project = createTestProjectWorkspace({
    id: 'workflow',
    fs: { readText: async () => '{}', readBytes: async () => new Uint8Array() }
  })
  const open = vi.fn()
  const restoreEditors = replaceEditors([
    openingEditor(
      'particle-edit',
      {
        label: 'Particle Studio',
        supports: ({ fileType }) => fileType === 'particle',
        opensByDefault: ({ fileType }) => fileType === 'particle',
        open
      },
      async () => {}
    )
  ])
  const documents = createWorkspaceDocuments()
  const text = vi.spyOn(documents, 'open')
  const openers = useFileOpeners({
    workspace: project as never,
    documents,
    panels: { showPanel: vi.fn() } as never,
    languageService: { connection: () => null } as never,
    modelPreviewContext: createMemo(() => null),
    textureContext: createMemo(() => null),
    requestFeatureGroup: async () => ({}),
    editor: () => null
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
    restoreEditors()
    await documents.dispose()
  }
})
