import { createAnimationTimelineSelection } from './runtime/animationTimelineSelection'
import { whenSettled } from '~/runtime/settled'
import { describe, expect, it, vi } from 'vitest'
import { createSignal as createCell } from '@solidjs/signals'
import { useAnimationTransport } from './runtime/useAnimationTransport'

function createTransport(overrides: Partial<Parameters<typeof useAnimationTransport>[0]> = {}) {
  const selectedAnimation = createCell<string | null>('animation.walk')
  const playingAnimationIds = createCell(['animation.walk'])
  const pausedAnimationIds = createCell<string[]>([])
  const animateTime = createCell(0)
  const animateLength = createCell(2)
  const viewer = {
    playAnimation: vi.fn(() => true),
    pauseAnimation: vi.fn(),
    stopAnimation: vi.fn(),
    seekAnimation: vi.fn(),
    resetToBindPose: vi.fn(),
    getAnimationState: vi.fn(() => ({
      length: 2,
      id: 'animation.walk',
      loop: true,
      pausedIds: [] as string[],
      time: 1.25,
      playing: true,
      playingIds: ['animation.walk']
    }))
  }
  const transport = useAnimationTransport({
    selectedAnimation,
    playingAnimationIds,
    pausedAnimationIds,
    animateTime,
    animateLength,
    activeClip: () => ({ loop: true }),
    duration: () => animateLength[0](),
    getViewer: () => viewer,
    ...overrides
  })
  return {
    transport,
    selectedAnimation,
    playingAnimationIds,
    pausedAnimationIds,
    animateTime,
    viewer
  }
}

describe('useAnimationTransport', () => {
  it('coordinates pause, resume, and stop state with the viewer', async () => {
    const { transport, playingAnimationIds, pausedAnimationIds, viewer } = createTransport()

    expect(transport.animatePlaying()).toBe(true)
    transport.pauseSelectedAnimation()
    await whenSettled()
    expect(pausedAnimationIds[0]()).toEqual(['animation.walk'])
    expect(viewer.pauseAnimation).toHaveBeenCalledWith('animation.walk')

    transport.resumeSelectedAnimation()
    await whenSettled()
    expect(pausedAnimationIds[0]()).toEqual([])
    expect(viewer.playAnimation).toHaveBeenCalledWith('animation.walk', { exclusive: false })

    transport.stopSelectedAnimation()
    await whenSettled()
    expect(playingAnimationIds[0]()).toEqual([])
    expect(viewer.stopAnimation).toHaveBeenCalledWith('animation.walk')
    expect(viewer.resetToBindPose).toHaveBeenCalled()
  })

  it('stops several clips at once', async () => {
    const { transport, playingAnimationIds, viewer } = createTransport()
    playingAnimationIds[1](['animation.walk', 'animation.look'])
    await whenSettled()
    transport.stopAnimationClip('animation.walk', 'animation.look')
    await whenSettled()
    expect(playingAnimationIds[0]()).toEqual([])
    expect(viewer.stopAnimation).toHaveBeenCalledTimes(2)
    expect(viewer.resetToBindPose).toHaveBeenCalledOnce()
  })

  it('keeps looped playheads in range and mirrors viewer transport ticks', async () => {
    vi.useFakeTimers()
    try {
      const { transport, animateTime } = createTransport()
      animateTime[1](5)
      await whenSettled()
      expect(transport.timelinePlayhead()).toBe(1)
      expect(transport.clampAnimateTime(4)).toBe(2)

      transport.startAnimateTransport()
      vi.advanceTimersByTime(100)
      await whenSettled()
      expect(animateTime[0]()).toBe(1.25)
      transport.stopAnimateTransport()
    } finally {
      vi.useRealTimers()
    }
  })
})

