import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, it } from 'vitest'
import { setDescriptionField, type EditableGeometry } from '@salplabs/editor-model'
import {
  useModelElementCommands,
  type ModelElementCommandContext
} from '../runtime/useModelElementCommands'
import { ModelInspector } from './ModelInspector'
import { type InspectorHeading } from './ModelInspectorHeading'
import { ModelStudioInspector } from './ModelStudioInspector'
import type { PartsSelection } from './partsSelection'
import type { ModelController, ModelPreviewController } from './useModelRuntime'

async function openInspector() {
  const geometry: EditableGeometry = {
    description: { identifier: 'geometry.test', texture_width: 64, texture_height: 64 },
    bones: [{ name: 'root', cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [10, 10] }] }]
  }
  const [activeGeometry, selectGeometry] = createSignal(geometry)
  const { updateTextureSize } = useModelElementCommands({
    activeGeometry,
    mutate: (action: () => void) => action()
  } as unknown as ModelElementCommandContext)
  const api = {
    activeGeometry,
    updateTextureSize,
    currentBone: () => null,
    currentCube: () => null,
    currentLocator: () => null
  } as unknown as ModelController
  const view = render(() => <ModelInspector api={api} />)

  fireEvent.click(view.getByRole('button', { name: /Geometry/ }))
  flush()
  fireEvent.click(await view.findByRole('switch', { name: 'Scale UVs with the texture size' }))
  flush()
  return { view, geometry, selectGeometry }
}

it.each(['width', 'height'] as const)(
  'scales box UVs from the original texture %s after repeated steps',
  async axis => {
    const { view, geometry } = await openInspector()
    try {
      const field = view.getByRole('spinbutton', { name: 'Texture ' + axis })
      fireEvent.focus(field)
      for (let i = 0; i < 64; i++) fireEvent.keyDown(field, { key: 'ArrowUp' })
      fireEvent.blur(field)
      flush()
      expect(geometry.description[`texture_${axis}`]).toBe(128)
      expect(geometry.bones[0]!.cubes[0]!.uv).toEqual(axis === 'width' ? [20, 10] : [10, 20])
    } finally {
      view.unmount()
    }
  }
)

it('cancels the texture drag when another geometry replaces the selection', async () => {
  const { view, geometry, selectGeometry } = await openInspector()
  try {
    const handle = view
      .getByRole('spinbutton', { name: 'Texture width' })
      .parentElement!.querySelector('[data-slot="scrub-handle"]')!
    const pointer = (target: EventTarget, type: string, clientX: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.assign(event, { button: 0, pointerId: 3, clientX, clientY: 0 })
      target.dispatchEvent(event)
    }
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
    pointer(handle, 'pointerdown', 10)
    pointer(document, 'pointermove', 14)
    await frame()
    pointer(document, 'pointermove', 270)
    await frame()
    flush()
    const other = structuredClone(geometry)
    setDescriptionField(other, 'texture_width', 256)
    selectGeometry(other)
    flush()
    await frame()
    pointer(document, 'pointerup', 270)
    flush()
    expect(other.description.texture_width).toBe(256)
    expect(other.bones[0]!.cubes[0]!.uv).toEqual([10, 10])
  } finally {
    view.unmount()
  }
})

it('ignores a keyboard draft blurred while replacing its geometry', async () => {
  const { view, geometry, selectGeometry } = await openInspector()
  try {
    const field = view.getByRole('spinbutton', { name: 'Texture width' })
    field.focus()
    for (let i = 0; i < 64; i++) fireEvent.keyDown(field, { key: 'ArrowUp' })
    const other = structuredClone(geometry)
    setDescriptionField(other, 'texture_width', 256)
    selectGeometry(other)
    flush()
    // Chromium blurs the focused input when the old geometry's fields are removed.
    fireEvent.blur(field)
    flush()
    expect(other.description.texture_width).toBe(256)
    expect(other.bones[0]!.cubes[0]!.uv).toEqual([10, 10])
  } finally {
    view.unmount()
  }
})

it('keeps the active controller exits and condition results current', () => {
  const [state, setState] = createSignal('default')
  const [fires, setFires] = createSignal(0)
  let target = 'walking'
  const preview = {
    exposed: {
      blockDocument: () => null,
      controllerStates: () => ({ controller: state() }),
      controllerTransitions: () => [{ target, condition: 'q.is_moving', value: fires() }]
    }
  }
  const api = { studioFocus: () => 'behaviour', currentCube: () => null, currentBone: () => null }
  const selection = { look: () => null, controller: () => 'controller' }
  const view = render(() => (
    <ModelStudioInspector
      api={api as unknown as ModelController}
      selection={selection as unknown as PartsSelection}
      preview={preview as unknown as ModelPreviewController}
      heading={{} as InspectorHeading}
    />
  ))
  try {
    flush()
    const exits = view.getByRole('list', { name: 'Ways out' })
    expect(exits.textContent).toContain('walking')
    target = 'idle'
    setState('walking')
    flush()
    expect(exits.textContent).toContain('idle')
    expect(exits.textContent).toContain('waits')
    const trigger = view.getByRole('img', { name: 'q.is_moving' })
    trigger.focus()
    setFires(1)
    flush()
    expect(exits.textContent).toContain('fires')
    expect(document.activeElement === trigger).toBe(true)
  } finally {
    view.unmount()
  }
})
