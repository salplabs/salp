import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import type { StudioBlock } from '../../../app/features/voxel-studio/engine/studioTypes'
import type { SpatialRuntime } from './useSpatialRuntime'
import { SelectionPanel } from './SelectionPanel'

afterEach(cleanup)

const block = (name: string): StudioBlock => ({ name, states: {}, version: 1 })

it('keeps a fully replaced block chosen instead of replacing everything next', async () => {
  const stone = block('minecraft:stone'),
    moss = block('minecraft:moss_block')
  const replace = vi.fn()
  let publish!: (blocks: StudioBlock[]) => void
  render(() => {
    const [blocks, setBlocks] = createSignal([stone, moss])
    publish = value => setBlocks(() => value)
    const cell = { x: 0, y: 0, z: 0 }
    const runtime = {
      kind: 'structure',
      focus: () => {},
      source: { revision: () => 0, usedBlocks: blocks },
      studio: {
        persisted: { selection: { min: cell, max: cell } },
        editable: () => true,
        activeBlock: () => moss,
        hasClipboard: () => false,
        selectionOps: { replace }
      }
    } as unknown as SpatialRuntime
    return <SelectionPanel runtime={runtime} />
  })
  const field = screen.getByRole('combobox', { name: 'Replace blocks' })
  const button = screen.getByRole('button', { name: 'Replace in selection' }) as HTMLButtonElement
  fireEvent.keyDown(field, { key: 'ArrowDown' })
  flush()
  fireEvent.click(await screen.findByRole('option', { name: 'Stone' }))
  flush()
  fireEvent.click(button)
  expect(replace).toHaveBeenCalledExactlyOnceWith(stone)

  publish([moss])
  flush()
  expect(field.textContent).toContain('Stone')
  expect(screen.getByText('No Stone left to replace')).toBeTruthy()
  expect(button.disabled).toBe(true)

  // Undo brings the block back.
  publish([stone, moss])
  flush()
  expect(button.disabled).toBe(false)
})
