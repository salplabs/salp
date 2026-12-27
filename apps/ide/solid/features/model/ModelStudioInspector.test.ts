import { createRoot, createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { createInspectorHeading } from './ModelStudioInspector'
import type { PartsSelection } from './ModelParts'
import type { ModelController, ModelPreviewController } from './useModelRuntime'

it('keeps a renamed effect picked under its new name', async () => {
  const setEffect = vi.fn()
  const rename = vi.fn(async () => null)
  const { heading, dispose } = createRoot(dispose => {
    const [focus] = createSignal('effects')
    const heading = createInspectorHeading({
      api: { studioFocus: [focus], animationClips: {} } as unknown as ModelController,
      preview: {
        exposed: {
          entity: () => ({
            definition: { description: { particle_effects: { smoke: 'demo:smoke' } } }
          }),
          renameShortName: rename
        }
      } as unknown as ModelPreviewController,
      selection: {
        look: () => null,
        controller: () => null,
        effect: () => ({ kind: 'particle', name: 'smoke' }),
        setEffect,
        setNotice: vi.fn()
      } as unknown as PartsSelection,
      openFile: vi.fn()
    })
    return { heading, dispose }
  })
  heading.startRename()
  heading.setDraft('puff')
  flush()
  await heading.commit()
  expect(rename).toHaveBeenCalledWith('particle', 'smoke', 'puff')
  expect(setEffect).toHaveBeenCalledWith({ kind: 'particle', name: 'puff' })
  dispose()
})
