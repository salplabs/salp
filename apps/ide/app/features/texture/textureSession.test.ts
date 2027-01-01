import { expect, it } from 'vitest'
import { createTextureSession } from './textureSession'
import { createTextureTab, type TextureEditorContext } from './textureContracts'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'

it('hands panes the shared texture context, which reads buffers, project, then vanilla', () => {
  const resources = new EditorResourceRegistry()
  let host: TextureEditorContext | null = {
    readBytes: async () => new Uint8Array([1])
  } as TextureEditorContext
  resources.bindServices({ getContext: () => host })
  const session = createTextureSession({
    tab: createTextureTab({ path: 'RP/stone.tga', objectUrl: 'blob:stone', mime: 'image/x-tga' }),
    resources
  })
  const getContext = session.context as () => TextureEditorContext | null
  const first = getContext()
  // Context identity is the pane's async metadata ownership boundary.
  expect(first).toBe(host)
  expect(getContext()).toBe(first)
  host = { ...host! }
  expect(getContext()).toBe(host)
  host = null
  expect(getContext()).toBeNull()
  for (const handle of session.resources) handle.release()
  resources.clear()
})
