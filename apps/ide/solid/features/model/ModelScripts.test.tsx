import { editJsonc, type Jsonc } from '@salplabs/json-source'
import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor, within } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { ModelScripts } from './ModelScripts'
import type { PartsSelection } from './ModelParts'
import type { ModelPreviewController } from './useModelRuntime'

// The Molang field is a code editor with its own tests; here it is a plain input.
vi.mock('./ModelExpressionField', () => ({
  ModelExpressionField: (props: {
    label: string
    value: string
    onCommit(value: string): void
  }) => (
    <input
      aria-label={props.label}
      value={props.value}
      onBlur={event => props.onCommit(event.currentTarget.value)}
    />
  )
}))

const file = `{
  "minecraft:client_entity": {
    "description": {
      "identifier": "demo:pig",
      "animations": { "walk": "animation.pig.walk", "look": "animation.common.look", "move": "controller.animation.pig.move" },
      "scripts": {
        "pre_animation": ["variable.tcos0 = Math.cos(query.life_time * 20) * 15;"],
        "animate": ["move", { "look": "query.has_target" }]
      }
    }
  }
}`

function setup() {
  const [text, setText] = createSignal(file)
  const scripts = () =>
    JSON.parse(text())['minecraft:client_entity'].description.scripts as Record<string, unknown>
  const exposed = {
    entity: () => ({
      definition: { description: JSON.parse(text())['minecraft:client_entity'].description }
    }),
    entityOwnerPath: () => 'RP/entity/pig.json',
    canWriteProject: () => true,
    editEntity: async (change: (file: Jsonc) => Jsonc | null) => {
      const next = editJsonc(text(), change)
      if (next === null) return 'does not fit'
      setText(next)
      return null
    }
  }
  render(() => (
    <ModelScripts
      preview={{ exposed } as unknown as ModelPreviewController}
      selection={{ setNotice: vi.fn() } as unknown as PartsSelection}
    />
  ))
  return { scripts }
}

it('reorders animations and clears a condition', async () => {
  const { scripts } = setup()
  const list = screen.getByRole('list', { name: 'Animate' })
  const handle = within(list).getByRole('button', { name: 'Move look' })
  fireEvent.keyDown(handle, { key: ' ' })
  flush()
  fireEvent.keyDown(handle, { key: 'ArrowUp' })
  flush()
  fireEvent.keyDown(handle, { key: ' ' })
  await waitFor(() => expect(scripts().animate).toEqual([{ look: 'query.has_target' }, 'move']))

  // Clearing a condition leaves the plain short name.
  const condition = screen.getByRole('textbox', { name: 'Condition for look' })
  fireEvent.blur(condition, { target: { value: '' } })
  await waitFor(() => expect(scripts().animate).toEqual(['look', 'move']))
})

it('sets and clears scale and edits a pre-animation line', async () => {
  const { scripts } = setup()
  const scale = screen.getByRole('textbox', { name: 'Scale' })
  fireEvent.blur(scale, { target: { value: '0.9' } })
  await waitFor(() => expect(scripts().scale).toBe('0.9'))
  fireEvent.blur(screen.getByRole('textbox', { name: 'Scale' }), { target: { value: '' } })
  await waitFor(() => expect('scale' in scripts()).toBe(false))

  const pre = screen.getByRole('textbox', { name: 'Pre-animation line 1' })
  fireEvent.blur(pre, { target: { value: 'variable.size = 2;' } })
  await waitFor(() => expect(scripts().pre_animation).toEqual(['variable.size = 2;']))
})

it('scales per axis under the uniform scale, and switching back clears the axes', async () => {
  const { scripts } = setup()
  fireEvent.click(screen.getByRole('switch', { name: 'Per axis' }))
  flush()
  fireEvent.blur(screen.getByRole('textbox', { name: 'Scale Y' }), { target: { value: '2' } })
  await waitFor(() => expect(scripts().scaleY).toBe('2'))
  // The uniform scale stays in view: it multiplies every axis.
  expect(screen.getByRole('textbox', { name: 'Scale' })).toBeTruthy()
  fireEvent.click(screen.getByRole('switch', { name: 'Per axis' }))
  await waitFor(() => expect('scaleY' in scripts()).toBe(false))
  expect(screen.queryByRole('textbox', { name: 'Scale Y' })).toBeNull()
})
