import { editorServices } from '../../test/editorServices'
import { describe, expect, it, vi } from 'vite-plus/test'
import { parseIdeProjectConfig } from '@salplabs/ide-runtime/browser'
import { createDocumentServices } from '../../test/documentServices'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createIdeDocuments } from '../files/useIdeDocuments'
import { useProjectConfig } from './useProjectConfig'
import { createLifetime } from '~/runtime/owner'
import { createProjectLifetime } from '~/utils/projectOperation'

vi.mock('@salplabs/ide-runtime/browser', () => ({
  parseIdeProjectConfig: vi.fn(async (source: string) => JSON.parse(source))
}))

function setup() {
  const documents = createIdeDocuments()
  const readText = vi.fn(async () => '{"old":true}')
  const writeText = vi.fn(async () => {})
  const publishOverlay = vi.fn()
  documents.resources.bindServices(editorServices({ readExternalText: readText, publishOverlay }))
  const opened = createTestProjectWorkspace(
    {
      id: 'project',
      name: 'demo',
      origin: 'native',
      locationKey: '/tmp/demo',
      fs: { readText, writeText },
      session: { applyChanges: vi.fn(async () => {}) }
    },
    documents
  )
  const scope = createLifetime()
  const lifetime = createProjectLifetime(opened as never, documents)
  const config = scope.run(() => useProjectConfig({ workspace: opened as never, lifetime }))
  return { documents, config, readText, writeText, scope, opened }
}

describe('project config persistence', () => {
  it('ignores an old project refresh that finishes after the new project loads', async () => {
    const { config, opened, readText, scope } = setup()
    let finishParse!: (config: ReturnType<typeof JSON.parse>) => void
    vi.mocked(parseIdeProjectConfig).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishParse = resolve
        })
    )
    const oldRefresh = config.refreshProjectContext('{"namespace":"old"}')
    try {
      readText.mockResolvedValue('{"namespace":"new","packs":{"resourcePack":"new/RP"}}')
      opened.select(() => ({ ...opened.projectNow(), id: 'next-project' }))
      await vi.waitFor(() => expect(config.projectNamespace()).toBe('new'))
      finishParse({ namespace: 'old', packs: { behaviorPack: 'old/BP' } })
      await oldRefresh
      expect(config.projectNamespace()).toBe('new')
      expect(config.packRoots()).toEqual({ resourcePack: 'new/RP' })
    } finally {
      scope.dispose()
    }
  })

  it('finishes a queued config save and refreshes namespace and pack roots', async () => {
    const { documents, config, opened, writeText, scope } = setup()
    const { saves } = scope.run(() =>
      createDocumentServices({
        lifetime: createProjectLifetime(opened as never, documents),
        documents,
        editor: () => null,
        refreshProjectContext: config.refreshProjectContext
      })
    )
    documents.resources.bindServices(editorServices({ saveText: saves.saveText }))
    documents.openInBackground({ path: 'config.json', content: '{"old":true}' })
    const resource = documents.getResource('config.json')!
    const source = '{"namespace":"updated","packs":{"behaviorPack":"./behavior/"},"indentSpaces":2}'
    await resource.commit(source)
    let saved: boolean | undefined
    const saving = resource.save().then(result => {
      saved = result
    })
    try {
      await vi.waitFor(() => expect(saved).toBe(true))
      await saving
      expect(writeText).toHaveBeenCalledWith('config.json', source)
      expect(parseIdeProjectConfig).toHaveBeenCalledWith(source)
      expect(config.projectNamespace()).toBe('updated')
      expect(config.indentSpaces()).toBe(2)
      expect(config.packRoots()).toEqual({ behaviorPack: 'behavior' })
      expect(resource.dirty.value).toBe(false)
      expect(resource.saving.value).toBe(false)
    } finally {
      scope.dispose()
    }
  })
})
