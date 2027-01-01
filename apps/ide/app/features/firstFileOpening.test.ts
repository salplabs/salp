import { describe, expect, it, vi } from 'vitest'
import { modelFileOpeners } from '~/features/model/modelFileOpeners'
import {
  particleEditFileOpener,
  particlePreviewFileOpener
} from '~/features/particle/particleFileOpeners'
import { serverEntityFileOpener } from '~/features/serverPreview/serverPreviewFileOpeners'
import { WorkspaceSources } from '@salplabs/ide-core/workspace'
import type { FileOpenerHost } from '~/files/fileOpeners'

vi.mock('~/files/bedrockFileTypes', () => ({
  resolveBedrockFileType: vi.fn(async (path: string) =>
    path.includes('particle') ? 'particle' : path.includes('entities') ? 'entity' : 'geometry'
  ),
  bedrockFileType: () => 'geometry'
}))

function host() {
  const opened = { fs: { readText: vi.fn(() => new Promise<string>(() => {})) } }
  return {
    project: () => opened,
    requestFeatureGroup: vi.fn(() => new Promise(() => {})),
    documents: {
      getResource: () => undefined,
      controller: { sources: new WorkspaceSources() },
      openEditorTab: vi.fn()
    },
    showEditor: vi.fn(),
    placeEditor: vi.fn(),
    warn: vi.fn(),
    fail: vi.fn()
  }
}

describe('first visual file opening', () => {
  it.each([
    [modelFileOpeners, 'model-edit', 'RP/models/test.geo.json', 'openEditorTab'],
    [[particleEditFileOpener], 'particle-edit', 'RP/particles/test.json', 'openEditorTab'],
    [[particlePreviewFileOpener], 'particle-preview', 'RP/particles/test.json', 'openEditorTab'],
    [[serverEntityFileOpener], 'server-entity-preview', 'BP/entities/test.json', 'openEditorTab']
  ] as const)(
    'publishes %s / %s without waiting on LSP or duplicate source reads',
    async (openers, id, path, method) => {
      const h = host()
      await openers.find(opener => opener.id === id)!.open!(
        { path, intent: 'explicit' },
        h as unknown as FileOpenerHost
      )
      expect(h.documents[method].mock.calls[0]?.[0]).toEqual(expect.objectContaining({ path }))
      expect(h.project().fs.readText).not.toHaveBeenCalled()
      expect(h.requestFeatureGroup).not.toHaveBeenCalled()
      expect(h.warn).not.toHaveBeenCalled()
      expect(h.fail).not.toHaveBeenCalled()
    }
  )
})
