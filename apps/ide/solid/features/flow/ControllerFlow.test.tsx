import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { flush } from 'solid-js'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { jsoncNodeValue } from '@salpland/json-source'
import { createFlowSession } from '~/features/flow/flowEditorDefinition'
import { createFlowTab } from '~/features/flow/flowContracts'
import type { FlowResource } from '~/features/flow/flowEditorResource'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { CONTROLLER_LAYOUT } from '~/features/shared/controllerLayout'
import { ControllerFlow } from './ControllerFlow'

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})
afterEach(() => vi.restoreAllMocks())

const initial = `{
 // This controller shares a file.
 "animation_controllers":{
  "controller.animation.pig":{"states":{
    "default":{"animations":["unknown",{"walk":"q.speed"}],"transitions":[{"moving":"q.speed > 0"}],"on_entry":["/say hello"],"particle_effects":[{"effect":"dust"}]},
    "moving":{"transitions":[{"default":"!q.speed"}]}
  }},
  "controller.animation.other":{"states":{"default":{}}}
 }
}`
async function show(side: 'client' | 'server', text = initial, readonly = false, focus?: string) {
  const path = (side === 'client' ? 'RP' : 'BP') + '/animation_controllers/mobs/pig.jsonc'
  const disk = new Map([[path, text]])
  const store = new EditorResourceRegistry()
  const session = createFlowSession({
    tab: createFlowTab({ path, controllerSide: side, documentId: 'pig' }),
    resources: store,
    services: {
      readExternalText: async key => disk.get(key),
      saveText: async (key, value) => {
        disk.set(key, value)
      }
    }
  })
  const flow = session.resources[0]!.resource as FlowResource
  await flow.flush()
  const source = flow.sourceDocuments.value.source!
  const layout = flow.sourceDocuments.value.layout!
  const view = render(() => (
    <ControllerFlow
      model={{
        side,
        source,
        layout,
        readonly,
        controllerFocus: focus ? { id: focus } : undefined,
        openSource: vi.fn(),
        openFile: vi.fn()
      }}
    />
  ))
  return {
    flow,
    source,
    disk,
    path,
    close: () => {
      view.unmount()
      store.clear()
    }
  }
}

it.each(['client', 'server'] as const)(
  'edits a %s controller on the canonical document, undoes and saves JSONC',
  async side => {
    const f = await show(side)
    try {
      const canvas = await screen.findByRole('application', { name: 'Controller states' })
      fireEvent.keyDown(canvas, { key: 'ArrowRight' })
      flush()
      const input = await screen.findByRole('textbox', { name: 'Condition for moving' })
      expect(!!screen.queryByLabelText('Blend transition seconds')).toBe(side === 'client')
      input.focus()
      fireEvent.input(input, { target: { value: 'q.speed > 2' } })
      flush()
      input.blur()
      flush()
      const edited = initial.replace('q.speed > 0', 'q.speed > 2')
      await waitFor(() => expect(f.source.document.text.toString()).toBe(edited))
      await f.source.undo()
      expect(f.source.document.text.toString()).toBe(initial)
      await f.source.redo()
      await f.flow.save()
      expect(f.disk.get(f.path)).toBe(edited)
      expect(f.disk.has(CONTROLLER_LAYOUT)).toBe(false)
    } finally {
      f.close()
    }
  }
)

it('creates the first controller and its default state', async () => {
  const f = await show('server', '{"animation_controllers":{}}')
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Add controller' }))
    flush()
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    flush()
    expect(
      jsoncNodeValue(
        f.source.document.text.toString(),
        '/animation_controllers/controller.animation.new_1'
      )
    ).toEqual({ initial_state: 'default', states: { default: {} } })
    expect(screen.getByRole('application', { name: 'Controller states' })).toBeTruthy()
  } finally {
    f.close()
  }
})
it.each([
  '{',
  '{"animation_controllers":[]}',
  initial.replace('"moving":"q.speed > 0"', '"moving":{}')
])('blocks malformed controller edits and recovers after source repair', async text => {
  const f = await show('client', text)
  try {
    expect(screen.queryByRole('application')).toBeNull()
    expect(screen.getByRole('status')).toBeTruthy()
    expect(f.source.document.text.toString()).toBe(text)
    await f.source.commitSource(initial)
    expect(await screen.findByRole('application')).toBeTruthy()
  } finally {
    f.close()
  }
})

it('opens the requested controller in a shared file and keeps a read-only graph navigable', async () => {
  const f = await show('client', initial, true, 'controller.animation.other')
  try {
    const canvas = await screen.findByRole('application', { name: 'Controller states' })
    fireEvent.keyDown(canvas, { key: 'ArrowRight' })
    flush()
    expect(await screen.findByRole('textbox', { name: 'State name' })).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: 'Condition for moving' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Add state' }).hasAttribute('disabled')).toBe(true)
    fireEvent.keyDown(canvas, { key: 'Delete' })
    flush()
    expect(f.source.document.text.toString()).toBe(initial)
  } finally {
    f.close()
  }
})