it.each(['pause', 'end', 'hold'])(
  'stops polling and publishes the settled state on %s',
  async action => {
    vi.useFakeTimers()
    try {
      const reported: boolean[] = []
      const onRefresh = vi.fn()
      const { transport, viewer } = createTransport({
        activeClip: () => ({ loop: action === 'hold' ? 'hold_on_last_frame' : false }),
        onRefresh,
        onChange: () => {
          reported.push(transport.animatePlaying())
        }
      })
      transport.startAnimateTransport()
      if (action === 'pause') transport.pauseSelectedAnimation()
      else {
        viewer.getAnimationState.mockReturnValue({
          id: 'animation.walk',
          loop: false,
          pausedIds: action === 'hold' ? ['animation.walk'] : [],
          time: 2,
          length: 2,
          playing: false,
          playingIds: action === 'hold' ? ['animation.walk'] : []
        })
        vi.advanceTimersByTime(100)
      }
      await whenSettled()
      expect(reported).toEqual([false])
      expect(onRefresh).toHaveBeenCalledOnce()
      vi.advanceTimersByTime(300)
      expect(viewer.getAnimationState).toHaveBeenCalledTimes(action === 'pause' ? 0 : 1)
    } finally {
      vi.useRealTimers()
    }
  }
)

it.each(['pause', 'end'])(
  'stops polling when a background clip holds and the selected clip reaches %s',
  async action => {
    vi.useFakeTimers()
    try {
      const onChange = vi.fn()
      const { transport, viewer, playingAnimationIds, pausedAnimationIds } = createTransport({
        onChange,
        activeClip: () => ({ loop: false })
      })
      const walk = 'animation.walk'
      const hold = 'animation.hold'
      playingAnimationIds[1]([walk, hold])
      await whenSettled()
      const state = {
        id: walk,
        length: 2,
        time: 1,
        loop: false,
        playing: true,
        playingIds: [walk, hold],
        pausedIds: [hold]
      }
      viewer.getAnimationState.mockReturnValue(state)
      transport.startAnimateTransport()
      vi.advanceTimersByTime(100)
      await whenSettled()
      expect(transport.animatePlaying()).toBe(true)
      if (action === 'pause') transport.pauseSelectedAnimation()
      else
        viewer.getAnimationState.mockReturnValue({
          ...state,
          time: 2,
          playing: false,
          playingIds: [hold]
        })
      await whenSettled()
      vi.advanceTimersByTime(100)
      await whenSettled()
      vi.advanceTimersByTime(300)
      expect(viewer.getAnimationState).toHaveBeenCalledTimes(action === 'pause' ? 1 : 2)
      expect(pausedAnimationIds[0]()).toContain(hold)
      expect(transport.animatePlaying()).toBe(false)
      expect(onChange).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  }
)

it('keeps the play toggle on across a scrub lasting several ticks', async () => {
  vi.useFakeTimers()
  try {
    const reported: boolean[] = []
    const emitState = () => {
      reported.push(transport.animatePlaying())
    }
    const { transport, viewer, selectedAnimation, animateTime } = createTransport({
      onChange: emitState
    })
    const timeline = createAnimationTimelineSelection({
      ...transport,
      selectedAnimation,
      animateTime,
      emitState,
      previewRef: () => ({ getViewer: () => viewer }),
      refreshAnimateOverlays: vi.fn()
    } as never)
    const playing = viewer.getAnimationState()
    transport.startAnimateTransport()
    timeline.onAnimateScrubStart()
    viewer.getAnimationState.mockReturnValue({
      ...playing,
      playing: false,
      pausedIds: playing.playingIds
    })
    vi.advanceTimersByTime(300)
    await whenSettled()
    timeline.onAnimateScrubEnd()
    viewer.getAnimationState.mockReturnValue(playing)
    vi.advanceTimersByTime(100)
    await whenSettled()
    expect(viewer.playAnimation).toHaveBeenCalledWith('animation.walk', { exclusive: false })
    expect(reported).toEqual([true])
    expect(animateTime[0]()).toBe(playing.time)
    expect(transport.animatePlaying()).toBe(true)
    transport.stopAnimateTransport()
  } finally {
    vi.useRealTimers()
  }
})
