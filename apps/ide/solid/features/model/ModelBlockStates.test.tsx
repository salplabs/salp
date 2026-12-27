import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import type { BlockStateValue } from '../../../app/features/model/blockPreview'
import { ModelBlockStates } from './ModelBlockStates'
import type { ModelPreviewController } from './useModelRuntime'

it('sets block states and shows which permutations apply', () => {
  const [values, setValues] = createSignal<Record<string, BlockStateValue>>({
    'demo:lit': false,
    'demo:color': 'red'
  })
  const exposed = {
    blockStates: () => [
      { name: 'demo:lit', values: [false, true] },
      { name: 'demo:color', values: ['red', 'blue'] }
    ],
    blockStateValues: values,
    neighbourhood: () => 'none',
    cullingReport: () => ({ culled: 2, skipped: 0 }),
    setNeighbourhood: vi.fn(),
    setBlockStateValues: async (next: Record<string, BlockStateValue>) => void setValues(next),
    blockVisual: () => 'placed',
    setBlockVisual: vi.fn(),
    blockPermutations: () => [
      {
        index: 0,
        condition: "q.block_state('demo:lit')",
        applies: values()['demo:lit'] === true,
        components: ['minecraft:light_emission', 'minecraft:material_instances']
      }
    ]
  }
  render(() => <ModelBlockStates preview={{ exposed } as unknown as ModelPreviewController} />)
  const permutations = screen.getByRole('list', { name: 'Permutations' })
  expect(permutations.textContent).toContain('off')
  expect(permutations.textContent).toContain('light_emission, material_instances')
  fireEvent.click(screen.getByRole('switch', { name: 'demo:lit' }))
  flush()
  expect(values()).toEqual({ 'demo:lit': true, 'demo:color': 'red' })
  expect(permutations.textContent).toContain('applies')
  expect(screen.getByText('Culling rules hide 2 faces here.')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Reset states' }))
  flush()
  expect(values()).toEqual({ 'demo:lit': false, 'demo:color': 'red' })
})
