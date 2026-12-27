import { describe, expect, it } from 'vitest'
import { frameAt, stateHue, traceLayout } from './entityTrace'

const frame = (time: number, state: string, speed: number) => ({
  time,
  states: { 'controller.animation.move': state },
  variables: { speed, constant: 1 },
  clips: {}
})

describe('trace layout', () => {
  it('lays controller states out as segments and changing variables as lines', () => {
    const frames = [
      frame(1, 'default', 0),
      frame(1.5, 'default', 1),
      frame(2, 'walking', 2),
      frame(3, 'walking', 2)
    ]
    expect(traceLayout(frames)).toEqual({
      start: 1,
      end: 3,
      controllers: [
        {
          id: 'controller.animation.move',
          segments: [
            { state: 'default', start: 1, end: 2 },
            { state: 'walking', start: 2, end: 3 }
          ]
        }
      ],
      // A constant variable draws no line.
      variables: [
        {
          name: 'speed',
          min: 0,
          max: 2,
          points: [
            [1, 0],
            [1.5, 1],
            [2, 2],
            [3, 2]
          ]
        }
      ]
    })
    expect(traceLayout(frames.slice(0, 1))).toBeNull()
    expect(frameAt(frames, 1.9)?.time).toBe(2)
    expect(stateHue('walking')).toBe(stateHue('walking'))
  })
})
