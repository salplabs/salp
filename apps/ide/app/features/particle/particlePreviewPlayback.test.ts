import { expect, it, vi } from 'vitest'
import type { ParticleRuntime } from '@salplabs/particle-renderer'
import type { PreviewBinding } from '~/workbench/studio/runtime/featureRuntime'
import { createParticlePreviewPlayback } from './runtime/particlePreviewPlayback'

const effect = (lifetimeMode: string, finished: boolean, activeParticleCount = 0) => ({
  finished,
  activeParticleCount,
  timeSeconds: 0,
  definition: { lifetimeMode }
})

function preview(...effects: ReturnType<typeof effect>[]) {
  const runtime = {
    effects: new Set(effects),
    pause: vi.fn(),
    resume: vi.fn(),
    reset: vi.fn(async () => {})
  }
  const binding = { snapshot: () => runtime, generation: () => 0, isCurrent: () => true }
  const playback = createParticlePreviewPlayback(
    { initialPlaying: false },
    binding as unknown as PreviewBinding<ParticleRuntime>,
    () => {},
    () => null
  )
  return { runtime, toggle: playback.commands.toggleParticlePlayback }
}

it('starts a finished effect over, even if a looping part of it still plays', async () => {
  const { runtime, toggle } = preview(effect('once', true), effect('looping', false, 4))
  await toggle()
  expect(runtime.reset).toHaveBeenCalledWith(true)
  expect(runtime.resume).not.toHaveBeenCalled()
})

it('goes on while a part of a finished effect is still to end', async () => {
  const { runtime, toggle } = preview(effect('once', true), effect('once', false, 4))
  await toggle()
  expect(runtime.resume).toHaveBeenCalledOnce()
  expect(runtime.reset).not.toHaveBeenCalled()
})
