import { editorCatalog } from '../../test/editors'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createMemo } from '@solidjs/signals'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createWorkspaceDocuments } from '../../test/workspace'
import { useFileOpeners } from './useFileOpeners'
import { createOpenedFileStore } from './openedFiles'
import { clearBedrockFileTypeCache } from './bedrockFileTypes'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'

const resolveAnimationAssets = vi.hoisted(() => vi.fn(async () => null))
vi.mock('~/features/model/previewAssets', async original => ({
  ...(await original<typeof import('~/features/model/previewAssets')>()),
  resolveAnimationAssets
}))

const classifyBedrockFile = vi.hoisted(() =>
  vi.fn<(...args: [string, string?]) => Promise<string | null>>()
)
vi.mock('@salplabs/ide-runtime/browser', async original => ({
  ...(await original<typeof import('@salplabs/ide-runtime/browser')>()),
  classifyBedrockFile,
  parseJsonc: async (source: string) => JSON.parse(source),
  parseTextureSet: async () => ({})
}))

const model = '{"minecraft:geometry":[]}'
const particle = '{"particle_effect":{}}'
const documentsToDispose: ReturnType<typeof createWorkspaceDocuments>[] = []
beforeEach(() => {
  clearBedrockFileTypeCache()
  resolveAnimationAssets.mockClear()
  classifyBedrockFile.mockReset()
  classifyBedrockFile.mockImplementation(async (_path, source = '') =>
    source.includes('particle_effect')
      ? 'particle'
      : source.includes('minecraft:geometry')
        ? 'geometry'
        : null
  )
})
afterEach(async () => {
  for (const documents of documentsToDispose.splice(0)) await documents.dispose()
  vi.unstubAllGlobals()
})

function fixture(source: string, modelContext: ModelPreviewContext | null = null) {
  const documents = createWorkspaceDocuments()
  documentsToDispose.push(documents)
  const files = createOpenedFileStore(editorCatalog().tabs)
  const read = vi.fn<() => Promise<Uint8Array>>(async () => new TextEncoder().encode(source))
  const path = files.add({
    id: 'external',
    name: 'custom.json',
    read,
    write: vi.fn(async () => {})
  })
  const waitForIndex = vi.fn(async () => {})
  const openers = useFileOpeners({
    workspace: createTestProjectWorkspace(null) as never,
    documents,
    openedFiles: files,
    panels: { showPanel: vi.fn() } as never,
    languageService: { connection: () => null, waitForIndex } as never,
    modelPreviewContext: createMemo(() => modelContext),
    textureContext: createMemo(() => null),
    requestFeatureGroup: async () => ({}),
    editor: () => null
  })
  return { documents, files, path, read, waitForIndex, openers }
}

it.each([
  [model, 'model-edit'],
  [particle, 'particle-edit']
])(
  'opens inferred standalone JSON in its visual editor without a project (%s)',
  async (source, kind) => {
    const f = fixture(source!)
    await f.openers.openExplorerFile(f.path, { preview: false })
    expect(classifyBedrockFile).toHaveBeenCalledWith(f.path, source)
    expect(f.documents.tabs()).toEqual([expect.objectContaining({ kind, path: f.path })])
    expect(f.waitForIndex).not.toHaveBeenCalled()
  }
)

it('uses unsaved canonical JSON for an explicit standalone visual editor', async () => {
  const f = fixture(model)
  f.documents.open({ path: f.path, content: model, preview: false })
  await f.documents.getResource(f.path)!.commit(particle)
  await f.openers.openWith('particle-edit', f.path)
  expect(classifyBedrockFile).toHaveBeenCalledWith(f.path, particle)
  expect(f.documents.tabs().some(tab => tab.kind === 'particle-edit')).toBe(true)
  expect(f.documents.getResource(f.path)!.source.value).toBe(particle)
})

it.each(['activation', 'original handle'] as const)(
  'ignores a delayed standalone read after its %s is released',
  async change => {
    const f = fixture(model)
    const disk = Promise.withResolvers<Uint8Array>()
    f.read.mockReturnValueOnce(disk.promise)
    const opening = f.openers.openExplorerFile(f.path)
    await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce())
    if (change === 'activation') await f.documents.disposeActivation()
    else f.files.clear()
    disk.resolve(new TextEncoder().encode(model))
    await opening
    expect(f.documents.tabs()).toEqual([])
    expect(classifyBedrockFile).not.toHaveBeenCalled()
  }
)

it('ignores standalone inference that finishes after the document activation closes', async () => {
  const f = fixture(model)
  const inference = Promise.withResolvers<string | null>()
  classifyBedrockFile.mockReturnValueOnce(inference.promise)
  const opening = f.openers.openExplorerFile(f.path)
  await vi.waitFor(() => expect(classifyBedrockFile).toHaveBeenCalledOnce())
  await f.documents.disposeActivation()
  inference.resolve('geometry')
  await opening
  expect(f.documents.tabs()).toEqual([])
})

it('opens standalone animation JSON as text when its default editor has no linked geometry', async () => {
  const source = '{"animations":{"animation.demo.walk":{"bones":{"body":{}}}}}'
  const context = {} as ModelPreviewContext
  const f = fixture(source, context)
  classifyBedrockFile.mockResolvedValue('clientAnimation')
  await f.openers.openExplorerFile(f.path, { preview: false })
  expect(classifyBedrockFile).toHaveBeenCalledWith(f.path, source)
  expect(resolveAnimationAssets).toHaveBeenCalledExactlyOnceWith(context, f.path)
  expect(f.waitForIndex).not.toHaveBeenCalled()
  expect(f.documents.tabs()).toEqual([expect.objectContaining({ kind: 'file', path: f.path })])
  expect(f.documents.getResource(f.path)?.source.value).toBe(source)
})
