import { editorServices } from '../../../test/editorServices'
import { expect, it } from 'vitest'
import { createTextureSession } from './textureSession'
import { createTextureTab, type TextureEditorContext } from './textureContracts'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'

it('hands panes the texture context of the project that it was opened in', () => {
  const readBytes: TextureEditorContext['readBytes'] = async () => new Uint8Array([1])
  const services = editorServices({ contexts: { texture: { readBytes } } })
  const resources = new EditorResourceRegistry(services)
  const session = createTextureSession({
    tab: createTextureTab({ path: 'RP/stone.tga' }),
    resources
  })
  // Panes compare the context to drop answers that belong to another one.
  expect(session.context).toBe(services.contexts.texture)
  for (const handle of session.resources) handle.release()
  resources.clear()
})
