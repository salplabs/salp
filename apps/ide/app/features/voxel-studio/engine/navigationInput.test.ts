import { describe, expect, it } from 'vitest'
import {
  createWheelClassifier,
  DEFAULT_NAVIGATION_PREFS,
  type NavigationPrefs,
  type WheelSample
} from './navigationInputModel'

function sample(patch: Partial<WheelSample>): WheelSample {
  return {
    deltaX: 0,
    deltaY: 10,
    deltaMode: 0,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    timeStamp: 0,
    ...patch
  }
}

describe('wheel classification', () => {
  const prefs =
    (patch: Partial<NavigationPrefs> = {}) =>
    () => ({ ...DEFAULT_NAVIGATION_PREFS, ...patch })

  it('zooms with a notched wheel until a touch surface is seen', () => {
    const classifier = createWheelClassifier(prefs())
    expect(classifier.classify(sample({ deltaY: 100 })).intent).toBe('zoom')
    // A horizontal component marks a trackpad or Magic Mouse.
    expect(classifier.classify(sample({ deltaX: 3, timeStamp: 1000 })).intent).toBe('orbit')
    expect(classifier.touchDetected).toBe(true)
  })

  it('tells the devices apart for every gesture, also when it starts straight down', () => {
    const { classify } = createWheelClassifier(prefs())
    const scroll = (deltaY: number, wheelDeltaY: number, timeStamp: number) =>
      classify(sample({ deltaY, wheelDeltaY, timeStamp }))
    expect(scroll(1, -3, 0).intent).toBe('orbit')
    // A fast swipe passes through the distance of a notch.
    expect(scroll(40, -120, 16)).toMatchObject({ intent: 'orbit', device: 'touch' })
    // The mouse on the same computer still zooms.
    expect(scroll(100, -120, 1000)).toMatchObject({ intent: 'zoom', device: 'wheel' })
  })

  it('keeps one intent for a whole gesture', () => {
    const classifier = createWheelClassifier(prefs({ device: 'touch' }))
    expect(classifier.classify(sample({ timeStamp: 0 })).intent).toBe('orbit')
    // Releasing Shift mid-gesture does not switch from orbit to pan.
    expect(classifier.classify(sample({ shiftKey: true, timeStamp: 50 })).intent).toBe('orbit')
    expect(classifier.classify(sample({ shiftKey: true, timeStamp: 400 })).intent).toBe('pan')
  })

  it('always zooms on pinch and Command or Control', () => {
    const classifier = createWheelClassifier(prefs({ device: 'touch' }))
    expect(classifier.classify(sample({ timeStamp: 0 })).intent).toBe('orbit')
    expect(classifier.classify(sample({ ctrlKey: true, timeStamp: 10 })).intent).toBe('zoom')
    expect(classifier.classify(sample({ metaKey: true, timeStamp: 500 })).intent).toBe('zoom')
  })

  it('goes from a pinch straight into a scroll', () => {
    const { classify } = createWheelClassifier(prefs())
    const pinch = sample({ ctrlKey: true, deltaY: -2.37, wheelDeltaY: 120 })
    expect(classify(pinch).intent).toBe('zoom')
    expect(classify(sample({ deltaY: 5, wheelDeltaY: -15, timeStamp: 50 }))).toMatchObject({
      intent: 'orbit',
      started: true
    })
  })

  it('honours the configured two-finger scroll action', () => {
    expect(
      createWheelClassifier(prefs({ device: 'touch', touchScroll: 'pan' })).classify(sample({}))
        .intent
    ).toBe('pan')
    expect(
      createWheelClassifier(prefs({ device: 'touch', touchScroll: 'zoom' })).classify(sample({}))
        .intent
    ).toBe('zoom')
    expect(
      createWheelClassifier(prefs({ device: 'wheel' })).classify(sample({ deltaX: 5 })).intent
    ).toBe('zoom')
  })
})
