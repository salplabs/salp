import { expect, it, vi } from 'vite-plus/test'
import {
  parseAnimationDocument,
  serializeAnimationDocument,
  type AnimationDocument
} from './animationDocument'
import { animationEvents } from './animationTimelineModel'
import { AnimationEditingSession } from './animationEditingSession'

async function fixture() {
  const document = await parseAnimationDocument(
    JSON.stringify({
      format_version: '1.8.0',
      animations: {
        idle: {
          bones: {},
          timeline: { '0': 'start', '0.05': 'occupied', '0.10': 'occupied' },
          sound_effects: { '1': { effect: 'sound' } }
        }
      }
    })
  )
  const state = { document, active: true }
  const apply = vi.fn((next: AnimationDocument) => {
    state.document = next
  })
  const session = new AnimationEditingSession({
    capture: () => {
      const document = state.document
      return {
        document,
        animationId: 'idle',
        isCurrent: () => state.active && state.document === document
      }
    },
    apply,
    undo: vi.fn(),
    redo: vi.fn()
  })
  return { state, session, apply, events: () => animationEvents(state.document.animations.idle!) }
}

it('blocks a cross-track collision without removing the original event', async () => {
  const { state, session, apply } = await fixture()
  const original = state.document
  expect(
    session.editEvent(
      { track: 'sound_effects', time: 1, value: { effect: 'new' } },
      { track: 'timeline', time: 0 }
    ).status
  ).toBe('blocked')
  expect(state.document).toBe(original)
  expect(apply).not.toHaveBeenCalled()
})

it('replaces an event in place when its timestamp has trailing zeros', async () => {
  const { session, events } = await fixture()
  const selected = { track: 'timeline', time: 0.1 } as const
  const edited = { ...selected, value: 'updated' }
  expect(session.editEvent(edited, selected).status).toBe('changed')
  expect(events().filter(event => event.track === 'timeline' && event.time === 0.1)).toEqual([
    edited
  ])
})

it('edits the selected event without rounding it onto a neighbor', async () => {
  const { session, state } = await fixture()
  state.document.animations.idle!.extras!.timeline = { '0.1200005': 'neighbor', '0.1199999': 'old' }
  const selected = { track: 'timeline', time: 0.1199999 } as const
  expect(session.editEvent({ ...selected, value: 'new' }, selected).status).toBe('changed')
  expect(state.document.animations.idle!.extras!.timeline).toEqual({
    '0.1200005': 'neighbor',
    '0.1199999': 'new'
  })
})

it('publishes a cross-track move and value edit as one rounded transition', async () => {
  const { session, apply, events } = await fixture()
  const result = session.editEvent(
    { track: 'sound_effects', time: 0.333, value: { effect: 'spark' } },
    { track: 'timeline', time: 0 }
  )
  expect(result).toMatchObject({ status: 'changed', event: { track: 'sound_effects', time: 0.33 } })
  expect(events()).not.toContainEqual({ track: 'timeline', time: 0, value: 'start' })
  expect(events()).toContainEqual({
    track: 'sound_effects',
    time: 0.33,
    value: { effect: 'spark' }
  })
  expect(apply).toHaveBeenCalledTimes(1)
})

it('blocks duplication when the next event time cannot advance', async () => {
  const { session, state, apply } = await fixture()
  state.document.animations.idle!.extras!.timeline = { '10000000000000000': 'late' }
  // Bound the old synchronous loop even when the test runs against a regression.
  const round = Math.round
  let attempts = 0
  const guard = vi.spyOn(Math, 'round').mockImplementation(value => {
    if (value === 1e18 && ++attempts > 5) throw new Error('Duplicate retried the same time')
    return round(value)
  })
  try {
    expect(session.duplicateEvent({ track: 'timeline', time: 1e16 }).status).toBe('blocked')
    expect(apply).not.toHaveBeenCalled()
  } finally {
    guard.mockRestore()
  }
})

