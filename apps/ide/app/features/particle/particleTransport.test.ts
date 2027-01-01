import { createSignal, flush } from '@solidjs/signals'
import { expect, it, vi } from 'vite-plus/test'
import { createLifetime } from '~/shared/owner'
import { createParticleTransport } from './runtime/particleTransport'

it('scrubs a linked effect past the loop of the open file', async () => {
  const [elapsed, setElapsed] = createSignal(0)
  const seekParticle = vi.fn(async (time: number, clamp = true) => {
    setElapsed(clamp ? Math.min(2, time) : time)
  })
  const lifetime = createLifetime(null)
  const transport = lifetime.run(() =>
    createParticleTransport({
      initial: { playing: false, time: 0 },
      life: () => null,
      picked: () => false,
      part: () => ({ start: 1, length: 4 }),
      emitState: () => {}
    } as never)
  )
  transport.setPreview({
    seekParticle,
    getParticlePlaybackState: () => ({
      ready: true,
      playing: false,
      elapsed: elapsed(),
      time: elapsed() % 2,
      duration: 2
    })
  } as never)
  flush()
  await transport.clock.seek(3)
  flush()
  expect(elapsed()).toBe(4)
  expect(transport.clock.at()).toBe(3)
  await transport.clock.seek(99)
  flush()
  expect(transport.clock.at()).toBe(4)
  // Once its first run is over, it follows the loop again.
  setElapsed(7.5)
  flush()
  expect(transport.clock.at()).toBe(0.5)
  lifetime.dispose()
})

it('publishes the viewer state after toggling playback and finishing a scrub', async () => {
  const [playing, setPlaying] = createSignal(true)
  const reported: boolean[] = []
  const lifetime = createLifetime(null)
  const transport = lifetime.run(() =>
    createParticleTransport({
      initial: { playing: true, time: 0 },
      life: () => null,
      picked: () => false,
      part: () => null,
      emitState: () => {
        reported.push(transport.playing())
      }
    } as never)
  )
  try {
    transport.setPreview({
      toggleParticlePlayback: () => {
        setPlaying(value => !value)
      },
      pauseParticlePlayback: () => {
        setPlaying(false)
      },
      resumeParticlePlayback: () => {
        setPlaying(true)
      },
      getParticlePlaybackState: () => ({
        ready: true,
        playing: playing(),
        time: 0,
        elapsed: 0,
        duration: 2
      })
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
    expect(reported).toEqual([true, false, true, false, true])
  } finally {
    lifetime.dispose()
  }
})

it('shows the texture that the preview decoded, whatever the index knows of it', () => {
  const [decoded, setDecoded] = createSignal<string | null>(null)
  const lifetime = createLifetime(null)
  const transport = lifetime.run(() =>
    createParticleTransport({
      initial: { playing: false, time: 0 },
      emitState: () => {}
    } as never)
  )
  transport.setPreview({
    getParticlePlaybackState: () => ({
      ready: true,
      get texturePath() {
        return decoded()
      }
    })
  } as never)
  transport.setTexturePath('RP/textures/indexed.png')
  flush()
  expect(transport.texturePath()).toBe('RP/textures/indexed.png')
  setDecoded('RP/textures/decoded.png')
  flush()
  transport.setTexturePath(null)
  flush()
  expect(transport.texturePath()).toBe('RP/textures/decoded.png')
  lifetime.dispose()
})
