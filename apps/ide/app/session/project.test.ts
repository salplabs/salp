import { editorServices } from '../../test/editorServices'
import { createProjectLifetime } from '~/project/projectOperation'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { flush } from '@solidjs/signals'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { createIdeDocuments } from '~/files/useIdeDocuments'
import { createLifetime } from '~/shared/owner'
import { createConfigEditor } from './project'

vi.mock('@salplabs/ide-runtime/browser', async importOriginal => ({
  ...(await importOriginal<typeof import('@salplabs/ide-runtime/browser')>()),
  parseJsonc: async (source: string) => JSON.parse(source)
}))

const disposers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
})

function fixture() {
  const scope = createLifetime()
  const documents = scope.run(createIdeDocuments)
  disposers.push(async () => {
    scope.dispose()
    await documents.dispose()
  })
  const opened = { id: 'one', fs: {} } as OpenedProject
  documents.startProject(opened)
  return { documents, opened }
}

it('keeps unsaved config text when settings try to rewrite the project file', async () => {
  const { documents, opened } = fixture()
  documents.openInBackground({ path: 'config.json', content: '{}' })
  await documents.getResource('config.json')!.commit('{"name":"mine"}')
  flush()
  const save = vi.fn()
  documents.resources.bindServices(editorServices({ saveText: save }))
  const config = createConfigEditor(
    createProjectLifetime(createTestProjectWorkspace(opened), documents),
    documents
  )
  await expect(config.editProjectConfig(() => '{}')).rejects.toThrow('unsaved changes')
  expect(save).not.toHaveBeenCalled()
})

it('needs no saved config when nothing in it has to change', async () => {
  const { documents, opened } = fixture()
  documents.openInBackground({ path: 'config.json', content: '{}' })
  await documents.getResource('config.json')!.commit('{"worlds":["worlds/*"]}')
  flush()
  const save = vi.fn()
  documents.resources.bindServices(editorServices({ saveText: save }))
  const config = createConfigEditor(
    createProjectLifetime(createTestProjectWorkspace(opened), documents),
    documents
  )
  await config.editProjectConfig(source => source)
  expect(save).not.toHaveBeenCalled()
  expect(documents.getResource('config.json')!.snapshot().dirty).toBe(true)
})