it('duplicates into a free timestamp and preserves occupied destinations', async () => {
  const { session, events } = await fixture()
  expect(session.duplicateEvent({ track: 'timeline', time: 0 })).toMatchObject({
    status: 'changed',
    event: { time: 0.15, value: 'start' }
  })
  expect(session.moveEvent('timeline', 0.15, 0.05).status).toBe('blocked')
  expect(events().filter(event => event.track === 'timeline')).toHaveLength(4)
  expect(session.removeEvent({ track: 'timeline', time: 0.15 }).status).toBe('changed')
  expect(events().filter(event => event.track === 'timeline')).toHaveLength(3)
})

it('discards an import when an intervening edit changes its captured document', async () => {
  const { session, state, apply } = await fixture()
  let finish!: (incoming: { document: AnimationDocument; path: string }) => void
  const pending = session.importClips(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  session.editEvent({ track: 'timeline', time: 2, value: 'newer' }, null)
  const newer = state.document
  finish({ document: newer, path: 'old.animation.json' })
  expect(await pending).toEqual({ status: 'stale' })
  expect(state.document).toBe(newer)
  expect(apply).toHaveBeenCalledTimes(1)
})

it('discards late failures after its host invalidates pending work', async () => {
  const { session, apply } = await fixture()
  let fail!: (error: Error) => void
  const pending = session.importClips(
    () =>
      new Promise((_resolve, reject) => {
        fail = reject
      })
  )
  session.cancelPending()
  fail(new Error('old read failed'))
  expect(await pending).toEqual({ status: 'stale' })
  expect(apply).not.toHaveBeenCalled()
})

it('lets the latest import win while retaining opaque authored clip values', async () => {
  const { session, state, apply } = await fixture()
  const incoming = await parseAnimationDocument(
    '{"format_version":"1.8.0","animations":{"future":"opaque"}}'
  )
  let finish!: (incoming: { document: AnimationDocument; path: string }) => void
  const first = session.importClips(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const second = await session.importClips(async () => ({
    document: incoming,
    path: 'chosen.animation.json'
  }))
  expect(second).toMatchObject({ status: 'changed', selectedAnimation: 'chosen.animation.future' })
  expect(
    JSON.parse(serializeAnimationDocument(state.document)).animations['chosen.animation.future']
  ).toBe('opaque')
  finish({ document: incoming, path: 'old.animation.json' })
  expect(await first).toEqual({ status: 'stale' })
  expect(apply).toHaveBeenCalledTimes(1)
})

it('blocks retiming an event onto a nearby occupied timestamp', async () => {
  const { session, state, apply } = await fixture()
  state.document.animations.idle!.extras!.timeline = { '0.1200005': 'neighbor', '0.1199999': 'old' }
  const selected = { track: 'timeline', time: 0.1199999 } as const
  expect(session.editEvent({ ...selected, time: 0.12, value: 'new' }, selected).status).toBe(
    'blocked'
  )
  expect(apply).not.toHaveBeenCalled()
})

it('removes only the selected source when retiming closely spaced events', async () => {
  const { session, state } = await fixture()
  state.document.animations.idle!.extras!.timeline = { '0.1200005': 'neighbor', '0.1199999': 'old' }
  const selected = { track: 'timeline', time: 0.1199999 } as const
  expect(session.editEvent({ ...selected, time: 0.2, value: 'new' }, selected).status).toBe(
    'changed'
  )
  expect(state.document.animations.idle!.extras!.timeline).toEqual({
    '0.1200005': 'neighbor',
    '0.2': 'new'
  })
})

it.each([
  { track: 'timeline', time: 0.1 },
  { track: 'timeline', time: 0.2 },
  { track: 'sound_effects', time: 0.2 }
] as const)(
  'blocks ambiguous duplicate source stamps when editing to $track at $time',
  async draft => {
    const { session, state, apply } = await fixture()
    state.document.animations.idle!.extras!.timeline = { '0.10': 'old', '0.1': 'neighbor' }
    const selected = { track: 'timeline', time: 0.1 } as const
    expect(session.editEvent({ ...draft, value: 'new' }, selected).status).toBe('blocked')
    expect(apply).not.toHaveBeenCalled()
  }
)
