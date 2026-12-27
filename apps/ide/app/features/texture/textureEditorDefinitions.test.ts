import { expect, it, vi } from 'vitest'
import { textureEditorDefinitions } from './textureEditorDefinitions'
import {
  createTextureTab,
  type TextureEditorContext,
  type TextureSetupPayload
} from './textureContracts'
import type { EditorPaneRenderContext } from '~/workbench/editor/editorRegistry'

it('keeps Texture Studio commands and readonly props on the same resource definition', () => {
  const definition = textureEditorDefinitions[0]!
  const tab = createTextureTab({ path: 'RP/stone.png', objectUrl: 'blob:stone', mime: 'image/png' })
  const updatePreview = vi.fn()
  const requestSetup = vi.fn()
  const texture = {
    readBytes: vi.fn(),
    actions: { updatePreview, requestSetup }
  } as unknown as TextureEditorContext
  const context = {
    tab,
    session: { context: texture },
    viewState: {},
    actions: { emit: vi.fn() }
  } as unknown as EditorPaneRenderContext
  const props = definition.getProps(context)
  expect(props.context).toBe(texture)
  expect(props.objectUrl).toBe(tab.objectUrl)
  ;(props.onTextureUpdated as (payload: { path: string; objectUrl: string }) => void)({
    path: tab.path,
    objectUrl: 'blob:updated'
  })
  ;(props.onTextureSetup as (payload: TextureSetupPayload) => void)({
    kind: 'texture-set',
    width: 16,
    height: 32
  })
  expect(updatePreview).toHaveBeenCalledExactlyOnceWith({
    path: tab.path,
    objectUrl: 'blob:updated'
  })
  expect(requestSetup).toHaveBeenCalledExactlyOnceWith({
    path: tab.path,
    kind: 'texture-set',
    width: 16,
    height: 32
  })
  expect(context.actions.emit).not.toHaveBeenCalled()
  context.session = { ...context.session, context: null }
  expect(definition.getProps(context)).toEqual({ path: tab.path, objectUrl: tab.objectUrl })
})
