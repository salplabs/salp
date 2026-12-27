import { flush } from '@solidjs/signals'
import { expect, it, vi } from 'vite-plus/test'
import { createLifetime } from '~/runtime/owner'
import { createParticleTransport } from './runtime/particleTransport'
import { copyParticlePreviewSettings, DEFAULT_PARTICLE_PREVIEW_SETTINGS } from './types'

it('scrubs a linked effect past the loop of the open file', async () => {
  let elapsed = 0
  const seekParticle = vi.fn(async (time: number, clamp = true) => {
    elapsed = clamp ? Math.min(2, time) : time
  })
  const lifetime = createLifetime(null)
  const transport = lifetime.run(() =>
    createParticleTransport({
      previewSettings: copyParticlePreviewSettings(DEFAULT_PARTICLE_PREVIEW_SETTINGS),
      setPreviewSettings: () => {},
      initial: { playing: false, time: 0 },
      life: () => null,
      picked: () => false,
      part: () => ({ start: 1, length: 4 }),
      emitState: () => {},
      saveSession: () => {}
    } as never)
  )
  transport.preview[1]({
    seekParticle,
    getParticlePlaybackState: () => ({
      ready: true,
      playing: false,
      elapsed,
      time: elapsed % 2,
      duration: 2
    })
  } as never)
  flush()
  await transport.clock.seek(3)
  flush()
  expect(elapsed).toBe(4)
  expect(transport.clock.at()).toBe(3)
  await transport.clock.seek(99)
  flush()
  expect(transport.clock.at()).toBe(4)
  // Once its first run is over, it follows the loop again.
  elapsed = 7.5
  transport.sync()
  flush()
  expect(transport.clock.at()).toBe(0.5)
  lifetime.dispose()
})

it('publishes the viewer state after toggling playback and finishing a scrub', async () => {
  let playing = true
  const reported: boolean[] = []
  const lifetime = createLifetime(null)
  const transport = lifetime.run(() =>
    createParticleTransport({
      previewSettings: copyParticlePreviewSettings(DEFAULT_PARTICLE_PREVIEW_SETTINGS),
      setPreviewSettings: () => {},
      initial: { playing: true, time: 0 },
      life: () => null,
      picked: () => false,
      part: () => null,
      emitState: (patch?: { playing?: boolean }) => {
        reported.push(patch?.playing ?? transport.playing[0]())
      },
      saveSession: () => {}
    } as never)
  )
  try {
    transport.preview[1]({
      toggleParticlePlayback: () => {
        playing = !playing
      },
      pauseParticlePlayback: () => {
        playing = false
      },
      resumeParticlePlayback: () => {
        playing = true
      },
      getParticlePlaybackState: () => ({ ready: true, playing, time: 0, elapsed: 0, duration: 2 })
    } as never)
    flush()
    await transport.toggle()
    flush()
    await transport.toggle()
    flush()
    await transport.startScrub()
    flush()
    await transport.finishScrub()
    flush()
    expect(reported).toEqual([false, true, false, true])
  } finally {
    lifetime.dispose()
  }
})
