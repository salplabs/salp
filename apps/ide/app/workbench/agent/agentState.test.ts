import { createRoot, createSignal, flush } from '@solidjs/signals'
import { expect, it } from 'vitest'
import { splitPublication } from './agentState'

it('keeps equal lists and records, and takes every new Set', () => {
  const publication = (paths: string[]) => ({ touched: new Set(paths), threads: ['one'] })
  const [read, publish] = createSignal(publication([]))
  const { state, dispose } = createRoot(dispose => ({ state: splitPublication(read), dispose }))
  const { threads } = state
  publish(publication(['BP/entities/cow.json']))
  flush()
  expect([...state.touched]).toEqual(['BP/entities/cow.json'])
  expect(state.threads).toBe(threads)
  dispose()
})
