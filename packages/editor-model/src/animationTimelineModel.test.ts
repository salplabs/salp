import { describe, expect, it } from 'vite-plus/test'
import {
  animationChannelLanes,
  animationEventRows,
  animationEventTimes,
  eventDraftBoolean,
  eventDraftField,
  eventValueText,
  parseAnimationEventValue,
  updateEventDraftBoolean,
  updateEventDraftField
} from './animationTimelineModel'

describe('animation timeline model', () => {
  it('builds three global transform lanes and groups bones at shared times', () => {
    const lanes = animationChannelLanes({
      bones: {
        zed: { rotation: { 1: [1, 2, 3] }, scale: { 0: [1, 1, 1] } },
        root: { position: [0, 0, 0], rotation: { 1: [0, 0, 0] } }
      }
    })
    expect(lanes.map(lane => lane.channel)).toEqual(['position', 'rotation', 'scale'])
    expect(lanes[0]?.markers).toEqual([{ time: 0, bones: ['root'] }])
    expect(lanes[1]?.markers).toEqual([{ time: 1, bones: ['root', 'zed'] }])
    expect(lanes[2]?.markers).toEqual([{ time: 0, bones: ['zed'] }])
  })

  it('shows a versioned constant expression at time zero', () => {
    const lanes = animationChannelLanes({
      bones: { root: { position: { expression: '2', version: 12 } } }
    })
    expect(lanes[0]?.markers).toEqual([{ time: 0, bones: ['root'] }])
  })

  it.each(['1', 'true', 'null', '[1]', '"quoted"', ' spaced '])(
    'round-trips string event %j through the inspector',
    value => {
      expect(parseAnimationEventValue(eventValueText(value))).toBe(value)
    }
  )

  it('derives event times and stable event rows', () => {
    const clip = {
      bones: {},
      extras: {
        timeline: { 1.5: 'step' },
        sound_effects: { 0.5: { effect: 'click' } }
      }
    }
    expect(animationEventTimes(clip)).toEqual([0.5, 1.5])
    expect(animationEventRows(clip).map(row => [row.name, row.times])).toEqual([
      ['particle_effects', []],
      ['sound_effects', [0.5]],
      ['timeline', [1.5]]
    ])
  })

  it('supports JSON and bare-string event drafts', () => {
    expect(parseAnimationEventValue('step')).toBe('step')
    const raw = updateEventDraftField('', 'effect', 'click')
    expect(eventDraftField(raw, 'effect')).toBe('click')
    const enabled = updateEventDraftBoolean(raw, 'bind_to_actor', true)
    expect(eventDraftBoolean(enabled, 'bind_to_actor')).toBe(true)
    expect(
      eventDraftBoolean(updateEventDraftBoolean(enabled, 'bind_to_actor', false), 'bind_to_actor')
    ).toBe(false)
  })
})
