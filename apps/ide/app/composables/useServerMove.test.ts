import { createSignal } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { trackLifetimes } from '../../test/lifetimes'
import { whenSettled } from '~/runtime/settled'
import { useServerMove } from './useServerMove'

const newLifetime = trackLifetimes()

function setup(started: { moving: boolean } | undefined) {
  const pin = createSignal<string | null>(null)
  const calls: string[] = []
  const start = vi.fn(async () => {
    calls.push('start')
    return started
  })
  const owner = newLifetime()
  owner.run(() =>
    useServerMove({ pin: pin[0], start, build: async () => void calls.push('build') })
  )
  return {
    calls,
    async pin(value: string | null) {
      pin[1](value)
      await whenSettled()
      await new Promise(resolve => setTimeout(resolve, 0))
    }
  }
}

it('moves the server and builds into it when the profile pins another build', async () => {
  const view = setup({ moving: true })
  // A server that just started is built into by the session profile.
  await view.pin('stable')
  expect(view.calls).toEqual([])
  await view.pin('preview')
  expect(view.calls).toEqual(['start', 'build'])
  await view.pin(null)
  await view.pin('stable')
  expect(view.calls).toEqual(['start', 'build'])
})

it('builds nothing when the server could not move', async () => {
  const view = setup(undefined)
  await view.pin('stable')
  await view.pin('preview')
  expect(view.calls).toEqual(['start'])
})

it('builds nothing when the server already runs the build another pin names', async () => {
  const view = setup({ moving: false })
  await view.pin('stable')
  await view.pin('latest stable')
  expect(view.calls).toEqual(['start'])
})
