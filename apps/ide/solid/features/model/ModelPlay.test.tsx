import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { ModelPlay } from './ModelPlay'
import type { ScenarioFile } from '../../../app/features/model/entityScenario'
import type { ModelPreviewController } from './useModelRuntime'

it('drives the entity from the queries it reads and presets', async () => {
  const [values, setValues] = createSignal<Record<string, number>>({})
  const [tracks, setTracks] = createSignal<Record<string, [number, number][]>>({})
  const [variables, setVariables] = createSignal<Record<string, number>>({})
  const saved = vi.fn((_file: ScenarioFile) => undefined)
  const active = vi.fn()
  // The file as it is on disk when the dock saves.
  let disk: ScenarioFile = {
    version: 1,
    scenarios: { 'demo:pig': [{ name: 'Walking', values: { is_moving: 1 } }] }
  }
  const [condition, setCondition] = createSignal(1)
  const exposed = {
    entity: () => ({
      definition: {
        description: {
          identifier: 'demo:pig',
          scripts: {
            pre_animation: ['variable.tilt = 3;'],
            animate: [{ walk: 'query.is_moving' }, { look: 'query.is_item_equipped(0)' }]
          }
        },
        controllers: {}
      },
      clips: {},
      hiddenBones: () => [],
      material: null,
      texture: null
    }),
    scenarioValues: values,
    setScenarioValues: (
      next: Record<string, number>,
      nextTracks: Record<string, [number, number][]> = {}
    ) => {
      setValues(next)
      setTracks(nextTracks)
    },
    scenarioTracks: tracks,
    scenarioVariables: variables,
    setScenario: (next: {
      values: Record<string, number>
      tracks?: Record<string, [number, number][]>
      variables?: Record<string, number>
    }) => {
      setValues(next.values)
      setTracks(next.tracks ?? {})
      setVariables(next.variables ?? {})
    },
    evaluateEntity: () => 3,
    loadScenarioFile: async () => disk,
    canSaveScenarios: () => true,
    updateScenarioFile: async (_owner: string, change: (file: ScenarioFile) => ScenarioFile) => {
      disk = change(disk)
      saved(disk)
      return disk
    },
    setPlayActive: active,
    blockStates: () => [],
    isAttachable: () => true,
    rewindTo: vi.fn(),
    wearerShown: () => false,
    setWearerShown: vi.fn(),
    controllerStates: () => ({ 'controller.animation.pig.move': 'walking' }),
    controllerTransitions: () => [
      { target: 'default', condition: 'query.modified_move_speed < 0.1', value: condition() }
    ],
    entityTrace: () => []
  }
  const view = render(() => (
    <ModelPlay preview={{ exposed } as unknown as ModelPreviewController} />
  ))
  // Only Play runs the entity; this panel reads it.
  expect(active).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole('switch', { name: 'query.is_moving' }))
  flush()
  expect(values()).toEqual({ is_moving: 1 })
  fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
  flush()
  expect(values()).toEqual({})
  await waitFor(() => expect(screen.getByText('walking')).toBeTruthy())
  // Why the controller would leave: each transition with its condition's value now.
  const transitions = screen.getByRole('list', { name: 'Transitions out of walking' })
  expect(transitions.textContent).toContain('query.modified_move_speed < 0.1')
  expect(transitions.textContent).toContain('true')
  const trigger = screen.getByRole('img', { name: 'query.modified_move_speed < 0.1' })
  trigger.focus()
  setCondition(0)
  await waitFor(() =>
    expect(screen.getByRole('list', { name: 'Transitions out of walking' }).textContent).toContain(
      'false'
    )
  )
  expect(document.activeElement === trigger).toBe(true)
  expect(screen.getByText('Play the entity to record what its controllers do.')).toBeTruthy()

  // Driving a query over time replaces its value with a track.
  fireEvent.click(screen.getByRole('button', { name: 'Drive query.is_moving over time' }))
  flush()
  // Drive starts a track at once: what the field shows is what runs.
  expect(tracks().is_moving).toEqual([
    [0, 0],
    [1, 1],
    [2, 0]
  ])
  fireEvent.input(screen.getByRole('textbox', { name: 'query.is_moving over time' }), {
    target: { value: '0:0, 1:1' }
  })
  flush()
  expect(tracks()).toEqual({
    is_moving: [
      [0, 0],
      [1, 1]
    ]
  })

  // Saving keeps values and tracks under the entity's identifier.
  fireEvent.input(screen.getByRole('textbox', { name: 'Scenario name' }), {
    target: { value: 'Pulse' }
  })
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(saved).toHaveBeenCalled())
  expect(saved.mock.calls[0]![0]).toMatchObject({
    scenarios: {
      'demo:pig': [
        {
          name: 'Pulse',
          tracks: {
            is_moving: [
              [0, 0],
              [1, 1]
            ]
          }
        },
        { name: 'Walking', values: { is_moving: 1 } }
      ]
    }
  })

  // The picked scenario takes a new name, unless another one has it.
  saved.mockClear()
  const rename = (name: string) => {
    fireEvent.input(screen.getByRole('textbox', { name: 'Scenario name' }), {
      target: { value: name }
    })
    flush()
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
  }
  rename('Walking')
  await waitFor(() => expect(screen.getByText(/already exists/)).toBeTruthy())
  expect(saved).not.toHaveBeenCalled()
  rename('Throb')
  await waitFor(() => expect(saved).toHaveBeenCalledOnce())
  expect(disk.scenarios['demo:pig']!.map(entry => entry.name)).toEqual(['Throb', 'Walking'])
  await waitFor(() => expect(screen.queryByText(/already exists/)).toBeNull())

  // A held variable replaces what the scripts give it, until unset; Reset lets go of all.
  expect(screen.getByText('Set by its scripts')).toBeTruthy()
  const unset = screen.getByRole('button', { name: 'Stop setting variable.tilt' })
  expect(unset.getAttribute('aria-disabled')).toBe('true')
  exposed.setScenario({ values: {}, variables: { tilt: 5 } })
  flush()
  expect(screen.getByText('Set here')).toBeTruthy()
  fireEvent.click(unset)
  flush()
  expect(variables()).toEqual({})
  exposed.setScenario({ values: {}, variables: { tilt: 5 } })
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
  flush()
  expect(variables()).toEqual({})

  // Queries it cannot answer are listed with why.
  const unsupported = screen.getByRole('list', { name: "Queries the preview can't simulate" })
  expect(unsupported.textContent).toContain('query.is_item_equipped(…)')
  expect(unsupported.textContent).toContain('items the entity holds')

  fireEvent.click(screen.getByRole('switch', { name: 'On a player' }))
  expect(exposed.setWearerShown).toHaveBeenCalledWith(true)
  view.unmount()
  expect(active).not.toHaveBeenCalled()
})
