import { editJsonc, type Jsonc } from '@salpland/json-source'
import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { ModelEffect } from './ModelEffect'
import type { PartsSelection } from './ModelParts'
import type { ModelPreviewController } from './useModelRuntime'

const file = `{
  "minecraft:client_entity": {
    "description": {
      "identifier": "demo:pig",
      "animations": { "puff": "animation.pig.puff" },
      "particle_effects": { "smoke": "demo:smoke" }
    }
  }
}`

it('edits the identifier, says where it is declared and lists the keyframes that fire it', async () => {
  const [text, setText] = createSignal(file)
  const pickClip = vi.fn(async () => true)
  const openFile = vi.fn()
  const openParticle = vi.fn()
  const pickController = vi.fn()
  const exposed = {
    entity: () => ({
      definition: {
        description: JSON.parse(text())['minecraft:client_entity'].description,
        controllers: {
          'controller.animation.pig': {
            states: { wet: { particle_effects: [{ effect: 'smoke' }] } }
          }
        }
      },
      clips: {
        'animation.pig.puff': {
          particle_effects: {
            '0.25': { effect: 'smoke', locator: 'nose' },
            '1.0': [{ effect: 'spark' }]
          }
        }
      }
    }),
    canWriteProject: () => true,
    identifiersOf: vi.fn(async () => ['demo:smoke', 'demo:spark']),
    entityOwnerPath: () => 'RP/entity/pig.json',
    controllerFile: vi.fn(async (id: string) =>
      id === 'demo:smoke' ? 'RP/particles/smoke.json' : null
    ),
    editEntity: async (change: (file: Jsonc) => Jsonc | null) => {
      setText(editJsonc(text(), change)!)
      return null
    }
  }
  render(() => (
    <ModelEffect
      preview={{ exposed } as unknown as ModelPreviewController}
      selection={{ setNotice: vi.fn() } as unknown as PartsSelection}
      effect={{ kind: 'particle', name: 'smoke' }}
      pickClip={pickClip}
      pickController={pickController}
      openFile={openFile}
      openParticle={openParticle}
    />
  ))
  expect(await screen.findByText('Declared in smoke.json')).toBeTruthy()
  expect(exposed.controllerFile).toHaveBeenCalledWith('demo:smoke', 'particle')
  fireEvent.click(screen.getByRole('button', { name: 'Open' }))
  // Particle Studio gets the entity and where on it the effect plays.
  expect(openFile).not.toHaveBeenCalled()
  expect(openParticle).toHaveBeenCalledWith('RP/particles/smoke.json', {
    path: 'RP/entity/pig.json',
    identifier: 'demo:pig',
    locator: 'nose'
  })

  // The keyframe and the controller state that fire smoke, by the entity's names.
  const fired = screen.getByRole('list', { name: 'What fires it' })
  expect(fired.textContent).toContain('puff')
  expect(fired.textContent).toContain('0.25s at nose')
  expect(fired.querySelectorAll('li')).toHaveLength(2)
  fireEvent.click(fired.querySelector('button')!)
  expect(pickClip).toHaveBeenCalledWith('animation.pig.puff')
  fireEvent.click(fired.querySelectorAll('button')[1]!)
  expect(pickController).toHaveBeenCalledWith('controller.animation.pig')

  // Picked from the identifiers the project and vanilla declare…
  const identifier = screen.getByRole('combobox', { name: 'Particle identifier' })
  expect(exposed.identifiersOf).toHaveBeenCalledWith('particle')
  fireEvent.input(identifier, { target: { value: 'spark' } })
  flush()
  fireEvent.click(await screen.findByRole('option', { name: 'demo:spark' }))
  await waitFor(() =>
    expect(JSON.parse(text())['minecraft:client_entity'].description.particle_effects).toEqual({
      smoke: 'demo:spark'
    })
  )
  // …or typed, when nothing declares it yet.
  fireEvent.input(identifier, { target: { value: 'demo:fog' } })
  flush()
  fireEvent.click(await screen.findByRole('option', { name: /Use demo:fog/ }))
  await waitFor(() =>
    expect(JSON.parse(text())['minecraft:client_entity'].description.particle_effects).toEqual({
      smoke: 'demo:fog'
    })
  )
  expect(await screen.findByText('Neither the project nor vanilla declares demo:fog.')).toBeTruthy()
  // Clearing it removes the identifier.
  fireEvent.click(screen.getByRole('button', { name: 'Clear Particle identifier' }))
  await waitFor(() =>
    expect(JSON.parse(text())['minecraft:client_entity'].description.particle_effects).toEqual({
      smoke: ''
    })
  )
})
